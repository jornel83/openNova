import {safeError} from './errors.mjs';
import {networkUnavailable} from './network-outage.mjs';

/** Identify an SDK failure without exposing the submitted input or remote error text. */
export function modelResponseError(error) {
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
  if (safe.code === 'agent_runtime_failed') {
    return safeError({code:safe.status?'api_error':'model_provider_failed', status:safe.status, requestId:safe.requestId});
  }
  // A concrete HTTP rejection takes precedence over a generic server code.
  if (safe.code === 'server_error' && safe.status >= 400 && safe.status < 500) {
    return safeError({code:'api_error', status:safe.status, requestId:safe.requestId});
  }
  return safe;
}
