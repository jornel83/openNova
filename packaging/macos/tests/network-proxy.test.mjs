import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {proxyMode,manualProxy,proxyEnvironment,resolveProxy} from '../../../services/runtime/network-proxy.mjs';
import {appEnvironment,controllerLayout,ensureConfiguration,saveSettings,settingsSummary,testProxy} from '../runner.mjs';

const legacy={proxy:'http://127.0.0.1:7890'};
const direct={proxyMode:'direct',proxy:''};
const system={proxyMode:'system',proxy:''};
const mixed={
  HTTPEnable:1,HTTPProxy:'proxy.example',HTTPPort:7890,
  HTTPSEnable:1,HTTPSProxy:'::1',HTTPSPort:7891,
};
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'proxy config '));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return name=>{
    const layout=controllerLayout(['--native-windows','--bundle-id=local.opennova.workbench-candidate','--data-profile='+name],
      join(home,'app'),home,{});
    ensureConfiguration(layout);
    return layout;
  };
}
const snapshot=data=>({readSystem:()=>data});
test('legacy and current proxy selection are independent of developer flags and inherited settings',()=>{
  assert.equal(proxyMode({}),'system');
  assert.equal(proxyMode({proxy:'  '}),'system');
  assert.equal(proxyMode(legacy),'manual');
  assert.throws(()=>proxyMode({proxyMode:'other'}));
  let reads=0;
  const readSystem=()=>{reads++;return mixed;};
  const manual=proxyEnvironment({app:legacy},{readSystem});
  assert.deepEqual(manual,{HTTP_PROXY:legacy.proxy,HTTPS_PROXY:legacy.proxy,OPENNOVA_PROXY:legacy.proxy,NODE_USE_ENV_PROXY:'1',NO_PROXY:manual.NO_PROXY});
  for(const value of ['127.0.0.1','::1','[::1]','.local','.ts.net','localhost','100.64.0.0-100.127.255.255'])
    assert.ok(manual.NO_PROXY.split(',').includes(value));
  assert.deepEqual(proxyEnvironment({app:{...legacy,proxyMode:'direct'}},{readSystem}),{NO_PROXY:manual.NO_PROXY});
  assert.equal(reads,0);
  for(const settings of [{},{app:{...legacy,proxyMode:'system',developerMode:true}}]){
    const env=proxyEnvironment(settings,{readSystem});
    assert.equal(env.OPENNOVA_PROXY,undefined);
    assert.equal(env.HTTP_PROXY,'http://proxy.example:7890');
    assert.equal(env.HTTPS_PROXY,'http://[::1]:7891');
  }
  assert.equal(reads,2);
});

test('system follows enabled top-level endpoints and exceptions without importing scoped or unsafe fields',()=>{
  const sample=[
    '<dictionary> {',' ExceptionsList : <array> {',' 0 : *.openai.com',' 1 : local.test:8000',
    ' 2 : *,bypass.test',' 3 : http://secret@hidden.test',' 4 : 169.254/16',' }',
    ' HTTPSEnable : 1',' HTTPSPort : 7897',' HTTPSProxy : 127.0.0.1',
    ' HTTPEnable : 0',' HTTPProxy : disabled.test',' HTTPPort : 1234',
    ' __SCOPED__ : <dictionary> {',' en0 : <dictionary> {',' HTTPEnable : 1',' HTTPProxy : hidden.test',' }',' }','}'
  ].join('\n');
  const {env,route}=resolveProxy({},snapshot(sample));
  assert.equal(env.HTTPS_PROXY,'http://127.0.0.1:7897');
  assert.equal(env.HTTP_PROXY,undefined);
  assert.match(route,/例外.*直连|例外.*直接连接/);
  assert.match(env.NO_PROXY,/\.openai\.com,local\.test:8000/);
  assert.doesNotMatch(JSON.stringify(env),/secret|hidden|disabled|bypass/);
  const ranges=proxyEnvironment({},snapshot({...mixed,ExceptionsList:['198.51.100/24','203.0.113.22/32','2001:db8::1','192/33']}));
  assert.match(ranges.NO_PROXY,/198\.51\.100\.0-198\.51\.100\.255,203\.0\.113\.22,2001:db8::1,\[2001:db8::1\]$/);
  for(const ExceptionsList of [['auth.openai.com:443'],['.openai.com'],['*']])
    assert.match(resolveProxy({},snapshot({...mixed,ExceptionsList})).route,/直接连接/);
  for(const ExceptionsList of [['auth.openai.com:444'],['fakeopenai.com'],['*.openai.com.evil']])
    assert.match(resolveProxy({},snapshot({...mixed,ExceptionsList})).route,/系统 HTTPS/);
  const onlyHttp=resolveProxy({},snapshot({...mixed,HTTPSEnable:0}));
  assert.equal(onlyHttp.env.HTTPS_PROXY,undefined);
  assert.match(onlyHttp.route,/系统 HTTP 代理/);
  for(const disabled of ['<dictionary> {\n}',{...mixed,HTTPEnable:0,HTTPSEnable:0,SOCKSEnable:0}]){
    const inactive=resolveProxy({},snapshot(disabled));
    assert.deepEqual(Object.keys(inactive.env),['NO_PROXY']);
    assert.match(inactive.route,/未启用/);
  }
});

test('PAC, SOCKS, invalid snapshots and lookup failures have safe, explicit diagnoses',()=>{
  for(const [data,reason] of [
    [{ProxyAutoConfigEnable:1,ProxyAutoConfigURLString:'https://secret.invalid'},/PAC/],
    [{ProxyAutoDiscoveryEnable:1},/自动发现/],[{SOCKSEnable:1},/SOCKS/],
    [{...mixed,HTTPPort:65536},/系统代理/],[{...mixed,HTTPSProxy:'secret@hidden.test'},/系统代理/],
    [{...mixed,HTTPSUser:'secret'},/系统代理/],['<dictionary> {\nHTTPEnable : 1',/系统代理/],
    ['<dictionary> {\nHTTPEnable : 1\nHTTPEnable : 0\n}',/系统代理/],[null,/系统代理/]
  ]){
    const result=resolveProxy({},snapshot(data));
    assert.deepEqual(Object.keys(result.env),['NO_PROXY']);
    assert.match(result.warning,reason);assert.doesNotMatch(JSON.stringify(result),/secret|hidden/);
  }
  const error=resolveProxy({},{readSystem(){throw Error('secret');}});
  assert.match(error.warning,/无法读取/);assert.doesNotMatch(error.warning,/secret/);
});

test('manual proxies accept only plain HTTP(S) origins and never echo or save rejected input',()=>{
  assert.equal(manualProxy(' HTTPS://Proxy.test:443/ '),'https://proxy.test');
  assert.equal(manualProxy('http://[::1]:3128'),'http://[::1]:3128');
  for(const proxy of ['',null,42,'socks5://host.test','file:///tmp','http://user:secret@host',
    'http://@host','http://host:0','http://host:65536','http://host?','http://host#','http://host/a/..',
    'http://host\\other','http://host\n','http://host,%00','http://%40host','http://test..test']){
    assert.throws(()=>manualProxy(proxy),/HTTP/);
    const result=resolveProxy({app:{proxyMode:'manual',proxy}});
    assert.deepEqual(Object.keys(result.env),['NO_PROXY']);
    assert.match(result.warning,/HTTP/);assert.doesNotMatch(result.warning,/secret/);
  }
});

test('all three spaces migrate only on save, protect credentials and start the Bot with a clean baseline',t=>{
  const create=fixture(t),main=create('main'),beta=create('beta'),isolated=create('test');
  const old=JSON.stringify({app:{...legacy,other:1},tts:{provider:'studio'}});
  writeFileSync(beta.settings,old);
  assert.equal(settingsSummary(beta).proxyMode,'manual');
  assert.equal(readFileSync(beta.settings,'utf8'),old);
  assert.equal(settingsSummary(main).proxyMode,'system');
  assert.equal(saveSettings(isolated,direct).proxyMode,'direct');
  assert.equal(saveSettings(isolated,{asrKey:'fixture'}).proxyMode,'direct');
  assert.equal(saveSettings(beta,legacy).proxyMode,'manual');
  const stored=JSON.parse(readFileSync(beta.settings));
  assert.equal(stored.app.other,1);assert.equal(stored.tts.provider,'studio');
  const inherited={HTTP_PROXY:'old',https_proxy:'old',AlL_PrOxY:'old',no_proxy:'old',NODE_USE_ENV_PROXY:'1',OPENNOVA_PROXY:'old'};
  for(const layout of [main,beta,isolated]){
    const host=appEnvironment(layout,inherited);
    assert.equal(host.OPENNOVA_CONFIG,layout.settings);
    for(const key of Object.keys(inherited))assert.equal(host[key],undefined);
    const login=appEnvironment(layout,inherited,{authorize:true,...snapshot(mixed)});
    assert.equal(login.HTTPS_PROXY,layout===beta?legacy.proxy:layout===main?'http://[::1]:7891':undefined);
    assert.equal(login.NODE_USE_ENV_PROXY,layout===isolated?undefined:'1');
    assert.doesNotMatch(JSON.stringify(login),/:"old"/);
  }
  assert.throws(()=>appEnvironment(main,inherited,{authorize:true,...snapshot({SOCKSEnable:1})}),/SOCKS/);
  assert.equal(saveSettings(beta,{proxy:''}).proxyMode,'system');
  assert.equal(saveSettings(beta,{...legacy,proxyMode:'direct'}).proxy,'');
  const before=[beta.settings,beta.secrets].map(path=>readFileSync(path,'utf8'));
  for(const input of [{proxyMode:'manual',proxy:' '},{proxyMode:'unknown'},{proxy:0},{proxyMode:null},
    {proxy:'https://u:secret@test'},{proxyMode:'direct',proxy:'https://u:secret@test'}])
    assert.throws(()=>saveSettings(beta,{...input,ttsKey:'bad'}));
  assert.deepEqual([beta.settings,beta.secrets].map(path=>readFileSync(path,'utf8')),before);
  writeFileSync(beta.settings,JSON.stringify({app:{proxy:'https://u:secret@test'}}));
  assert.equal(settingsSummary(beta).proxy,'');
  assert.throws(()=>appEnvironment(beta,{}, {authorize:true}),/代理/);
});

test('unsaved probe sends no shell flags or account state, rejects unsupported routes and leaves settings intact',async t=>{
  const layout=fixture(t)('test');
  saveSettings(layout,direct);
  const before=readFileSync(layout.settings,'utf8');
  let calls=0;
  function run(file,args,options,callback){
    calls++;
    assert.equal(file,layout.node);
    assert.deepEqual(args,[join(layout.root,'services/runtime/oauth-proxy-check.mjs')]);
    assert.deepEqual(options.env,proxyEnvironment({},snapshot(mixed)));
    callback(null,JSON.stringify({ok:true,text:'HTTP 200，授权服务配置校验通过。'}));
  }
  const result=await testProxy(layout,{...system,url:'https://secret',args:['bad'],asrKey:'secret'},{run,...snapshot(mixed)});
  assert.equal(result.ok,true);
  assert.match(result.text,/系统 HTTPS 代理.*HTTP 200/);
  for(const input of [system,{proxyMode:'manual',proxy:''},{proxyMode:'manual',proxy:'https://u:secret@test'}]){
    const error=await testProxy(layout,input,{run,...snapshot({ProxyAutoConfigEnable:1})});
    assert.equal(error.ok,false);assert.doesNotMatch(error.text,/secret/);
  }
  assert.equal(calls,1);
  assert.equal(readFileSync(layout.settings,'utf8'),before);
  for(const output of ['malformed secret','{"text":"secret","ok":true}']){
    const error=await testProxy(layout,direct,{run:(_file,_args,_options,done)=>done(null,output)});
    assert.equal(error.ok,false);assert.doesNotMatch(error.text,/secret/);
  }
});
