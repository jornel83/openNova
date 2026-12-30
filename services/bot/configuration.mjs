/** Product composition shared by the launcher and offline runtime smoke tests. */
import {NOVA_MODEL,NOVA_PROVIDER} from '../agent/model.mjs';
import {join} from 'node:path';
import {ROOT} from '../runtime/sources.mjs';
import {foregroundToolNames,MODEL_BUDGET} from './policy.mjs';
import {publicResearchConfig} from './research/config.mjs';
import {researchWebPatch} from './research/plugins.mjs';
import {PROJECT_PLUGINS} from './project.mjs';
import {friendsBeta} from './friends-beta.mjs';
export function runtimePatch({bot:b,agent:s,webAssets,root=ROOT,desktop=false,research={}}) {
if(friendsBeta)desktop=false;
return [
  ...['llm-deepseek','llm-deepseek-account','llm-pi-ai','session-title-llm','hmr','ui-cua','cua-runtime'].map(id=>({id,disabled:true})),
  {id:'llm-retry',disabled:false},
  {id:'skill-filesystem',disabled:true},
  {id:'tool-skill',disabled:false},
  {id:'agent-default-model',config:{provider:NOVA_PROVIDER,model:NOVA_MODEL}},
  {id:'system-prompt',config:{personaPrefix:'You are a coding agent powered by the {{opennova_model}} model.'}},
  {id:'bash-sandbox',config:{timeoutMs:120000}},
  {id:'preset-standard',config:{id:'standard',order:1,plugins:PROJECT_PLUGINS}},
  ...researchWebPatch({harnessRoot:s.harnessRoot,enabled:research.httpAvailable,searchAvailable:research.available,mode:research.mode,limits:research.limits}),
  {insert:[
    {id:'opennova-chatgpt',name:join(root,'services/agent/provider.mjs'),config:{harnessRoot:s.harnessRoot,modelProviderHome:b.home,enableTools:true,replyMode:b.replyMode??'streaming',allowedTools:foregroundToolNames({desktop,webAssets,research}),modelBudget:MODEL_BUDGET,requestFilter:join(root,'services/bot/model-policy.mjs'),retiredMemoryPath:join(b.home,'retired.json'),projectMemory:true}},
    {id:'opennova-bot',name:join(root,'services/bot/host.mjs'),config:{...b,research:publicResearchConfig(research),harnessRoot:s.harnessRoot,webAssets,desktop}},
  ]},
];
}
