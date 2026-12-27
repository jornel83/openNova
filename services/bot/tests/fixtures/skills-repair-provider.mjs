/** Offline fixture. Reject unintended tools and inherited production instructions. */
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {NOVA_PROVIDER,NOVA_MODEL} from '../../../agent/model.mjs';
import {responseToolChunks} from '../../../agent/responses-protocol.mjs';
export const name='skills-repair-fixture';
export const inject=['llm'];
export async function apply(ctx,config){
  const {LlmAdapter}=await import(pathToFileURL(join(config.harnessRoot,'packages/llm/llm/lib/index.js')));
  class Mock extends LlmAdapter{
    info(){return {provider:NOVA_PROVIDER,id:NOVA_MODEL,name:'Skill repair fixture',inputModalities:['text'],context:{contextWindow:64000},defaultMaxTokens:4096};}
    async listModels(){return [this.info()];}
    async resolveModel(){return this.info();}
    async *stream(options){
      const tools=options.tools.map(tool=>tool.name).sort();
      if(tools.join(',')!=='read,skill_repair_edit,skill_repair_source,skill_repair_submit')throw Error('unexpected_repair_tools');
      const log=JSON.stringify(options.messages);
      if(log.includes('UNRELATED_TECHNICAL_HINT'))throw Error('unexpected_repair_hint');
      const count=options.messages.filter(message=>message.role==='tool').length;
      if(count===0&&!log.includes('独立修复'))throw Error('missing_repair_goal');
      if(count===4&&!log.includes('new value'))throw Error('missing_updated_copy');
      const order=[
        ['read',{file_path:'report.json'}],
        ['read',{file_path:'programs/music.py'}],
        ['skill_repair_edit',{name:'music.py',changes:[{oldText:'old value',newText:'new value'}]}],
        ['skill_repair_source',{name:'music.py'}],
        ['skill_repair_submit',{summary:'已更新样本处理逻辑，等待复测。'}],
      ];
      const [tool,args]=order[count]??[];
      const output=tool?[{type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),name:tool,arguments:JSON.stringify(args),status:'completed'}]
        :[{type:'message',id:'msg_'+randomUUID(),role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'已提交，等待复测。',annotations:[]}]}];
      yield* responseToolChunks({streamItems:async()=>({output})},options,config.allowedTools);
    }
  }
  ctx.effect(()=>ctx.llm.registerAdapter([NOVA_PROVIDER],new Mock()));
}
