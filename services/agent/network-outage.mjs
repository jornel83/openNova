/** Only corroborated OS transport failures may park a project for network recovery. */
import {networkInterfaces} from 'node:os';
const offlineCodes = new Set(['ENETDOWN','ENETUNREACH','EHOSTUNREACH']);

export function hasExternalAddress() {
  try {
    return Object.values(networkInterfaces()).flat().some(entry => entry && !entry.internal &&
      (entry.family === 'IPv4' ? !/^(?:127\.|169\.254\.|0\.)/.test(entry.address) :
        entry.family === 'IPv6' && !/^(?:fe[89ab]|::(?:1)?$)/i.test(entry.address)));
  } catch { return true; } // Missing OS diagnostics cannot confirm an outage.
}

export function networkUnavailable(error, hasAddress=hasExternalAddress) {
  const cause = error?.cause ?? error;
  // Dual-stack connection attempts may report conflicting errors for different addresses.
  const failures = Array.isArray(cause?.errors) ? cause.errors : [cause];
  if (!failures.length) return false;
  if (failures.every(e => offlineCodes.has(e?.code))) return true;
  return failures.every(e => offlineCodes.has(e?.code) || ['ENOTFOUND','EAI_AGAIN'].includes(e?.code)) && !hasAddress();
}
