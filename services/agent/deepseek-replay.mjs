import {createCipheriv,createDecipheriv,hkdfSync,randomBytes} from 'node:crypto';
import {accounts} from './settings.mjs';
import {NOVA_PROVIDER} from './model.mjs';

const format = 'opennova-deepseek-tools-v1';
const cipher = 'aes-256-gcm';
const nonceSize = 12, tagSize = 16;
// At most 2M streamed UTF-16 units, each up to 3 UTF-8 bytes, then base64.
const maxSealedLength = 4 * Math.ceil((2_000_000 * 3 + nonceSize + tagSize) / 3);

// Harness persists the finish envelope as JSON. Never put plaintext reasoning
// into a block, session event, diagnostic or in-memory cache shared by calls.
// A changed credential cannot open the old envelope, even after a restart.
export function deepSeekReplay(provider, options, config) {
  const {apiKey, model, baseUrl} = provider;
  const {sessionId} = options;
  if (typeof sessionId !== 'string' || !sessionId || typeof apiKey !== 'string' || !apiKey) return;
  const key = hkdfSync('sha256', apiKey, '', format, 32);
  const scope = [format, provider.id, model, baseUrl, provider.accountId, provider.dataProfile,
    accounts.profile, accounts.dataRoot, config.modelProviderHome, sessionId];
  // Canonical visible fields bind each envelope to the corresponding reply.
  // If projection has redacted tool arguments or changed text, degrade safely.
  const aad = blocks => Buffer.from(JSON.stringify([...scope, blocks.map(block => block.type === 'text'
    ? ['text',block.text] : [block.type,block.id,block.name,block.arguments])]));

  function save(blocks, reasoning) {
    if (!reasoning) return;
    const nonce = randomBytes(nonceSize);
    const encoder = createCipheriv(cipher, key, nonce);
    encoder.setAAD(aad(blocks));
    const bytes = Buffer.concat([nonce, encoder.update(reasoning, 'utf8'), encoder.final(), encoder.getAuthTag()]);
    return {response:{format, sealed:bytes.toString('base64')}};
  }

  function read(message) {
    const {source,content} = message;
    const record = source?.replayState?.response;
    if (record?.format !== format || typeof record.sealed !== 'string' || record.sealed.length > maxSealedLength ||
        source.kind !== undefined && source.kind !== 'model' ||
        source.provider !== undefined && source.provider !== (options.provider ?? NOVA_PROVIDER) ||
        source.model !== undefined && options.model !== undefined && source.model !== options.model) return '';
    try {
      const bytes = Buffer.from(record.sealed, 'base64');
      if (bytes.length <= nonceSize + tagSize || bytes.toString('base64') !== record.sealed) return '';
      const decoder = createDecipheriv(cipher, key, bytes.subarray(0, nonceSize));
      decoder.setAAD(aad(content));
      decoder.setAuthTag(bytes.subarray(-tagSize));
      return Buffer.concat([decoder.update(bytes.subarray(nonceSize, -tagSize)), decoder.final()]).toString('utf8');
    } catch {
      // Old, foreign or modified history retains its visible messages only.
      return '';
    }
  }
  return {save,read};
}
