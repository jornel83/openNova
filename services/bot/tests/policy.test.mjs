import test from 'node:test';
import assert from 'node:assert/strict';
import {sanitizeOptions,ALLOWED_TOOLS,MODEL_BUDGET,foregroundToolNames,checkToolRegistration} from '../policy.mjs';
import {runtimePatch} from '../configuration.mjs';
import {RECAST_TOOLS,isKnownTool} from '../../agent/tool-names.mjs';
import {createRecastFrameTool} from '../tasks/recast-preparation.mjs';
import {createRecastPlanTool} from '../tasks/recast-planner.mjs';
import {allowedTaskTools} from '../tasks/execution.mjs';
test('obsolete memory is removed from history, system text and replay metadata',()=>{
  const before={system:'旧偏好：简短',messages:[{role:'user',content:[{type:'text',text:'记住：简短'}],source:{replayState:{blocks:[{items:[{content:'简短'}]}]}}}]};
  const out=sanitizeOptions(before,['简短']);
  assert.equal(JSON.stringify(out).includes('简短'),false);
  assert.equal(before.system,'旧偏好：简短');
});
test('single Bot tool policy exposes project writes within the existing tool scope',()=>{
  for(const n of ['create_bot','write_file','apply_patch','message_bot'])assert.ok(!ALLOWED_TOOLS.includes(n));
  for(const n of ['read','write','edit','glob','grep','bash','image_generate','gif_generate'])assert.ok(ALLOWED_TOOLS.includes(n));
  assert.ok(MODEL_BUDGET.contextWindow<500000);
});
test('the host and adapter share the same ceiling across research and desktop profiles',()=>{
  assert.equal(new Set(ALLOWED_TOOLS).size,ALLOWED_TOOLS.length);
  for(const [desktop,webAssets] of [[false,undefined],[true,undefined],[false,'web'],[true,'web']]){
    for(const research of [{},{mode:'native',httpAvailable:true},{mode:'native',httpAvailable:true,available:true},
      {mode:'legacy',httpAvailable:true,available:true}]){
      const patch=runtimePatch({bot:{home:'/offline'},agent:{harnessRoot:'/offline'},desktop,webAssets,research});
      const plugins=patch.flatMap(p=>p.insert??[]);
      const host=plugins.find(p=>p.id==='opennova-bot').config;
      const adapter=plugins.find(p=>p.id==='opennova-chatgpt').config;
      assert.deepEqual(foregroundToolNames(host),adapter.allowedTools);
      assert.ok(adapter.allowedTools.every(isKnownTool));
      assert.equal(adapter.allowedTools.includes('computer_use'),Boolean(desktop&&webAssets));
      for(const name of RECAST_TOOLS)assert.ok(adapter.allowedTools.includes(name));
    }
  }
  for(const permission of ['read-only','full'])assert.ok(!allowedTaskTools({permission}).some(n=>RECAST_TOOLS.includes(n)));
});

test('registration checks catch missing, duplicated and unlisted modules without widening access',()=>{
  const allowed=new Set(ALLOWED_TOOLS);
  const registered=[createRecastFrameTool({}),createRecastPlanTool({})];
  assert.deepEqual(registered.map(row=>row[0]).sort(),['recast_first_frame','recast_plan']);
  assert.ok(checkToolRegistration(registered,allowed));
  for(const name of RECAST_TOOLS){
    const legacy=new Set(allowed);
    legacy.delete(name);
    assert.equal(checkToolRegistration(registered,legacy),false);
    assert.equal(legacy.has(name),false);
    assert.equal(checkToolRegistration(registered.filter(row=>row[0]!==name),allowed),false);
  }
  assert.equal(checkToolRegistration([...registered,['unknown_tool']],allowed),false);
  assert.equal(checkToolRegistration([...registered,registered[0]],allowed),false);
  assert.equal(allowed.has('unknown_tool'),false);
});
test('new user statements can reintroduce a previously deleted fact',()=>{
  const out=sanitizeOptions({messages:[{id:'old',role:'user',content:[{type:'text',text:'偏好柠檬水'}]},
    {id:'new',role:'user',content:[{type:'text',text:'现在重新记住：偏好柠檬水'}]}]},[{text:'偏好柠檬水',messageIds:['old']}]);
  assert.ok(!out.messages[0].content[0].text.includes('柠檬水'));
  assert.ok(out.messages[1].content[0].text.includes('柠檬水'));
});
