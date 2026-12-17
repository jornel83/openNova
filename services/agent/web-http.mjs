// Adapted from DeepSeek Harness web-fetch-http/src/provider.ts (0.2.1-alpha.2).
// Copyright (c) 2026 DeepSeek, MIT license in engine/harness/LICENSE.
import { WebError } from '../../engine/harness/packages/web/web/lib/index.js';
import { deadline, timeoutOf } from '../../engine/harness/packages/util/timeout/lib/index.js';
import { proxyRouteFor } from '../../engine/harness/packages/util/http-proxy/lib/index.js';
import { isNonPublicIpLiteral, resolvePublicAddresses, requestPinned, requestVia } from './web-http-network.mjs';
import { classifyContentType, decoderForCharset, isSameOrigin, parseCharset, validateFetchUrl, responseEncoding, publicHeaders } from './web-http-policy.mjs';
export const LOCAL_FETCH_PROVIDER_ID = 'http';

export class HttpFetchProvider {
  id = LOCAL_FETCH_PROVIDER_ID;
  constructor(limits, resolveAddresses = resolvePublicAddresses) {
    this.limits = limits;
    this.resolveAddresses = resolveAddresses;
  }
  available() {
    return true;
  }
  async fetch(request, signal) {
    return this.fetchWithOptions(request, {}, signal);
  }
  async fetchWithOptions(request, options, signal) {
    publicHeaders(options.headers);
    if (options.encoding !== undefined)
      decoderForCharset(options.encoding);
    if (signal?.aborted)
      throw new WebError('web fetch aborted', 'WEB_ABORTED');
    // One signal stops both the request and body read. The deadline's TimeoutReason later
    // distinguishes this provider's timeout from caller or outer-deadline cancellation.
    using d = deadline(signal, this.limits.timeoutMs, 'WEB_FETCH_TIMEOUT');
    return await this.followAndRead(request.url, d.signal, options);
  }
  async followAndRead(initialUrl, signal, options) {
    let currentUrl = validateFetchUrl(initialUrl);
    let redirectsFollowed = 0;
    for (;;) {
      const request = await this.requestOnce(currentUrl, signal, options);
      const { response } = request;
      try {
        if (isRedirectStatus(response.status)) {
          // Enforce the redirect budget before resolving or validating the next hop.
          if (redirectsFollowed >= this.limits.maxRedirects) {
            await response.body?.cancel();
            throw new WebError(`exceeded the maximum of ${this.limits.maxRedirects} redirects`, 'WEB_REDIRECT_BLOCKED');
          }
          const location = response.headers.get('location');
          if (location === null) {
            // A redirect status with no Location is not a usable resource. Cancel
            // the (possibly streaming) body before throwing so no socket leaks.
            await response.body?.cancel();
            throw new WebError(`redirect response (HTTP ${response.status}) without a Location header`, 'WEB_PROVIDER_ERROR');
          }
          // Re-validate the target against the same transport hygiene a direct request gets: a
          // redirect must not be a back door to a credentialed, non-http(s), or over-long URL
          // that validateFetchUrl would reject.
          let validatedTarget;
          try {
            validatedTarget = validateFetchUrl(resolveRedirect(location, currentUrl).toString());
            if (!isSameOrigin(validatedTarget, currentUrl)) {
              throw new WebError(`cross-origin redirect to ${validatedTarget.origin} is not followed automatically; retry against that URL directly`, 'WEB_REDIRECT_BLOCKED');
            }
          } catch (error) {
            await response.body?.cancel();
            throw error;
          }
          await response.body?.cancel();
          currentUrl = validatedTarget;
          redirectsFollowed++;
          continue;
        }
        return await this.readBody(response, currentUrl, signal, options);
      } finally {
        await request.close();
      }
    }
  }
  async requestOnce(url, signal, options) {
    const headers = {
      'user-agent': this.limits.userAgent,
      'accept': 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
      ...publicHeaders(options.headers),
    };
    try {
      // Resolve direct requests once and pin the validated answers. A configured
      // proxy owns DNS for its routes. A private literal still fails locally.
      const route = proxyRouteFor(url);
      if (route.proxied && !isNonPublicIpLiteral(url.hostname)) {
        return await requestVia(route.dispatcher, url, headers, signal);
      }
      const addresses = await this.resolveAddresses(url.hostname, signal);
      return await requestPinned(url, addresses, headers, signal);
    } catch (error) {
      if (error instanceof WebError)
        throw error;
      throw translateAbortOrNetwork(error, signal);
    }
  }
  async readBody(response, finalUrl, signal, options) {
    const contentType = response.headers.get('content-type');
    const success = response.status >= 200 && response.status < 300;
    const script = options.allowScriptText && /^application\/(?:x-)?(?:java|ecma)script(?:;|$)/i.test(contentType ?? '');
    const kind = classifyContentType(contentType) ?? (script || !success ? 'text' : undefined);
    if (kind === undefined) {
      await response.body?.cancel();
      throw new WebError(`unsupported content type "${contentType ?? 'unknown'}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE');
    }
    // Reject unsupported declared encodings without consuming the stream.
    try {
      if (success)
        decoderForCharset(options.encoding ?? parseCharset(contentType));
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
    const { bytes, truncatedByBytes } = await this.readCapped(response, signal);
    const decoder = responseEncoding(bytes, kind, contentType, options.encoding, success);
    const decoded = decoder.decode(bytes);
    const truncatedByChars = decoded.length > this.limits.maxBodyChars;
    const content = truncatedByChars ? decoded.slice(0, this.limits.maxBodyChars) : decoded;
    const body = kind === 'html' ? { kind: 'html', content } : { kind: 'text', content };
    return {
      url: finalUrl.toString(),
      statusCode: response.status,
      ...(contentType === null ? {} : { contentType }),
      encoding: decoder.encoding,
      replacementCount: decoded.split('\uFFFD').length - 1,
      body,
      truncated: truncatedByBytes || truncatedByChars,
    };
  }
  async readCapped(response, signal) {
    const declared = response.headers.get('content-length');
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > this.limits.maxResponseBytes) {
        await response.body?.cancel();
        throw new WebError(`response exceeds the maximum of ${this.limits.maxResponseBytes} bytes`, 'WEB_FETCH_TOO_LARGE');
      }
    }
    if (response.body === null)
      return { bytes: new Uint8Array(0), truncatedByBytes: false };
    const chunks = [];
    let total = 0;
    let truncatedByBytes = false;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done)
          break;
        const remaining = this.limits.maxResponseBytes - total;
        // Only DROPPED bytes count as truncation: a chunk that exactly fills the
        // remaining capacity keeps all its bytes and we read on to observe EOF,
        // so an exactly-at-cap body is not falsely flagged truncated.
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          truncatedByBytes = true;
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } catch (error) {
      throw translateAbortOrNetwork(error, signal);
    } finally {
      await reader.cancel().catch(() => {
        // Cancel after a successful read (or after we broke past the cap) is
        // best-effort cleanup; the bytes we need are already collected.
      });
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes, truncatedByBytes };
  }
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function resolveRedirect(location, base) {
  try {
    return new URL(location, base);
  } catch (error) {
    throw new WebError(`invalid redirect Location "${location}"`, 'WEB_PROVIDER_ERROR', { cause: error });
  }
}

function translateAbortOrNetwork(error, signal) {
  const timeout = timeoutOf(signal, 'WEB_FETCH_TIMEOUT');
  if (timeout !== undefined)
    return new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: timeout });
  if (signal.aborted)
    return new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error });
  return new WebError(`web fetch failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
}

// Keep the 0.2 limits and provider id for the native tool and its source journal.
// OpenNova explicitly disables the 0.3 built-in provider of the same id.
export const name = 'opennova-public-http';
export const inject = ['web'];

export function apply(ctx) {
  ctx.web.registerFetchProvider(new HttpFetchProvider({
    maxResponseBytes: 5_000_000,
    maxBodyChars: 100_000,
    timeoutMs: 30_000,
    maxRedirects: 5,
    userAgent: 'deepseek-harness/0.0.1 (+https://github.com/deepseek-ai)',
  }));
}
