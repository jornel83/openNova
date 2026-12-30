/** Smoke test a locally built, signed Beta bundle without installing or activating it. */
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';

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
const url='http://127.0.0.1:19960/';

async function testController(){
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
      const token=readFileSync(join(data,'bot/client.token'),'utf8').trim();
      const post=path=>fetch(url+path,{method:'POST',body:'{}',redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
      const health=await (await post('health')).json();
      assert.ok(health.ready);
      assert.equal(health.workspace,workspace);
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
      assert.ok(!existsSync(join(data,'bot/credentials/spark-api.json')));
      assert.ok(!existsSync(join(home,'Library/Application Support/OpenNova Workbench Candidate')));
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
  await testController();
  writeFileSync(sample,'temporary project',{flag:'wx'});
  await testController();
  assert.equal(readFileSync(sample,'utf8'),'temporary project');
  verify();
  console.log('OpenNova Beta',release.version,'首次启动、工作台、权限隔离、重启与临时项目保留通过。');
}finally{
  rmSync(home,{recursive:true,force:true});
}
