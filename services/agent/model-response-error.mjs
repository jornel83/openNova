import {safeError} from './errors.mjs';
import {networkUnavailable} from './network-outage.mjs';

// Both transports emit this after credential lookup. The hook only marks
// entry into a model request, never acknowledgement or delivery.
export function observeModelRequest(onModelRequest,signal) {
  if (typeof onModelRequest !== 'function') return;
  let started = false;
  return event => {
    if (started || signal?.aborted || event?.type !== 'request-dispatched') return;
    started = true;
    try { Promise.resolve(onModelRequest()).catch(()=>{}); } catch { /* Observation is optional. */ }
  };
}

// Track only this SDK attempt. A new dispatch (including a refreshed connection)
// must not inherit evidence from an earlier stream. Keep this independent of UI previews.
export function createResponseMonitor(observe) {
  let headers = false, output = false;
  return {
    onTransport(event) {
      const type = event?.type;
      if (type === 'request-dispatched') headers = output = false;
      else if (type === 'response-headers') headers = true;
      else if (type === 'model-text' || type === 'model-progress') {
        const field = type === 'model-text' ? 'outputChars' : 'progressChars';
        const count = event[field];
        if (!Number.isSafeInteger(count) || count <= 0) return;
        output = true;
        observe?.({type, [field]:count});
        return;
      } else if (type !== 'request-ended') return;
      observe?.({type});
    },
    failure(error) {
      return modelResponseError(error, {headers, output});
    }
  };
}

/** Identify an SDK failure without exposing the submitted input or remote error text. */
export function modelResponseError(error, {headers, output} = {}) {
  const safe = safeError(error);
  // Ordinary SDK codes may originate in an HTTP or SSE body. Only local fetch
  // failures attach transport evidence through this non-serializable property.
  const osCodes = error?.[Symbol.for('opennova.siwc.localNetworkCodes')];
  if (['network_error','stream_interrupted'].includes(safe.code) && !safe.status && Array.isArray(osCodes) &&
      networkUnavailable({errors:osCodes.map(code=>({code}))})) {
    return safeError({code:'model_network_unavailable'});
  }
  if (safe.code === 'model_network_unavailable') {
    return safeError({code:safe.status?'api_error':'network_error',status:safe.status,requestId:safe.requestId});
  }
  // The remote error code cannot claim local transport progress. Preserve precise
  // failures (including HTTP rejections) ahead of the fallback diagnosis.
  if (['agent_runtime_failed','model_provider_failed','model_provider_before_output','model_provider_after_output'].includes(safe.code)) {
    const code = safe.status ? 'api_error' : output ? 'model_provider_after_output'
      : headers ? 'model_provider_before_output' : 'model_provider_failed';
    return safeError({code, status:safe.status, requestId:safe.requestId});
  }
  // A concrete HTTP rejection takes precedence over a generic server code.
  if (safe.code === 'server_error' && safe.status >= 400 && safe.status < 500) {
    return safeError({code:'api_error', status:safe.status, requestId:safe.requestId});
  }
  return safe;
}
