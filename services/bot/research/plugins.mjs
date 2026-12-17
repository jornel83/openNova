import {DEFAULT_LIMITS} from './config.mjs';
import {fileURLToPath} from 'node:url';

const agentPlugin=file=>fileURLToPath(new URL('../../agent/'+file,import.meta.url));

/** sdk-minimal has no web plugins. Insert a complete set for task agents. */
export function researchPlugins({harnessRoot,enabled,searchAvailable=enabled,mode='native',limits=DEFAULT_LIMITS}) {
 if(!enabled)return [];
 const native=mode==='native';
 return [
  {id:'web',name:'@deepseek-ai/dsh-web',config:{searchProvider:'deepseek-official',fetchProvider:native?'http':'opennova-http'}},
  ...(searchAvailable?[{id:'web-search-deepseek',name:'@deepseek-ai/dsh-web-search-deepseek',config:native?{}:{model:'deepseek-flash',maxTokens:2048,maxUses:1}}]:[]),
  native?{id:'opennova-public-http',name:agentPlugin('web-http.mjs')}:
    {id:'opennova-web-fetch-content',name:agentPlugin('web-fetch-content.mjs'),config:{harnessRoot}},
  {id:'tool-web',name:'@deepseek-ai/dsh-tool-web',config:native?{search:searchAvailable,fetch:true,searchTimeoutMs:60000}:
    {search:searchAvailable,fetch:true,searchMaxResults:5,searchMaxQueries:2,searchTimeoutMs:limits.searchMs,fetchTimeoutMs:limits.fetchMs,fetchMaxOutputChars:12000}},
 ];
}

/** The 0.3 web profile inherits these slots from base and turns tool-web off.
 * Keep its service, never its intranet fetcher or the alternate billable API. */
export function researchWebPatch(options){
 const entries=researchPlugins(options);
 const inherited=['web','web-search-deepseek','tool-web'];
 const insert=entries.filter(p=>!inherited.includes(p.id));
 return [
  {id:'web-fetch-http',disabled:true},
  {id:'web-deepseek-api',disabled:true},
  ...inherited.map(id=>{
   const entry=entries.find(p=>p.id===id);
   if(entry)return {id,disabled:false,config:entry.config};
   return {id,disabled:id!=='web'};
  }),
  ...(insert.length?[{insert}]:[]),
 ];
}
