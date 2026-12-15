/** Use the normal provider path and give the native token meter one deterministic hard-limit reading. */
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {appendFileSync} from 'node:fs';
import {createSubscriptionAdapter} from '../../../agent/provider.mjs';
import {NOVA_PROVIDER} from '../../../agent/model.mjs';
import {filterRequest} from '../../model-policy.mjs';

export const name='investigation-rollover-provider',inject=['llm'];

export async function apply(ctx,config){
  const llm=await import(pathToFileURL(join(config.harnessRoot,'packages/llm/llm/lib/index.js')).href);
  const adapter=createSubscriptionAdapter(llm,{},config,filterRequest,undefined,()=>ctx.get('attachments'));
  const stream=adapter.stream.bind(adapter);
  let injected=false;
  adapter.stream=async function*(options,selected){
    appendFileSync(join(config.modelProviderHome,'rollover-trace.jsonl'),JSON.stringify({
      sessionId:options.sessionId,purpose:options.purpose??'foreground',
      handoff:options.messages.some(m=>m.source?.handoff&&m.source?.resume),
    })+'\n');
    for await(const chunk of stream(options,selected)){
      if(!injected && chunk.type==='finish' && chunk.reason.kind==='tool-calls'){
        injected=true;
        yield {type:'usage',usage:{inputTokens:65000,outputTokens:10,totalTokens:65010}};
      }
      yield chunk;
    }
  };
  ctx.effect(()=>ctx.llm.registerAdapter([NOVA_PROVIDER],adapter));
}
