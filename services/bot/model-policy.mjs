import {readFileSync} from 'node:fs';
import {sanitizeOptions} from './policy.mjs';
import {isGoogleNeon} from '../agent/model.mjs';
import {routingAuthorization} from './projects/routing.mjs';
export function filterRequest(options,config,selected) {
  // A1's host projects retirements against the bound project, including replay
  // metadata. Applying the old Bot-wide list here would mask unrelated projects.
  if(config.projectMemory){
    if(isGoogleNeon(selected)&&routingAuthorization(options))return {...options,reasoningEffort:'low'};
    return options;
  }
  let retired=[];
  try{retired=JSON.parse(readFileSync(config.retiredMemoryPath,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  return sanitizeOptions(options,retired);
}
