import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {once} from 'node:events';
import {Socket} from 'node:net';
import {createServer,get} from 'node:http';
import {execFileSync} from 'node:child_process';
import {prepareHarnessProxy} from '../settings.mjs';
import {startProxyRuntime} from '../harness-proxy.mjs';
import {installProxyFromEnvironment,proxyRouteFor,proxyEnvironmentForChild} from '../../../engine/harness/packages/util/http-proxy/lib/index.js';
import {scrubbedParentEnv} from '../../../engine/harness/packages/subprocess/subprocess/lib/index.js';

test('only a packaged unified Harness starts without a frozen proxy and masks Harness-home defaults',()=>{
  const inherited={OPENNOVA_PACKAGED:'1',OPENNOVA_CONFIG:'/tmp/fixture.json',OPENNOVA_PROXY:'old',NODE_USE_ENV_PROXY:'1',
    HTTP_PROXY:'old',https_proxy:'old',hTtPs_pRoXy:'old',ALL_PROXY:'old',no_proxy:'old'};
  for(const profile of ['main','test','beta']){
    const env={...inherited,OPENNOVA_DATA_PROFILE:profile};
    assert.equal(prepareHarnessProxy(env),true);
    assert.ok(!Object.values(env).includes('old'));
    for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','NODE_USE_ENV_PROXY']){
      assert.equal(env[key],'');
      assert.equal(env[key.toLowerCase()],'');
    }
  }
  for(const env of [inherited,{...inherited,OPENNOVA_PACKAGED:'0',OPENNOVA_DATA_PROFILE:'test'}]){
    assert.equal(prepareHarnessProxy(env),false);
    assert.equal(env.https_proxy,'old');
  }
});

test('running Harness rotates Node, fetch, web routes and child environments without replay', {timeout:15000}, async t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-proxy-')),config=join(home,'voice.local.json');
  const save=app=>{
    writeFileSync(config+'.next',JSON.stringify({app,agent:{}}));
    renameSync(config+'.next',config);
  };
  const original={...process.env};
  const servers=[],hits=[],held=Promise.withResolvers(),resume=Promise.withResolvers();
  let runtime,dispose;
  t.after(async()=>{
    resume.resolve();
    await runtime?.close();
    await dispose?.();
    for(const server of servers){server.closeAllConnections();server.close();}
    for(const key of Object.keys(process.env))if(!(key in original))delete process.env[key];
    Object.assign(process.env,original);
    rmSync(home,{recursive:true,force:true});
  });
  async function endpoint(label){
    const server=createServer(async (req,res)=>{
      const path=new URL(req.url,'http://fixture.invalid').pathname;
      hits.push(label+path);
      if(path==='/hold'){held.resolve();await resume.promise;}
      res.end(label);
    });
    servers.push(server);
    server.listen(0,'127.0.0.1');await once(server,'listening');
    return 'http://127.0.0.1:'+server.address().port;
  }
  const origin=await endpoint('direct'),a=await endpoint('A'),b=await endpoint('B');
  const url=origin.replace('127.0.0.1','model.invalid');
  const connect=Socket.prototype.connect;
  // Only the three loopback ports can be reached. Simulate literal private
  // addresses below the routing layer, without DNS or outside connections.
  t.mock.method(Socket.prototype,'connect',function(...args){
    const [options,callback]=Array.isArray(args[0])?args[0]:args;
    assert.ok(servers.some(server=>server.address().port===Number(options.port)));
    return connect.call(this,{...options,host:'127.0.0.1',family:4},callback);
  });
  const nodeGet=target=>new Promise((resolve,reject)=>get(target,res=>{
    let body='';res.on('data',part=>body+=part);res.on('end',()=>resolve(body));
  }).on('error',reject));
  const read=async target=>(await fetch(target)).text();
  const route=()=>proxyRouteFor(new URL(url));
  let system={HTTP_PROXY:a,HTTPS_PROXY:b};
  const noProxy='localhost,127.0.0.1,::1,[::1],.ts.net,100.64.0.0-100.127.255.255';
  save({proxyMode:'system'});
  const resolveProxy=({app})=>{
    const env={NO_PROXY:noProxy};
    if(app.invalid)return {env,warning:'private settings'};
    if(app.proxyMode==='direct')return {env};
    return {env:{...env,NODE_USE_ENV_PROXY:'1',...(app.proxy?{HTTP_PROXY:app.proxy,HTTPS_PROXY:app.proxy,OPENNOVA_PROXY:app.proxy}:system)}};
  };
  // Simulate profile-boot installing its direct baseline before provider.apply.
  dispose=await installProxyFromEnvironment({get:()=>undefined},assert.fail);
  Object.assign(process.env,{ALL_PROXY:'stale',https_proxy:'stale',no_proxy:'*',OPENNOVA_PROXY:'stale'});
  runtime=startProxyRuntime({config,resolveProxy,interval:30});
  await runtime.refresh();
  const first=route().dispatcher;
  await runtime.refresh();assert.equal(route().dispatcher,first);
  assert.equal(route().proxy,a);
  assert.equal(proxyRouteFor(new URL('https://login.invalid')).proxy,b);
  assert.equal(process.env.ALL_PROXY,undefined);
  assert.equal(process.env.OPENNOVA_PROXY,undefined);
  assert.equal(proxyEnvironmentForChild().HTTPS_PROXY,b);
  const child=()=>JSON.parse(execFileSync(process.execPath,['-e',
    'console.log(JSON.stringify([process.env.HTTP_PROXY,process.env.HTTPS_PROXY,process.env.NODE_USE_ENV_PROXY]))'],
    {env:scrubbedParentEnv(),encoding:'utf8'}));
  assert.deepEqual(child(),[a,b,'1']);
  for(const host of ['127.0.0.1','100.70.20.1','host.ts.net']){
    const target=url.replace('model.invalid',host);
    assert.equal(await read(target),'direct');
    assert.equal(await nodeGet(target),'direct');
  }
  const inFlight=read(url+'/hold');
  await held.promise;
  system={HTTP_PROXY:b,HTTPS_PROXY:a};
  async function observed(check){
    for(let i=0;i<100;i++){if(check())return;await wait(15);}
    assert.fail('policy update was not detected');
  }
  await observed(()=>route().proxy===b);
  assert.deepEqual(child(),[b,a,'1']);
  assert.equal(await read(url),'B');
  assert.equal(await nodeGet(url),'B');
  save({proxy:a});await runtime.refresh();
  assert.equal(process.env.OPENNOVA_PROXY,a);
  assert.equal(await nodeGet(url),'A');
  save({proxyMode:'direct'});
  await observed(()=>!route().proxied);
  assert.deepEqual(child(),[null,null,null]);
  assert.deepEqual(proxyEnvironmentForChild(),{});
  assert.equal(process.env.no_proxy,undefined);
  assert.equal(process.env.NO_PROXY,noProxy);
  assert.equal(await read(url),'direct');
  assert.equal(await nodeGet(url),'direct');
  resume.resolve();assert.equal(await inFlight,'A');
  assert.deepEqual(hits.filter(x=>x.endsWith('/hold')),['A/hold']);
  save({invalid:true});assert.equal(await runtime.refresh(),false);
  assert.equal(await read(origin),'direct');
  for(const url of ['https://auth.openai.com/fixture','https://api.openai.com/v1/responses','https://api.openai.com/v1/models'])
    await assert.rejects(fetch(url),error=>error.cause?.message==='proxy_configuration_unavailable');
  save({proxyMode:'system'});assert.equal(await runtime.refresh(),true);
  assert.equal(await read(url),'B');
});
