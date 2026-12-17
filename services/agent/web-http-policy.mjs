// Adapted from DeepSeek Harness web-fetch-http/src/policy.ts (0.2.1-alpha.2).
// Copyright (c) 2026 DeepSeek, MIT license in engine/harness/LICENSE.
import { WebError } from '../../engine/harness/packages/web/web/lib/index.js';
export const WEB_FETCH_MAX_URL_LENGTH = 2048;

export function parseFetchUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch (error) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}" (only http and https are allowed)`, 'WEB_INVALID_URL');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL');
  }
  return url;
}

export function validateFetchUrl(input) {
  if (input.length > WEB_FETCH_MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum length of ${WEB_FETCH_MAX_URL_LENGTH}`, 'WEB_INVALID_URL');
  }
  return parseFetchUrl(input);
}

export function isSameOrigin(a, b) {
  return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port;
}

export function classifyContentType(contentType) {
  const mime = (contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml')
    return 'html';
  if (mime.startsWith('text/'))
    return 'text';
  if (mime === 'application/json' || mime === 'application/xml' || mime.endsWith('+json') || mime.endsWith('+xml'))
    return 'text';
  return undefined;
}

export function parseCharset(contentType) {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '');
  return match?.[1]?.trim().toLowerCase();
}

export function decoderForCharset(charset) {
  if (charset === undefined)
    return new TextDecoder('utf-8');
  try {
    return new TextDecoder(charset);
  } catch (error) {
    throw new WebError(`unsupported charset "${charset}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE', { cause: error });
  }
}

export function publicHeaders(headers = {}) {
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (typeof value !== 'string' || !['accept', 'accept-language', 'referer', 'user-agent'].includes(key) || /[\r\n]/.test(value)) {
      throw new WebError('unsupported public request header', 'WEB_BLOCKED_URL');
    }
    if (key === 'referer')
      validateFetchUrl(value);
    result[key] = value;
  }
  return result;
}
// A bad charset on an error page must not mask the status of the request.
export function responseEncoding(bytes, kind, contentType, override, success) {
  if (override !== undefined)
    return decoderForCharset(override);
  const declared = parseCharset(contentType);
  if (declared !== undefined) {
    try {
      return decoderForCharset(declared);
    } catch (error) {
      if (success)
        throw error;
    }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder('utf-16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder('utf-16be');
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return new TextDecoder('utf-8');
  if (kind === 'html') {
    const prefix = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    const meta = /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(prefix);
    if (meta?.[1]) {
      try {
        return decoderForCharset(meta[1]);
      } catch (error) {
        if (success)
          throw error;
      }
    }
  }
  return new TextDecoder('utf-8');
}
