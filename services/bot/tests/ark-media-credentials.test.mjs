import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {ROOT} from '../../runtime/sources.mjs';
import {mediaCredentialControl} from '../images/ark-credentials.mjs';
import {imageRuntimeEnv} from '../images/runtime.mjs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

function sandbox(t){
  const home=mkdtempSync(join(tmpdir(),'ark-credential-test-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return {HOME:home};
}
const status=env=>mediaCredentialControl('/media-credentials',{},env);
const save=(env,apiKey)=>mediaCredentialControl('/media-credential-save',{apiKey},env);
const configured={configured:true,status:'configured'};
const missing={configured:false,status:'missing'};
const invalid={configured:false,status:'invalid'};

test('the desktop setting updates the explicit private file the real Ark adapter selects',t=>{
  const env=sandbox(t);
  const file=join(env.HOME,'application data','config','ark.key');
  env.OPENNOVA_IMAGE_ARK_KEY_FILE=file;
  env.OPENNOVA_ARK_KEY_FILE=file;
  env.ARK_API_KEY='some-fallback';
  assert.deepEqual(status(env),missing);
  assert.deepEqual(save(env,' fixture-key '),configured);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.deepEqual(save(env,'rotated-key'),configured);
  const python=spawnSync('python3',['-B','-c',[
    'from pathlib import Path',
    'from tools.image.providers.ark_provider import resolve_credential',
    'key=resolve_credential(repo_root=Path.cwd())',
    'assert key is not None and key.secret == "rotated-key"',
  ].join('\n')],{cwd:ROOT,env:imageRuntimeEnv({source:env}),encoding:'utf8'});
  assert.equal(python.status,0,python.stderr);
  assert.deepEqual(status(env),configured);
});

test('development status follows shared fallbacks; saving takes precedence in the image-only file',t=>{
  const env=sandbox(t);
  assert.deepEqual(status(env),missing);
  const dir=join(env.HOME,'.config','opennova');
  mkdirSync(dir,{recursive:true});
  const shared=join(dir,'ark.key'),image=join(dir,'ark-image-gif.key');
  writeFileSync(shared,'shared-fixture',{mode:0o600});
  assert.deepEqual(status(env),configured);
  env.ARK_API_KEY='invalid fallback';
  assert.deepEqual(status(env),invalid);
  env.OPENNOVA_ARK_KEY_FILE=shared;
  assert.deepEqual(status(env),configured);
  writeFileSync(image,'invalid token',{mode:0o600});
  assert.deepEqual(status(env),invalid);
  assert.deepEqual(save(env,'image-only-fixture'),configured);
  assert.equal(readFileSync(shared,'utf8'),'shared-fixture');
  assert.equal(readFileSync(image,'utf8'),'image-only-fixture');
});

test('invalid input and unsafe file types never expose a token or overwrite a linked target',t=>{
  const env=sandbox(t);
  const key='original-fixture';
  const real=join(env.HOME,'original');
  const link=join(env.HOME,'configured');
  env.OPENNOVA_IMAGE_ARK_KEY_FILE=link;
  for(const value of ['', ' ',null, ['key'], 'token\nother','x'.repeat(16_385)]){
    assert.throws(()=>save(env,value),{message:'invalid_media_credential'});
  }
  writeFileSync(real,key,{mode:0o600});
  symlinkSync(real,link);
  assert.deepEqual(status(env),invalid);
  assert.throws(()=>save(env,'replacement-fixture'),{message:'media_credential_save_failed'});
  assert.equal(readFileSync(real,'utf8'),key);
  env.OPENNOVA_IMAGE_ARK_KEY_FILE=real;
  chmodSync(real,0o644);
  assert.deepEqual(status(env),invalid);
  assert.deepEqual(save(env,'replacement-fixture'),configured);
  assert.equal(statSync(real).mode&0o777,0o600);
});

test('the running host keeps independent Ark and Bailian settings after a restart',{timeout:30_000},async t=>{
  const env=sandbox(t);
  const host=await lifecycleHost(t,{hostEnv:{OPENNOVA_IMAGE_ARK_KEY_FILE:join(env.HOME,'ark.key'),DASHSCOPE_API_KEY:'',OPENNOVA_BOT_HOME:env.HOME}});
  const bailian={provider:'bailian'};
  await host.start();
  assert.deepEqual(await host.api('/media-credentials'),missing);
  assert.deepEqual(await host.api('/media-credential-save',{apiKey:'offline-fixture-key'}),configured);
  assert.deepEqual(await host.api('/media-credentials',bailian),{...missing,managed:false});
  assert.deepEqual(await host.api('/media-credential-save',{...bailian,apiKey:'offline-second-key'}),{...configured,managed:false});
  assert.equal(readFileSync(join(host.home,'credentials','bailian.key'),'utf8'),'offline-second-key');
  await host.stop();
  await host.start();
  assert.deepEqual(await host.api('/media-credentials',bailian),{...configured,managed:false});
  assert.deepEqual(await host.api('/media-credential-clear',bailian),{...missing,managed:false});
  assert.deepEqual(await host.api('/media-credentials'),configured);
});
