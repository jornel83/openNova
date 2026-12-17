// Real provider projection. Intercept only the final Responses transport.
import {appendFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createSubscriptionAdapter} from '../../../agent/provider.mjs';
import {NOVA_PROVIDER} from '../../../agent/model.mjs';
import {filterRequest} from '../../model-policy.mjs';

export const name='recast-offline-provider', inject=['llm'];

export async function apply(ctx, config) {
  const llm = await import(pathToFileURL(join(config.harnessRoot,'packages/llm/llm/lib/index.js')).href);
  const trace = join(config.modelProviderHome,'recast-transport.jsonl');
  const recast = ['recast_first_frame','recast_plan'];
  if (process.env.OPENNOVA_TEST_RECAST_LEGACY === '1') {
    config = {...config, allowedTools:config.allowedTools.filter(t => !recast.includes(t))};
  }
  const client = {async streamItems({model, tools, input}) {
    const names = tools?.flatMap(group => group.tools.map(tool => tool.name)) ?? [];
    const exposed = names.filter(n => recast.includes(n));
    const results = input.filter(item => item.type === 'function_call_output');
    const previous = results.at(-1)?.output;
    const result = previous && JSON.parse(previous);
    appendFileSync(trace, JSON.stringify({model, exposed, result}) + '\n');
    const call = (name,args) => ({type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),
      namespace:'opennova',name,arguments:JSON.stringify(args),status:'completed'});
    const reply = text => ({type:'message',id:'msg_'+randomUUID(),role:'assistant',phase:'final_answer',
      status:'completed',content:[{type:'output_text',text,annotations:[]}]});
    let item;
    if (!exposed.length) item = reply('普通项目');
    else if (!results.length) item = call('recast_plan',{action:'inspect'});
    else if (result.stage==='observed') item = call('recast_first_frame',
      {shotId:'special',frameIndex:4,portrait:'after',purpose:'state'});
    else if (result.shotId==='special') item = call('recast_plan',{action:'prepare',
      shots:[{id:'S01',label:'换装',type:'wardrobe',portrait:'after',frameIndex:8,endFrame:JSON.parse(results[0].output).totalFrames}]});
    else if (result.stage==='review') item = call('recast_plan',{action:'publish',version:result.version});
    else item = reply('已发布，等待确认');
    return {output:[item]};
  }};
  const adapter = createSubscriptionAdapter(llm,client,config,filterRequest);
  ctx.effect(() => ctx.llm.registerAdapter([NOVA_PROVIDER],adapter));
}
