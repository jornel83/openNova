/** Return the actual SDK-owned tool and provider lists without any external request. */
import {blockChunks} from '../../responses-protocol.mjs';
import {LlmAdapter} from '../../../../engine/harness/packages/llm/llm/lib/index.js';
export const name='opennova-voice-fixture';
export const inject=['llm'];

export function apply(ctx) {
 class VoiceFixture extends LlmAdapter {
  info(){return {provider:'voice-fixture',id:'voice',name:'Voice fixture',inputModalities:['text'],context:{contextWindow:64000},defaultMaxTokens:4096};}
  async listModels(){return [this.info()];}
  async resolveModel(){return this.info();}
  async *stream(options){
   const latest=options.messages.findLastIndex(m=>m.role==='user'&&m.content.some(b=>['show tools','blocked reads'].includes(b.text)));
   const reads=options.messages.slice(latest+1).filter(m=>m.role==='tool').length;
   if(options.messages[latest]?.content.some(b=>b.text==='blocked reads')&&reads<2){
    // Two distinct non-HTTP URLs fail in the real provider, before any network call.
    yield* blockChunks([{type:'tool-call',id:'blocked-'+reads,name:'web_fetch',arguments:JSON.stringify({url:'ftp://fixture.invalid/'+reads})}]);
    yield {type:'finish',reason:{kind:'tool-calls'}};return;
   }
   const providers=ctx.get('web')?.listProviders();
   const text=JSON.stringify({
    tools:(options.tools??[]).map(tool=>tool.name).sort(),
    search:providers?.search.map(p=>p.id)??[],
    fetch:providers?.fetch.map(p=>p.id)??[],
   });
   yield {type:'text-delta',index:0,text};
   yield {type:'finish',reason:{kind:'stop'}};
  }
 }
 ctx.effect(()=>ctx.llm.registerAdapter(['voice-fixture'],new VoiceFixture()));
}
