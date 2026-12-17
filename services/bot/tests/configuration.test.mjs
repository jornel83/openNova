import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {runtimePatch} from '../configuration.mjs';
import {botSettings,ROOT} from '../settings.mjs';
import {loadSettings} from '../../agent/settings.mjs';
test('the runtime profile mounts versioned OpenNova plugins and the included Bot directly',()=>{
  const b=botSettings({}),s=loadSettings({},'/missing/config');
  const patch=runtimePatch({bot:b,agent:s,webAssets:join(ROOT,'output/bot/web')});
  const plugins=patch.find(row=>row.insert).insert;
  assert.equal(plugins.find(p=>p.id==='opennova-bot').name,join(ROOT,'services/bot/host.mjs'));
  assert.equal(plugins.find(p=>p.id==='opennova-bot').config.plugin,join(ROOT,'engine/bot/ds-bot'));
  assert.equal(plugins.find(p=>p.id==='opennova-chatgpt').config.harnessRoot,join(ROOT,'engine/harness'));
  assert.equal(patch.find(p=>p.id==='agent-default-model').config.provider,'opennova-chatgpt');
});

test('OpenNova disables both Computer Use groups even when desktop and research are active',()=>{
  const bot=botSettings({}),agent=loadSettings({},'/missing/config');
  for(const desktop of [true,false]){
    for(const mode of ['native','legacy']){
      const patch=runtimePatch({bot,agent,desktop,research:{httpAvailable:true,available:true,mode}});
      for(const id of ['ui-cua','cua-runtime']){
        assert.deepEqual(patch.filter(row=>row.id===id),[{id,disabled:true}]);
      }
      const additions=patch.flatMap(row=>row.insert??[]);
      assert.ok(!additions.some(row=>row.name?.includes('/dsh-cua')));
      const model=additions.find(row=>row.id==='opennova-chatgpt');
      assert.ok(!model.config.allowedTools.some(name=>name==='cua'||name==='cua_run_code'));
    }
  }
});
