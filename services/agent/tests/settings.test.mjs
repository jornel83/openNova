import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadSettings} from '../settings.mjs';
import {ROOT} from '../../runtime/sources.mjs';

test('machine config supplies paths; environment wins; empty fields keep defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'opennova-config-'));
  try {
    const file = join(dir, 'voice.local.json');
    writeFileSync(file, JSON.stringify({agent:{harness_root:'/tmp/harness', siwc_root:''}}));
    assert.equal(loadSettings({}, file).harnessRoot, join(ROOT,'engine/harness'));
    assert.equal(loadSettings({}, file).siwcRoot, join(ROOT,'engine/siwc'));
    assert.equal(loadSettings({OPENNOVA_HARNESS_ROOT:'/other'}, file).harnessRoot, join(ROOT,'engine/harness'));
    writeFileSync(file, 'private-invalid-json');
    assert.throws(() => loadSettings({}, file), /^Error: invalid_agent_configuration$/);
  } finally { rmSync(dir, {recursive:true}); }
});

test('helper code stays in the checkout while authorization storage remains configurable', t => {
  const dir=mkdtempSync(join(tmpdir(),'nova-settings-'));t.after(()=>rmSync(dir,{recursive:true}));
  const file=join(dir,'voice.local.json');
  writeFileSync(file,JSON.stringify({agent:{keychain_helper:'/external/helper',siwc_storage:'/external/credentials'}}));
  assert.equal(loadSettings({OPENNOVA_KEYCHAIN_HELPER:'/other/helper'},file).keychainPath,join(ROOT,'output/bin/siwc-keychain'));
  assert.equal(loadSettings({},file).storageDir,'/external/credentials');
  assert.equal(loadSettings({OPENNOVA_SIWC_STORAGE:'/different/credentials'},file).storageDir,'/different/credentials');
});

test('a unified launcher binds auth to the selected data space and rejects mismatched paths', t=>{
  const root=mkdtempSync(join(tmpdir(),'nova-spaces-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'config.json'),data=join(root,'OpenNova Beta'),other=join(root,'OpenNova Workbench Candidate');
  mkdirSync(data);mkdirSync(other);
  writeFileSync(file,JSON.stringify({agent:{siwc_storage:other,keychain_helper:'/untrusted'}}));
  const env={OPENNOVA_DATA_PROFILE:'beta',OPENNOVA_PACKAGED:'1',OPENNOVA_APP_DATA:data,
    OPENNOVA_SIWC_STORAGE:other,OPENNOVA_KEYCHAIN_HELPER:'/untrusted'};
  assert.equal(loadSettings(env,file).storageDir,join(data,'auth'));
  assert.equal(loadSettings(env,file).keychainPath,join(ROOT,'output/bin/siwc-keychain-beta'));
  for(const profile of ['','MAIN','test','main','../beta','__proto__'])
    assert.throws(()=>loadSettings({...env,OPENNOVA_DATA_PROFILE:profile}),/invalid_agent_configuration/);
  for(const path of [undefined,'relative',other])
    assert.throws(()=>loadSettings({...env,OPENNOVA_APP_DATA:path}),/invalid_agent_configuration/);
  symlinkSync(other,join(data,'auth'));
  assert.throws(()=>loadSettings(env),/invalid_agent_configuration/);
});
