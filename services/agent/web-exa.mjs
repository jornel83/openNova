// Adapted from DeepSeek Harness web-search-exa/src/provider.ts (0.2.1-alpha.2).
// Copyright (c) 2026 DeepSeek, MIT license in engine/harness/LICENSE.
import { WebError } from '../../engine/harness/packages/web/web/lib/index.js';
export const EXA_PROVIDER_ID = 'exa';
export const EXA_DEFAULT_BASE_URL = 'https://api.exa.ai';
export const EXA_DEFAULT_SEARCH_TYPE = 'auto';
export const EXA_DEFAULT_HIGHLIGHTS_PER_RESULT = 1;
const USER_AGENT = 'deepseek-harness/0.0.1';

export function mapExaResult(result) {
  const snippet = result.highlights?.find(highlight => highlight.trim().length > 0);
  if (snippet === undefined)
    return undefined;
  return {
    url: result.url,
    ...result.title != null && result.title.length > 0 ? { title: result.title } : {},
    snippet,
    ...result.publishedDate != null && result.publishedDate.length > 0 ? { publishedAt: result.publishedDate } : {},
  };
}

export function mapExaResponse(response) {
  const sources = (response.results ?? [])
    .map(mapExaResult)
    .filter((source) => source !== undefined);
  // Exa returns no generated answer, so `content` is omitted. The web service owns the
  // final `maxResults` truncation, so this provider reports `truncated: false`.
  return { sources, truncated: false };
}

export class ExaSearchProvider {
  id = EXA_PROVIDER_ID;
  constructor(options) {
    this.options = options;
  }
  available() {
    return this.options.apiKey.length > 0
      && isValidBaseUrl(this.options.baseURL)
      && isPositiveInteger(this.options.highlightsPerResult)
      && (this.options.numResults === undefined || isPositiveInteger(this.options.numResults));
  }
  async search(request, signal) {
    // A per-request bound wins over the configured default; either may be absent.
    const numResults = request.maxResults ?? this.options.numResults;
    let response;
    try {
      response = await fetch(`${this.options.baseURL}/search`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'authorization': `Bearer ${this.options.apiKey}`,
          'content-type': 'application/json',
          'accept': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          query: request.query,
          type: this.options.searchType,
          contents: { highlights: { highlightsPerUrl: this.options.highlightsPerResult } },
          ...numResults !== undefined ? { numResults } : {},
        }),
        ...signal !== undefined ? { signal } : {},
      });
    } catch (error) {
      if (signal?.aborted || isAbortError(error))
        throw new WebError('Exa search aborted', 'WEB_ABORTED', { cause: error });
      throw new WebError(`Exa search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
    if (!response.ok) {
      const status = response.status;
      let message = `Exa API error (HTTP ${status})`;
      try {
        const parsed = await response.json();
        const detail = parsed.error ?? parsed.message;
        if (detail !== undefined && detail.length > 0)
          message = detail;
      } catch (error) {
        // An abort fired mid-body must surface as WEB_ABORTED, not be swallowed
        // into a generic HTTP-error message — cancellation is not a provider
        // error (the seam's cancellation contract).
        if (signal?.aborted || isAbortError(error))
          throw new WebError('Exa search aborted', 'WEB_ABORTED', { cause: error });
        // Otherwise: the HTTP status is already captured in `message` above; a
        // malformed/non-JSON error body (normal for gateway 5xx/429s) can only
        // cost a richer provider message, never the real error.
      }
      throw new WebError(message, 'WEB_PROVIDER_ERROR');
    }
    try {
      const payload = await response.json();
      return mapExaResponse(payload);
    } catch (error) {
      if (signal?.aborted || isAbortError(error))
        throw new WebError('Exa search aborted', 'WEB_ABORTED', { cause: error });
      throw new WebError(`Exa returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
  }
}

function isValidBaseUrl(baseURL) {
  return URL.canParse(baseURL);
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError';
}

// The isolated voice process receives only the key for its selected provider.
export const name = 'opennova-web-search-exa';
export const inject = ['web'];

export function apply(ctx, config) {
  ctx.web.registerSearchProvider(new ExaSearchProvider({
    apiKey: process.env.EXA_API_KEY ?? '',
    baseURL: EXA_DEFAULT_BASE_URL,
    searchType: EXA_DEFAULT_SEARCH_TYPE,
    highlightsPerResult: config.highlightsPerResult ?? EXA_DEFAULT_HIGHLIGHTS_PER_RESULT,
    numResults: config.numResults,
  }));
}
