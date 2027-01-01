/** Signed launch routing with temporary data, synthetic receipts and no account or model. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {closeSync,constants,existsSync,linkSync,mkdirSync,mkdtempSync,openSync,readFileSync,
  readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {appEnvironment,controllerLayout,ensureConfiguration,openSpace} from '../runner.mjs';
import {launchEnvironment} from '../../../services/bot/launch-environment.mjs';

const native='--native-windows',candidate='--bundle-id=local.opennova.workbench-candidate';
const beta='--bundle-id=local.opennova.friends-beta',trial='--bundle-id=local.opennova.workbench-trial';
const runner=fileURLToPath(new URL('../runner.mjs',import.meta.url));
const spaces=[['main','OpenNova Workbench Candidate',19760,'siwc-keychain'],
  ['beta','OpenNova Beta',19960,'siwc-keychain-beta'],['test','OpenNova Test',20060,'siwc-keychain-test']];
const inherited={OPENNOVA_DATA_PROFILE:'beta',OPENNOVA_FRIENDS_BETA:'1',OPENNOVA_SPARK_API_ONLY:'1',
  OPENNOVA_KEYCHAIN_HELPER:'/foreign',OPENNOVA_SIWC_STORAGE:'/foreign',OPENNOVA_CONFIG:'/foreign',
  OPENNOVA_APP_DATA:'/foreign',OPENNOVA_WORKSPACE:'/foreign',OPENNOVA_BOT_PORT:'12345',OPENNOVA_BOT_HOME:'/foreign',
  OPENNOVA_BOT_WEB_PORT:'12346',OPENNOVA_DEVELOPER_MODE:'1',HTTPS_PROXY:'https://foreign.example',
  OPENNOVA_SPARK_TOKEN:'foreign',NODE_OPTIONS:'--require=foreign',DYLD_INSERT_LIBRARIES:'foreign',
  GIT_CONFIG_COUNT:'1',PATH:'/foreign',HOME:'/foreign',SSH_AUTH_SOCK:'foreign',ARK_API_KEY:'foreign'};

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova spaces ')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'App/Contents/Resources/app'),support=join(home,'Library/Application Support');
  const layout=name=>controllerLayout([native,candidate,...(name?['--data-profile='+name]:[])],root,home,inherited);
  const old=join(home,'Old Beta/Contents/Resources/app');
  mkdirSync(join(old,'packaging/macos'),{recursive:true});
  writeFileSync(join(old,'packaging/macos/friends-beta.json'),'{}');
  return {home,root,support,layout,old,legacy:controllerLayout([native,beta],old,home,{})};
}

test('candidate derives all endpoints and helpers from the signed selector, never from the inherited environment',t=>{
  const {layout,home,support,root}=fixture(t);
  assert.deepEqual(layout(),layout('main'));
  for(const [name,folder,base,helper] of spaces){
    const l=layout(name),data=join(support,folder);
    assert.equal(l.data,data);
    assert.equal(l.dataProfile,name);
    assert.equal(l.friendsBeta,undefined);
    assert.equal(l.upgradeDirectory,layout().upgradeDirectory);
    assert.equal(l.mainData,layout().data);
    assert.deepEqual([l.port,l.webPort,l.ttsPort],[base,base+1,base+2]);
    const env=appEnvironment(l,inherited);
    assert.equal(env.OPENNOVA_DATA_PROFILE,name);
    assert.equal(env.OPENNOVA_KEYCHAIN_HELPER,join(root,'output/bin',helper));
    assert.equal(env.HOME,home);
    assert.equal(env.OPENNOVA_FRIENDS_BETA,undefined);
    assert.equal(env.OPENNOVA_SPARK_API_ONLY,undefined);
    assert.equal(env.OPENNOVA_DEVELOPER_MODE,undefined);
    assert.equal(env.OPENNOVA_BOT_PORT,String(base));
    assert.equal(env.OPENNOVA_BOT_WEB_PORT,String(base+1));
    assert.equal(env.OPENNOVA_APP_DATA,data);
    assert.equal(env.OPENNOVA_BOT_HOME,join(data,'bot'));
    assert.equal(env.OPENNOVA_WORKSPACE,join(data,'Workspace'));
    assert.equal(env.OPENNOVA_SIWC_STORAGE,join(data,'auth'));
    assert.equal(env.OPENNOVA_CONFIG,join(data,'config/voice.local.json'));
    assert.equal(env.OPENNOVA_SECRETS_FILE,join(data,'config/secrets.local.json'));
    assert.ok(!JSON.stringify(env).includes('foreign'));
    const host=spawnSync(process.execPath,['-e','process.stdout.write(JSON.stringify(process.env))'],
      {cwd:home,env:launchEnvironment(env),encoding:'utf8',timeout:5000});
    assert.equal(host.status,0);
    const actual=JSON.parse(host.stdout);
    for(const key of ['DATA_PROFILE','KEYCHAIN_HELPER','BOT_PORT','BOT_WEB_PORT','BOT_HOME',
        'APP_DATA','SIWC_STORAGE','SECRETS_FILE','CONFIG','WORKSPACE']){
      assert.equal(actual['OPENNOVA_'+key],env['OPENNOVA_'+key]);
    }
    assert.ok(!host.stdout.includes('foreign'));
  }
  assert.ok(!existsSync(support));
});

test('invalid, duplicate, ambiguous and legacy selectors cannot fall back to a different library',t=>{
  const {root,home,old,support}=fixture(t);
  for(const args of [['--data-profile=beta'],[native,trial,'--data-profile=main'],
      [native,candidate,'--data-profile=beta','--data-profile=beta'],[native,candidate,'--data-profile=test','--data-profile=main'],
      [native,candidate,'--authorize','--diagnose'],[native,candidate,'--data-profile='],
      [native,candidate,'--data-profile=../../'],[native,candidate,'--data-profile=Main'],
      [native,candidate,'--data-profile','beta'],[native,candidate,'--owner']]){
    assert.throws(()=>controllerLayout(args,root,home,inherited));
  }
  assert.throws(()=>controllerLayout([native,beta,'--data-profile=main'],old,home,{}));
  assert.throws(()=>controllerLayout([native,candidate,'--data-profile=beta'],old,home,{}));
  assert.ok(!existsSync(support));
});

test('diagnostics for all three cold starts are read only and expose no user settings',t=>{
  const {home,support}=fixture(t);
  for(const [name,folder,base,helper] of spaces){
    const args=name==='main'?[]:['--data-profile='+name];
    const result=spawnSync(process.execPath,[runner,native,candidate,'--diagnose',...args],
      {cwd:home,encoding:'utf8',env:{HOME:home,OPENNOVA_DATA_PROFILE:'test',OPENNOVA_SPARK_TOKEN:'foreign'}});
    // This is a source tree, so a diagnostic may report missing build products.
    const data=JSON.parse(result.stdout);
    assert.equal(data.type,'diagnostic');
    assert.equal(data.dataProfile,name);
    assert.equal(data.data,join(support,folder));
    assert.deepEqual([data.port,data.webPort,data.ttsPort],[base,base+1,base+2]);
    assert.equal(data.files.keychain.path,join(dirname(runner),'../../output/bin',helper));
    assert.equal(data.files.proxyPolicy.exists,true);
    assert.equal(data.files.proxyTest.exists,true);
    assert.ok(!result.stdout.includes('foreign'));
  }
  assert.ok(!existsSync(support));
});

test('old Beta and unified Beta use one instance fence, including before config repair or authorization',async t=>{
  const {layout,legacy}=fixture(t);
  const current=layout('beta');
  assert.equal(current.data,legacy.data);
  const lock=join(legacy.data,'application.lock');
  mkdirSync(lock,{recursive:true});
  const owner=JSON.stringify({id:'older',pid:process.pid});
  writeFileSync(join(lock,'owner.json'),owner);
  await assert.rejects(openSpace(current),/旧 Beta/);
  await assert.rejects(openSpace(current,true),/当前数据空间/);
  assert.deepEqual(readdirSync(legacy.data),['application.lock']);
  assert.equal(readFileSync(join(lock,'owner.json'),'utf8'),owner);
  rmSync(lock,{recursive:true});
  // Port zero requests a temporary OS-selected port in this isolated fixture.
  const opened=await openSpace({...current,port:0,webPort:0});
  try{
    assert.equal(opened.env.OPENNOVA_DATA_PROFILE,'beta');
    await assert.rejects(openSpace(legacy),/已在运行/);
    assert.equal(JSON.parse(readFileSync(join(lock,'owner.json'))).pid,process.pid);
  }finally{opened.unlock();}
  assert.ok(!existsSync(lock));
});

test('old external project, sealed grant, settings, raw receipts and account files stay in their own space',async t=>{
  const {layout,home,legacy}=fixture(t);
  ensureConfiguration(legacy);
  const external=join(home,'external project');
  mkdirSync(external);
  const unchanged=new Map();
  for(const [name,value] of [
    ['bot/bridge.sqlite','synthetic database'],['bot/external.json',JSON.stringify({external})],
    ['bot/credentials/spark-api.json','{"sealedGuest":"synthetic"}'],['bot/model-providers.json','{"fixture":"beta"}'],
    ['bot/spark-quick/old.json','{"state":"pending"}'],['auth/chatgpt-auth.json','sealed simulation'],
    ['config/voice.local.json','{"tts":{"provider":"doubao"},"legacy":true}']]){
    const path=join(legacy.data,name);
    mkdirSync(dirname(path),{recursive:true});writeFileSync(path,value);unchanged.set(path,value);
  }
  writeFileSync(join(external,'receipt.json'),'pending');unchanged.set(join(external,'receipt.json'),'pending');
  for(const name of ['main','beta','test','main','beta']){
    const space=layout(name);
    const opened=await openSpace({...space,port:0,webPort:0});
    opened.unlock();
    if(name!=='beta'){
      for(const file of ['bot/bridge.sqlite','bot/credentials/spark-api.json','bot/model-providers.json',
          'auth/chatgpt-auth.json','bot/spark-quick/old.json'])assert.ok(!existsSync(join(space.data,file)));
    }
    for(const [path,value] of unchanged)assert.equal(readFileSync(path,'utf8'),value);
  }
});

test('an orphaned host is not adopted, contacted or terminated',async t=>{
  const {layout}=fixture(t);
  let connections=0;
  const server=createServer(socket=>{connections++;socket.destroy();});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');t.after(()=>server.close());
  const space=layout('test');
  mkdirSync(space.botHome,{recursive:true});
  writeFileSync(join(space.botHome,'client.token'),'synthetic');
  for(const [port,webPort] of [[server.address().port,0],[0,server.address().port]]){
    await assert.rejects(openSpace({...space,port,webPort}),/端口/);
    assert.deepEqual(readdirSync(space.data),['bot']);
    assert.equal(readFileSync(join(space.botHome,'client.token'),'utf8'),'synthetic');
  }
  assert.equal(connections,0);
  assert.equal(server.listening,true);
  assert.ok(!existsSync(join(space.data,'application.lock')));
});

test('a profile alias and a linked credential fail before initialization',async t=>{
  const {layout}=fixture(t);
  const main=layout(),beta=layout('beta'),isolated=layout('test');
  mkdirSync(main.data,{recursive:true});
  symlinkSync(main.data,beta.data);
  await assert.rejects(openSpace(beta),/链接/);
  assert.deepEqual(readdirSync(main.data),[]);
  mkdirSync(join(isolated.botHome,'credentials'),{recursive:true});
  writeFileSync(join(main.data,'original'),'synthetic');
  for(const name of ['spark-api.json','bailian.key','minimax-image.key']){
    const path=join(isolated.botHome,'credentials',name);
    linkSync(join(main.data,'original'),path);
    await assert.rejects(openSpace(isolated),/链接/);
    rmSync(path);
  }
  assert.ok(!existsSync(isolated.config));
  assert.equal(readFileSync(join(main.data,'original'),'utf8'),'synthetic');
});

test('the main upgrade gate protects beta and test before touching either library',{skip:process.platform!=='darwin'},t=>{
  const {home,layout}=fixture(t);
  const gate=join(layout().data,'feature-upgrades/.launch-lock');
  mkdirSync(gate,{recursive:true});
  const lock=openSync(gate,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NONBLOCK|0x20);
  try{
    for(const name of ['test','beta']){
      const result=spawnSync(process.execPath,[runner,native,candidate,'--data-profile='+name,'--authorize'],
        {cwd:home,env:{HOME:home},encoding:'utf8',timeout:5000});
      assert.equal(result.status,1);
      assert.match(JSON.parse(result.stdout).text,/升级进度/);
      assert.ok(!existsSync(layout(name).data));
    }
  }finally{closeSync(lock);}
});

test('native cold-start preferences are private, persistent and isolated from the current session',
  {skip:process.platform!=='darwin'},t=>{
    const {home}=fixture(t);
    const native=fileURLToPath(new URL('../',import.meta.url));
    const mock=join(home,'main.swift'),binary=join(home,'profile-test');
    writeFileSync(mock,[
      'import Foundation',
      'let mockEnv = ["HOME":"/foreign","TMPDIR":"/foreign","NODE_OPTIONS":"--require=foreign",',
      '  "OPENNOVA_DATA_PROFILE":"test","OPENNOVA_KEYCHAIN_HELPER":"/foreign","OPENNOVA_FRIENDS_BETA":"1",',
      '  "OPENNOVA_DEVELOPER_MODE":"1","SSH_AUTH_SOCK":"/foreign","PATH":"/foreign","LANG":"zh_CN.UTF-8"]',
      'let child = packagedEnvironment(mockEnv, diagnose: false)',
      'precondition(Set(child.keys).isSubset(of: ["HOME","TMPDIR","LANG","USER","LOGNAME","PATH"]))',
      'precondition(child["HOME"] != nil && !child.values.contains("/foreign") && child["LANG"] == mockEnv["LANG"])',
      'precondition(packagedEnvironment(mockEnv, diagnose: true)["HOME"] == mockEnv["HOME"])',
      'let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)',
      'let pref = root.appendingPathComponent("OpenNova Data Space")',
      'func readSpace() throws -> DataSpace { try DataSpace.load(from: pref) }',
      'let current = try readSpace()',
      'precondition(current == .main && current.webStore == nil)',
      'precondition(DataSpace.beta.webStore != nil && DataSpace.test.webStore != DataSpace.beta.webStore)',
      'for next in [DataSpace.beta, .test, .main] {',
      '  try next.save(to: pref)',
      '  let reopened = try readSpace()',
      '  precondition(reopened == next && current == .main)',
      '  let attrs = try FileManager.default.attributesOfItem(atPath: pref.path)',
      '  precondition(attrs[.posixPermissions] as? Int == 0o600)',
      '}',
      'try Data("junk".utf8).write(to: pref)',
      'precondition((try? readSpace()) == nil)',
      'try FileManager.default.removeItem(at: pref)',
      'try FileManager.default.createSymbolicLink(at: pref, withDestinationURL: mockURL())',
      'func mockURL() -> URL { root.appendingPathComponent("main.swift") }',
      'precondition((try? readSpace()) == nil)',
    ].join('\n'));
    for(const [command,args] of [['/usr/bin/xcrun',['swiftc','-D','UPGRADE_GATE_TEST',join(native,'Launcher.swift'),
      join(native,'ProductWindows.swift'),mock,'-o',binary]],[binary,[]]]){
      const result=spawnSync(command,args,{cwd:home,encoding:'utf8',timeout:90000});
      assert.ifError(result.error);
      assert.equal(result.status,0,result.stderr);
    }
  });
