/** Smoke test a locally built, signed Beta bundle without installing or activating it. */
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

process.umask(0o077);
const bundle=realpathSync(process.argv[2]);
const resources=join(bundle,'Contents/Resources');
const code=join(resources,'app');
const id='local.opennova.friends-beta';
const release=JSON.parse(readFileSync(join(resources,'release.json')));
assert.equal(release.channel,'friends-beta');
assert.equal(release.bundleIdentifier,id);
assert.equal(release.developerID,false);
assert.equal(release.notarized,false);
assert.ok(existsSync(join(code,'packaging/macos/friends-beta.json')));
function verify(){
  execFileSync('/usr/bin/codesign',['--verify','--deep','--strict','-R','=identifier "'+id+'"',bundle]);
}
verify();
const home=realpathSync(mkdtempSync(join(tmpdir(),'opennova-beta-')));
const data=join(home,'Library/Application Support/OpenNova Beta');
const workspace=join(data,'Workspace');
const sample=join(workspace,'test-project.txt');
const isolated=process.argv[3]==='--isolated-host';
assert.equal(process.argv.length,isolated?4:3);

async function checkHost(url){
  const token=readFileSync(join(data,'bot/client.token'),'utf8').trim();
  const post=path=>fetch(url+path,{method:'POST',body:'{}',redirect:'error',signal:AbortSignal.timeout(5000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
  const health=await (await post('health')).json();
  assert.ok(health.ready);
  assert.equal(health.workspace,workspace);
  const models=await (await post('model-settings')).json();
  assert.equal(models.activeProvider,null);
  const chat=models.providers.find(provider=>provider.id==='chatgpt');
  assert.equal(chat.connected,false);
  assert.equal(chat.active,false);
  assert.deepEqual(chat.accounts,[]);
  for(const path of ['spark-access','computer-settings','voice-control','background-task-feature-upgrade']){
    const response=await post(path);
    assert.ok([400,403,404].includes(response.status),path);
    await response.body.cancel();
  }
  for(const path of ['','workbench']){
    const response=await fetch(url+path,{redirect:'error',signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,200);
    assert.ok((await response.text()).includes('/assets/'+(path||'app')+'.js'));
  }
  assert.ok(!existsSync(join(data,'auth/chatgpt-auth.json')));
  assert.ok(!existsSync(join(data,'bot/credentials/spark-api.json')));
  assert.ok(!existsSync(join(home,'Library/Application Support/OpenNova Workbench Candidate')));
  return post;
}

// Test the packaged host independently when another Beta occupies the fixed
// controller ports. Never add an environment override to the shipping launcher.
async function testIsolatedHost(){
  const runner=await import(pathToFileURL(join(code,'packaging/macos/runner.mjs')));
  const layout=runner.controllerLayout(['--native-windows','--bundle-id='+id],code,home,{});
  assert.ok(layout.friendsBeta);
  runner.ensureConfiguration(layout);
  const ports=[createServer(),createServer()];
  try{
    await Promise.all(ports.map(server=>once(server.listen(0,'127.0.0.1'),'listening')));
    [layout.port,layout.webPort]=ports.map(server=>server.address().port);
  }finally{
    await Promise.all(ports.map(server=>new Promise(resolve=>server.close(resolve))));
  }
  const url='http://127.0.0.1:'+layout.port+'/';
  const child=spawn(layout.node,[join(code,'services/bot/launch.mjs'),'--no-ui'],{
    cwd:code,env:runner.appEnvironment(layout,{TMPDIR:home,LANG:'en_US.UTF-8'}),stdio:'ignore',
  });
  const done=once(child,'exit');
  const deadline=setTimeout(()=>child.kill('SIGTERM'),60000);
  try{
    for(let tries=0;tries<200&&child.exitCode===null&&child.signalCode===null;tries++){
      if(existsSync(join(data,'bot/client.token'))){
        try{
          const res=await fetch(url,{signal:AbortSignal.timeout(1000),redirect:'error'});
          await res.body.cancel();
          if(res.ok)break;
        }catch{}
      }
      await delay(200);
    }
    assert.equal(child.exitCode,null,'Beta host failed to start');
    const post=await checkHost(url);
    await (await post('shutdown')).body.cancel();
    assert.equal((await done)[0],0);
  }finally{
    clearTimeout(deadline);
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
    await done;
  }
}

async function testController(){
  const url='http://127.0.0.1:19960/';
  // The native shell normally launches this exact controller. Leave the user's
  // GUI, keychain, desktop settings, candidate and external services untouched.
  const controller=spawn(join(resources,'runtime/bin/node'),[
    join(code,'packaging/macos/runner.mjs'),'--native-windows','--bundle-id='+id,
  ],{cwd:home,env:{HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'},
    stdio:['pipe','pipe','ignore']});
  const finished=once(controller,'exit');
  const deadline=setTimeout(()=>controller.stdin.end(),60000);
  let ready=false;
  try{
    for await(const line of createInterface({input:controller.stdout})){
      const event=JSON.parse(line);
      if(event.state==='failed')throw Error('Beta 启动失败，请检查端口和包内依赖。');
      if(event.state!=='ready')continue;
      assert.equal(event.url,url.slice(0,-1));
      await checkHost(url);
      ready=true;
      break;
    }
  }finally{
    clearTimeout(deadline);
    if(controller.exitCode===null&&!controller.stdin.writableEnded)controller.stdin.end('{"action":"quit"}\n');
    const [status]=await finished;
    assert.equal(status,0);
  }
  assert.ok(ready,'Beta 未能在临时用户目录启动');
}

try{
  execFileSync(join(resources,'runtime/bin/node'),[join(import.meta.dirname,'check_friends_beta_siwc.mjs'),bundle],
    {cwd:home,env:{HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin'},stdio:'inherit',timeout:45000});
  const check=isolated?testIsolatedHost:testController;
  await check();
  writeFileSync(sample,'temporary project',{flag:'wx'});
  await check();
  assert.equal(readFileSync(sample,'utf8'),'temporary project');
  verify();
  console.log('OpenNova Beta',release.version,isolated?'临时端口宿主':'固定端口控制器',
    '首次启动、工作台、空账号、权限隔离、重启与临时项目保留通过。');
}finally{
  rmSync(home,{recursive:true,force:true});
}
