/** Native 0.3 tool registry and agent-scoped web declarations with offline providers. */
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {executeTool} from '../../bot/tool-scope.mjs';
const require=createRequire(new URL('../../../engine/harness/packages/web/tool-web/package.json',import.meta.url));
const moduleOf=name=>import(pathToFileURL(require.resolve('@deepseek-ai/'+name)).href);

export async function mountWeb(t,{search,fetch,config={}}){
 const {Context}=await moduleOf('cordis');
 const {createScope}=await moduleOf('dsh-scope');
 const {default:AgentRegistry,agentEvents}=await moduleOf('dsh-agent');
 const ctx=new Context(),fibers=[];
 const agent={id:'web-test',session:{id:'web-test',requestContext:()=>undefined},model:{current:()=>({provider:'fixture',model:'fixture'})}};
 const mount=async(plugin,options)=>{const f=ctx.plugin(plugin,options);fibers.push(f);await f;};
 t.after(async()=>{for(const f of fibers.reverse())await f.dispose();});
 for(const name of ['session-data-persisted','session-projection','system-prompt','tools'])await mount((await moduleOf('dsh-'+name)).default);
 await mount(await moduleOf('dsh-tool-registry-native'));
 await mount(AgentRegistry);
 await mount((await moduleOf('dsh-web')).default,{searchProvider:'fixture-search',fetchProvider:'fixture-http'});
 if(search)ctx.web.registerSearchProvider({id:'fixture-search',available:()=>true,search});
 if(fetch)ctx.web.registerFetchProvider({id:'fixture-http',available:()=>true,fetch});
 await mount(await moduleOf('dsh-tool-web'),{search:!!search,fetch:!!fetch,...config});
 await mount(Object.assign(inner=>{createScope(inner,agent);},{inject:['tools']}));
 await agentEvents(ctx,agent).serial('agent/created',{source:'startup'});
 const call=(name,args)=>executeTool(ctx.tools,{agent,name,args,callId:crypto.randomUUID(),signal:new AbortController().signal});
 return {agent,call,tools:ctx.tools.getAll(agent)};
}
