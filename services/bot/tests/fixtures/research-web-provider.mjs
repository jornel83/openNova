import {LlmAdapter} from '../../../../engine/harness/packages/llm/llm/lib/index.js';
import {legacyProjectRoute,routeChunks} from './routing-fixture.mjs';

export const name='opennova-research-web-fixture';
export const inject=['llm','web'];
export function apply(ctx){
 class WebFixture extends LlmAdapter{
  info(){return {provider:'opennova-chatgpt',id:'gpt-6.2-sol',name:'Web fixture',inputModalities:['text'],context:{contextWindow:64000},defaultMaxTokens:4096};}
  async listModels(){return [this.info()];}
  async resolveModel(){return this.info();}
  async *stream(options){
   const route=legacyProjectRoute(options);
   if(route){yield* routeChunks(route);return;}
   const providers=ctx.web.listProviders();
   yield* routeChunks(JSON.stringify({
    tools:(options.tools??[]).map(t=>t.name).filter(n=>n.startsWith('web_')||n.startsWith('cua')).sort(),
    search:providers.search.map(p=>p.id),fetch:providers.fetch.map(p=>p.id),
   }));
  }
 }
 ctx.effect(()=>ctx.llm.registerAdapter(['opennova-chatgpt'],new WebFixture()));
}
