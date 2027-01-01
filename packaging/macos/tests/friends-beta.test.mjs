import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {appEnvironment,controllerLayout,ensureConfiguration,saveSettings} from '../runner.mjs';

const beta=['--native-windows','--bundle-id=local.opennova.friends-beta'];
const candidate=['--native-windows','--bundle-id=local.opennova.workbench-candidate'];
function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'opennova friends ')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'OpenNova Beta.app/Contents/Resources/app');
  const marker=join(root,'packaging/macos/friends-beta.json');
  mkdirSync(dirname(marker),{recursive:true});
  writeFileSync(marker,'{}');
  return {home,root,marker,layout:controllerLayout(beta,root,home)};
}

test('the signed marker and native Beta ID must agree before any configuration access',t=>{
  const {home,root,marker,layout}=fixture(t);
  for(const args of [[],candidate,beta.slice(1),[...beta,'--authorize'],[...beta,candidate[1]],[...beta,'--native-windows']]){
    assert.throws(()=>controllerLayout(args,root,home),/OpenNova Beta/);
  }
  assert.deepEqual(controllerLayout([...beta,'--diagnose'],root,home),layout);
  rmSync(marker);
  assert.throws(()=>controllerLayout(beta,root,home,{OPENNOVA_FRIENDS_BETA:'1'}),/OpenNova Beta/);
  assert.equal(controllerLayout(candidate,root,home).port,19760);
  symlinkSync('missing',marker);
  assert.throws(()=>controllerLayout(beta,root,home),/OpenNova Beta/);
  assert.equal(existsSync(layout.data),false);
});

test('Beta isolates credentials, launch overrides, workspace, ports and upgrade paths',t=>{
  const {home,root,layout}=fixture(t);
  const overrides={HOME:'/owner',OPENNOVA_APP_DATA:'/owner',OPENNOVA_BOT_HOME:'/owner',OPENNOVA_SIWC_STORAGE:'/owner',
    OPENNOVA_BOT_PORT:'19760',OPENNOVA_BOT_WEB_PORT:'19761',OPENNOVA_CONFIG:'/owner',OPENNOVA_SPARK_API_ONLY:'0',
    GIT_DIR:'/owner',SSH_AUTH_SOCK:'/owner',OPENNOVA_SPARK_SSH_HOST:'owner',ARK_API_KEY:'owner',
    OPENNOVA_PROXY:'owner',NODE_OPTIONS:'owner',NODE_EXTRA_CA_CERTS:'owner',HTTPS_PROXY:'owner',PYTHONPATH:'owner'};
  assert.deepEqual(controllerLayout(beta,root,home,overrides),layout);
  assert.deepEqual([layout.port,layout.webPort,layout.ttsPort],[19960,19961,19962]);
  assert.equal(layout.data,join(home,'Library/Application Support/OpenNova Beta'));
  assert.equal(layout.upgradeDirectory,undefined);
  ensureConfiguration(layout);
  const env=appEnvironment(layout,overrides);
  assert.equal(env.HOME,home);
  assert.equal(env.OPENNOVA_BOT_HOME,join(layout.data,'bot'));
  assert.equal(env.OPENNOVA_WORKSPACE,join(layout.data,'Workspace'));
  assert.equal(env.OPENNOVA_SIWC_STORAGE,join(layout.data,'auth'));
  assert.equal(env.OPENNOVA_FRIENDS_BETA,'1');
  assert.equal(env.OPENNOVA_SPARK_API_ONLY,'1');
  assert.ok(!JSON.stringify(env).includes('owner'));
  assert.throws(()=>saveSettings(layout,{asrKey:'fixture'}),/邀请码/);
  const state=join(layout.botHome,'project-test');
  writeFileSync(state,'keep');
  ensureConfiguration(layout);
  assert.equal(readFileSync(state,'utf8'),'keep');
  assert.equal(existsSync(join(home,'Library/Application Support/OpenNova Workbench Candidate')),false);
});

test('Beta refuses a redirected profile or shared secrets before writing state',t=>{
  const {home,layout}=fixture(t);
  const other=join(home,'other');
  mkdirSync(other);
  mkdirSync(dirname(layout.data),{recursive:true});
  symlinkSync(other,layout.data);
  assert.throws(()=>ensureConfiguration(layout),/链接/);
  assert.equal(existsSync(join(other,'config')),false);
  rmSync(layout.data);
  mkdirSync(layout.config,{recursive:true});
  writeFileSync(join(other,'secrets'),'fixture');
  linkSync(join(other,'secrets'),layout.secrets);
  assert.throws(()=>ensureConfiguration(layout),/链接/);
  assert.equal(existsSync(layout.botHome),false);
});

test('Beta refuses shared model defaults, SIWC accounts, host IDs and callback storage locks',t=>{
  const {home,layout}=fixture(t);
  ensureConfiguration(layout);
  const privateFile=join(home,'other-settings');
  writeFileSync(privateFile,'fixture');
  for(const name of ['auth/chatgpt-auth.json','auth/chatgpt-host.json','auth/.chatgpt-auth.lock','bot/model-providers.json']){
    const target=join(layout.data,name);
    symlinkSync(privateFile,target);
    assert.throws(()=>appEnvironment(layout,{}),/链接/);
    rmSync(target);
    linkSync(privateFile,target);
    assert.throws(()=>ensureConfiguration(layout),/链接/);
    rmSync(target);
  }
  assert.equal(readFileSync(privateFile,'utf8'),'fixture');
});

test('Beta controller refuses the owner login CLI, browser pairing and secret writes even via stdin',t=>{
  const {home,root,layout}=fixture(t);
  const runner=join(root,'packaging/macos/runner.mjs');
  copyFileSync(new URL('../runner.mjs',import.meta.url),runner);
  mkdirSync(join(root,'services/runtime'),{recursive:true});
  for(const name of ['git-environment.mjs','paths.mjs','sources.mjs','network-proxy.mjs','oauth-proxy-check.mjs'])
    copyFileSync(new URL('../../../services/runtime/'+name,import.meta.url),join(root,'services/runtime',name));
  mkdirSync(join(root,'tools/voice'),{recursive:true});
  writeFileSync(join(root,'tools/voice/start.mjs'),'export async function launch() {}');
  mkdirSync(join(root,'output/bot/web'),{recursive:true});
  for(const html of ['workbench','index'])writeFileSync(join(root,'output/bot/web',html+'.html'),'fixture');
  const input=['authorize','pair','save-settings','test-proxy','quit'].map(action=>JSON.stringify({action,asrKey:'unused'})).join('\n')+'\n';
  const result=spawnSync(process.execPath,[runner,...beta],{env:{HOME:home},cwd:home,input,timeout:8000,encoding:'utf8'});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const errors=result.stdout.trim().split('\n').map(line=>JSON.parse(line)).filter(event=>event.type==='error');
  assert.deepEqual(errors.map(event=>event.text),Array(4).fill('OpenNova Beta 不支持此操作。'));
  assert.ok(!readFileSync(layout.secrets,'utf8').includes('unused'));
});

test('the two Keychain helpers compile with disjoint service names, without calling Keychain',
  {skip:process.platform!=='darwin'},t=>{
    const {home}=fixture(t);
    const source=fileURLToPath(new URL('../../../services/agent/keychain.swift',import.meta.url));
    for(const betaBuild of [false,true]){
      const output=join(home,'helper.o');
      const args=['swiftc','-emit-object',...(betaBuild?['-D','FRIENDS_BETA']:[]),source,'-o',output];
      const result=spawnSync('/usr/bin/xcrun',args,{cwd:home,encoding:'utf8',timeout:60000});
      assert.ifError(result.error);
      assert.equal(result.status,0,result.stderr);
      const object=readFileSync(output);
      assert.equal(object.includes('OpenNova.SIWC.Probe'),!betaBuild);
      assert.equal(object.includes('local.opennova.friends-beta.device-key'),betaBuild);
    }
  });
