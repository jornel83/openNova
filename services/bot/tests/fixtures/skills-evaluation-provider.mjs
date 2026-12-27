/** Offline evaluator bound to two intentionally invalid synthetic media files. */
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {NOVA_PROVIDER,NOVA_MODEL} from '../../../agent/model.mjs';
import {responseToolChunks} from '../../../agent/responses-protocol.mjs';
export const name='skills-evaluation-fixture';
export const inject=['llm'];
export async function apply(ctx,config){
  const {LlmAdapter}=await import(pathToFileURL(join(config.harnessRoot,'packages/llm/llm/lib/index.js')));
  class Mock extends LlmAdapter{
    info(){return {provider:NOVA_PROVIDER,id:NOVA_MODEL,name:'Skill evaluation fixture',inputModalities:['text'],context:{contextWindow:64000},defaultMaxTokens:4096};}
    async listModels(){return [this.info()];}
    async resolveModel(){return this.info();}
    async *stream(options){
      const tools=options.tools.map(tool=>tool.name).sort();
      if(tools.join(',')!=='read,skill_evaluate,skill_regression')throw Error('unexpected_evaluation_tools');
      const count=options.messages.filter(message=>message.role==='tool').length;
      const order=[
        ['read',{file_path:'report.json'}],
        ['skill_regression',{caseId:'case-1'}],['skill_regression',{caseId:'case-2'}],
        ['skill_evaluate',{decision:'inconclusive',reason:'两个样本都没有可用的音频数据，无法判断改进。'}],
      ];
      const [tool,args]=order[count]??[];
      const output=tool?[{type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),name:tool,arguments:JSON.stringify(args),status:'completed'}]
        :[{type:'message',id:'msg_'+randomUUID(),role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'未获得足够对照证据。',annotations:[]}]}];
      yield* responseToolChunks({streamItems:async()=>({output})},options,config.allowedTools);
    }
  }
  ctx.effect(()=>ctx.llm.registerAdapter([NOVA_PROVIDER],new Mock()));
}
