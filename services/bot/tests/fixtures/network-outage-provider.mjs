// Inject a kernel-level failure only for the fixture model endpoint. The host still uses its normal adapter.
import {existsSync} from 'node:fs';
import {apply as registerProvider,inject,name} from '../../../agent/provider.mjs';
export {inject,name};
export async function apply(ctx,config){
  const original=globalThis.fetch;
  globalThis.fetch=(input,options)=>{
    if(String(input).startsWith(process.env.NOVA_TEST_MODEL_URL+'/')&&existsSync(process.env.NOVA_TEST_OFFLINE_FILE)){
      throw new TypeError('fetch failed',{cause:Object.assign(Error('network unreachable'),{code:'ENETUNREACH'})});
    }
    return original(input,options);
  };
  try{await registerProvider(ctx,config);}catch(error){globalThis.fetch=original;throw error;}
}
