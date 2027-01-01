import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {controllerLayout,ensureConfiguration,saveSettings} from '../runner.mjs';

test('native IPC tests an unsaved route in isolation and each login uses the latest saved route',
  {skip:process.platform!=='darwin',timeout:15000},async t=>{
    const home=mkdtempSync(join(tmpdir(),'native-proxy-'));
    t.after(()=>rmSync(home,{recursive:true,force:true}));
    const args=['--native-windows','--bundle-id=local.opennova.workbench-candidate','--data-profile=test'];
    const root=join(home,'app'),layout=controllerLayout(args,root,home,{});
    const manual={proxyMode:'manual',proxy:'http://127.0.0.1:7893'};
    ensureConfiguration(layout);saveSettings(layout,manual);
    const first=readFileSync(layout.settings,'utf8');
    for(const dir of ['packaging/macos','services/runtime','tools/voice','services/agent','output/bot/web','../runtime/bin'])
      mkdirSync(join(root,dir),{recursive:true});
    for(const name of ['index','workbench'])writeFileSync(join(root,'output/bot/web',name+'.html'),'fixture');
    for(const name of ['git-environment','paths','sources','network-proxy'])
      copyFileSync(new URL('../../../services/runtime/'+name+'.mjs',import.meta.url),join(root,'services/runtime',name+'.mjs'));
    const runner=join(root,'packaging/macos/runner.mjs');
    writeFileSync(runner,"import '../../system-fixture.mjs';\n"+readFileSync(new URL('../runner.mjs',import.meta.url),'utf8'));
    writeFileSync(join(root,'system-fixture.mjs'),String.raw`
      import cp from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      import {readFileSync} from 'node:fs';
      cp.execFileSync=(file,args,options)=>{
        if(file!=='/usr/sbin/scutil'||String(args)!=='--proxy'||options.env.HOME)throw Error('unexpected command');
        return readFileSync(new URL('./mock-system',import.meta.url),'utf8');
      };
      syncBuiltinESMExports();
    `);
    symlinkSync(process.execPath,layout.node);
    // Intercept below fetch before a socket or DNS request can leave this fixture.
    // Record the actual first hop for both the discovery child and the mock login.
    const guard=join(root,'services/runtime/guard.mjs');
    writeFileSync(guard,String.raw`
      import net from 'node:net';
      import {appendFileSync} from 'node:fs';
      const file=new URL('../../hops',import.meta.url);
      net.Socket.prototype.connect=function(...args){
        const [options]=Array.isArray(args[0])?args[0]:net._normalizeArgs(args);
        appendFileSync(file,JSON.stringify([options.host,Number(options.port)])+'\n');
        throw Object.assign(Error('fixture-private'),{code:'ECONNREFUSED'});
      };
    `);
    const probe='services/runtime/oauth-proxy-check.mjs';
    writeFileSync(join(root,probe),"import './guard.mjs';\n"+readFileSync(new URL('../../../'+probe,import.meta.url),'utf8'));
    writeFileSync(join(root,'services/agent/authorize.mjs'),String.raw`
      import '../runtime/guard.mjs';
      export async function authorizeAccount(args,{log}){
        log('请打开 http://127.0.0.1:43210/login ，在 OpenAI 页面选择账号。');
        log('fixture-private');
        console.error('fixture-private');
        await fetch('https://auth.openai.com/.well-known/openid-configuration');
      }
      export function authorizationFailureText(){return '未能登录（api_error，HTTP 403）';}
    `);
    writeFileSync(join(root,'tools/voice/start.mjs'),String.raw`
      export async function launch(options,{env}){
        if(env.NODE_USE_ENV_PROXY||env.HTTP_PROXY||env.HTTPS_PROXY||env.OPENNOVA_PROXY)
          throw Error('dirty boot');
      }
    `);
    // The controller only checks availability; do not bind any application port.
    const wrapper=join(root,'fixture.mjs');
    writeFileSync(wrapper,String.raw`
      import net from 'node:net';
      import {main} from './packaging/macos/runner.mjs';
      const listen=net.Server.prototype.listen;
      net.Server.prototype.listen=function(options,callback){return listen.call(this,{...options,port:0},callback);};
      await main();
    `);
    const child=spawn(process.execPath,[wrapper,...args],{cwd:home,env:{HOME:home,HTTPS_PROXY:'http://127.0.0.1:7800',NODE_USE_ENV_PROXY:'1'}});
    const exit=once(child,'close');t.after(()=>child.kill('SIGKILL'));
    const stream=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let output='';
    child.stderr.on('data',chunk=>output+=chunk);
    async function next(type){
      for(;;){
        const {value,done}=await stream.next();
        assert.ok(!done,output);output+=value;
        const event=JSON.parse(value);
        if(event.type===type)return event;
        assert.notEqual(event.type,'error',value);
      }
    }
    const send=data=>child.stdin.write(JSON.stringify(data)+'\n');
    assert.equal((await next('settings')).proxyMode,'manual');
    send({action:'test-proxy',requestId:'test-1',proxyMode:'manual',proxy:'http://127.0.0.1:7894',target:'https://fixture-private'});
    const check=await next('proxy-test');
    assert.equal(check.requestId,'test-1');
    assert.equal(check.ok,false);assert.match(check.text,/手动代理.*拒绝/);
    assert.equal(readFileSync(layout.settings,'utf8'),first);
    send({command:'test-proxy',requestId:'test-2',proxyMode:'manual',proxy:'http://u:fixture-private@bad.test'});
    const blocked=await next('proxy-test');
    assert.equal(blocked.requestId,'test-2');assert.equal(blocked.ok,false);
    const snapshot=join(root,'mock-system');
    const system=(port,exceptions='')=>writeFileSync(snapshot,
      '<dictionary> {\n HTTPEnable : 1\n HTTPPort : '+port+'\n HTTPProxy : 127.0.0.1\n'+exceptions+'}\n');
    system(7895);
    send({action:'test-proxy',requestId:'test-3',proxyMode:'system',proxy:''});
    assert.match((await next('proxy-test')).text,/系统 HTTP 代理.*拒绝/);
    system(7895,' ExceptionsList : <array> {\n  0 : *.openai.com\n }\n');
    send({action:'test-proxy',requestId:'test-4',proxyMode:'system',proxy:''});
    assert.match((await next('proxy-test')).text,/例外规则.*直接连接.*拒绝/);
    system(7896);
    for(const mode of ['manual','system','direct']){
      if(mode!=='manual'){
        send({action:'save-settings',proxyMode:mode,proxy:''});
        assert.equal((await next('settings')).proxyMode,mode);
      }
      send({action:'authorize'});
      assert.equal((await next('open-url')).url,'http://127.0.0.1:43210/login');
      assert.match((await next('error')).text,/api_error.*HTTP 403/);
    }
    send({action:'quit'});
    assert.equal((await exit)[0],0);
    assert.deepEqual(readFileSync(join(root,'hops'),'utf8').trim().split('\n').map(line=>JSON.parse(line)),
      [['127.0.0.1',7894],['127.0.0.1',7895],['auth.openai.com',443],
        ['127.0.0.1',7893],['127.0.0.1',7896],['auth.openai.com',443]]);
    const log=join(layout.logs,'application.log');
    assert.doesNotMatch(output+(existsSync(log)?readFileSync(log,'utf8'):''),/fixture-private|dirty boot/);
  });
