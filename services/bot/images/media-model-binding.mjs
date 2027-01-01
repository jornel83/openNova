/** Only for a digest stored in this workspace. Never pass the normalized
 * value to an analysis service or to a credential lookup. */
import * as providers from '../model-providers.mjs';

export function mediaModelBinding(ref){
  // Standalone provider stores predate scoped references. They cannot
  // validate a scoped identity, so never attempt to normalize one locally.
  if(providers.modelBindingRef)return providers.modelBindingRef(ref);
  if(ref?.dataProfile!==undefined)throw Error('model_provider_changed');
  return ref;
}

// A new visual consent must not come back to life when a DeepSeek key is
// replaced, or the user switches away and back to the same model name.
// This is a local hash input only, never part of a provider ref or API call.
export function visualGrantBinding(ref,models){
  const revision=ref?.id==='deepseek'?models?.visualRevision?.():null;
  return revision?{ref,visualRevision:revision}:ref;
}
