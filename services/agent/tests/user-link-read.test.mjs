import test from 'node:test';
import assert from 'node:assert/strict';
import {linkSync,mkdtempSync,readFileSync,renameSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadUserLinkRead,saveUserLinkRead,loadWebConfig} from '../web-config.mjs';
import {loadResearchConfig,researchTools} from '../../bot/research/config.mjs';
import {appEnvironment,controllerLayout,ensureConfiguration,saveSettings} from '../../../packaging/macos/runner.mjs';

function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'opennova-link-policy-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  t.mock.method(globalThis,'fetch',assert.fail);
  return (profile='main')=>{
    const layout=controllerLayout(['--native-windows','--bundle-id=local.opennova.workbench-candidate',
      '--data-profile='+profile],join(home,'app'),home,{});
    ensureConfiguration(layout);
    const env=appEnvironment(layout,{});
    return {layout,opts:{env},read:()=>JSON.parse(readFileSync(layout.settings,'utf8')),
      write:value=>writeFileSync(layout.settings,JSON.stringify(value))};
  };
}

test('fresh spaces allow submitted links without enabling web tools, reading a key or sharing settings',t=>{
  const space=fixture(t);
  for(const id of ['main','beta','test']){
    const {opts,layout,read}=space(id);
    writeFileSync(layout.secrets,'invalid fixture to detect a secrets read');
    const before=readFileSync(layout.settings,'utf8');
    assert.equal(loadUserLinkRead(opts),true);
    assert.equal(readFileSync(layout.settings,'utf8'),before);
    assert.equal(loadWebConfig(opts).enabled,false);
    assert.equal(read().web.enabled,false);
    const research=loadResearchConfig(opts);
    assert.equal(research.reason,'disabled');
    assert.deepEqual(researchTools([],research),['research_sources']);
    assert.equal(saveUserLinkRead(false,opts),false);
    assert.equal(loadUserLinkRead(space(id).opts),false);
  }
  saveUserLinkRead(true,space('beta').opts);
  assert.deepEqual(['main','beta','test'].map(id=>loadUserLinkRead(space(id).opts)),[false,true,false]);
});

test('legacy off stays off until opt-in, which only changes the link flag and survives a native save',t=>{
  const {opts,layout,read,write}=fixture(t)();
  const original={web:{enabled:false,provider:'deepseek',limits:{fetchCalls:2}},app:{proxyMode:'direct'},
    tts:{provider:'doubao'},other:{keep:42}};
  write(original);
  const secrets=JSON.stringify({web:{deepseek_api_key:'fixture-only'}});
  writeFileSync(layout.secrets,secrets);
  const before=readFileSync(layout.settings,'utf8');
  ensureConfiguration(layout);
  assert.equal(loadUserLinkRead(opts),false);
  assert.equal(readFileSync(layout.settings,'utf8'),before);
  assert.equal(saveUserLinkRead(true,opts),true);
  assert.equal(loadUserLinkRead(opts),true);
  assert.deepEqual(read(),{...original,web:{...original.web,readUserLinks:true}});
  assert.equal(statSync(layout.settings).mode & 0o777,0o600);
  assert.equal(readFileSync(layout.secrets,'utf8'),secrets);
  assert.equal(loadWebConfig(opts).enabled,false);
  assert.equal(loadResearchConfig(opts).available,false);
  saveSettings(layout,{proxyMode:'system',proxy:''});
  assert.equal(loadUserLinkRead(opts),true);
  assert.equal(saveUserLinkRead(false,opts),false);
  assert.equal(loadUserLinkRead(opts),false);
  assert.equal(read().app.proxyMode,'system');
});

test('turning off submitted links leaves the existing paid search policy and key requirement intact',t=>{
  const {opts,layout,write}=fixture(t)();
  write({web:{enabled:true,provider:'deepseek'}});
  assert.equal(loadUserLinkRead(opts),true);
  assert.equal(loadResearchConfig(opts).available,false);
  assert.throws(()=>loadWebConfig(opts),/deepseek_api_key_missing/);
  writeFileSync(layout.secrets,JSON.stringify({web:{deepseek_api_key:'fixture-only'}}));
  saveUserLinkRead(false,opts);
  assert.equal(loadUserLinkRead(opts),false);
  assert.equal(loadWebConfig(opts).enabled,true);
  assert.equal(loadResearchConfig(opts).available,true);
});

function rejected(opts){
  assert.equal(loadUserLinkRead(opts),false);
  assert.throws(()=>saveUserLinkRead(true,opts),{message:'invalid_web_configuration'});
}

test('invalid config fails closed without repair or credential/path disclosure',t=>{
  const {opts,layout,write}=fixture(t)();
  assert.throws(()=>saveUserLinkRead('yes',opts),/invalid_web_configuration/);
  for(const invalid of [null,[],{web:null},{web:[]},{web:{enabled:'no'}},{web:{readUserLinks:'yes'}}]){
    write(invalid);
    rejected(opts);
    assert.equal(readFileSync(layout.settings,'utf8'),JSON.stringify(invalid));
  }
  writeFileSync(layout.settings,'fixture-private');
  rejected(opts);
  assert.equal(readFileSync(layout.settings,'utf8'),'fixture-private');
  rmSync(layout.settings);
  rejected(opts);
});

test('other profiles, file aliases and linked configuration directories are rejected',t=>{
  const space=fixture(t),{opts,layout}=space('main'),foreign=space('test').layout;
  const original=readFileSync(foreign.settings,'utf8');
  rejected({env:{...opts.env,OPENNOVA_DATA_PROFILE:'beta'}});
  rejected({...opts,configFile:foreign.settings});
  rejected({env:{...opts.env,OPENNOVA_CONFIG:foreign.settings}});
  rejected({env:{...opts.env,OPENNOVA_DATA_PROFILE:undefined,OPENNOVA_FRIENDS_BETA:'1'}});
  rmSync(layout.settings);
  linkSync(foreign.settings,layout.settings);
  rejected(opts);
  rmSync(layout.settings);
  symlinkSync(foreign.settings,layout.settings);
  rejected(opts);
  renameSync(layout.config,layout.config+'-old');
  symlinkSync(foreign.config,layout.config);
  rejected(opts);
  renameSync(layout.data,layout.data+'-old');
  symlinkSync(foreign.data,layout.data);
  rejected(opts);
  assert.equal(readFileSync(foreign.settings,'utf8'),original);
});
