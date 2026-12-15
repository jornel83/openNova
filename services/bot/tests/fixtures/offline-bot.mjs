// Even an empty SIWC directory probes the system Keychain on listProfiles().
// Keep the real host and settings routes, with no connected ChatGPT accounts.
import {apply as applyBot} from '../../host.mjs';
export {name,inject} from '../../host.mjs';

const chatGPTClientFactory=async()=>({listProfiles:async()=>[],getSession:async()=>undefined});
export function apply(ctx,config){
  return applyBot(ctx,{...config,chatGPTClientFactory});
}
