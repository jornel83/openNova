export const NOVA_PROVIDER = 'opennova-chatgpt';
export const NOVA_MODEL = 'gpt-6.2-sol';
export const NOVA_MODEL_NAME = 'GPT-6.2 Sol High';
export const NOVA_MODEL_REF = `${NOVA_PROVIDER}/${NOVA_MODEL}`;
export const NOVA_REASONING = Object.freeze({ effort: 'high' });
export const NOVA_MODEL_UNAVAILABLE = 'gpt_6_2_sol_unavailable';
export const ANTIGRAVITY_MODEL = 'gemini-4-neon-medium';

export function isGoogleNeon(provider) {
  return provider?.id === 'google' && ['google/gemini-4-neon','gemini-4-neon'].includes(provider.model);
}
