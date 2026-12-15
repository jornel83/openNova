import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Operations} from '../operations.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {motionProgress,planInitialMotions} from '../tasks/recast-motion.mjs';

function fixture(t){
  const sourceWorkspace=realpathSync(mkdtempSync(join(tmpdir(),'recast-plan-')));
  t.after(()=>rmSync(sourceWorkspace,{force:true,recursive:true}));
  const shots=['top','local','left','full'].map(id=>{
    if(id==='local')return {id,kind:'local'};
    const path=id+'.png';
    const bytes=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.from(id)]);
    writeFileSync(join(sourceWorkspace,path),bytes);
    return {id,kind:'generate',firstFrame:{path,sha256:createHash('sha256').update(bytes).digest('hex')}};
  });
  const segments=shots.map(({id},i)=>({shot:id,inFrame:30*i,outFrame:30*i+30,
    ...(i===0?{bottom:{path:'lower.mp4'}}:i===2?{right:{path:'side.mp4'}}:{})}));
  const recipes=shots.filter(s=>s.kind==='generate').map(({id})=>({id,duration:4,prompt:'动作 '+id}));
  const board={task:{sourceWorkspace},projectId:'private-project',manifestSha256:'a'.repeat(64),
    plan:{shots,target:{fps:24}},recipes,timeline:{segments},check(){}};
  const calls=[];
  let provider='one',failed;
  const tasks={
    modelProviderRef:()=>({id:'test',model:provider}),
    async recastVision({providerRef,filename,mime,requireVision,bytes,question,signal}){
      const id=bytes.subarray(8).toString();
      assert.equal(filename,'first-frame.png');
      assert.equal(mime,'image/png');
      assert.ok(requireVision);
      assert.ok(!question.includes(sourceWorkspace));
      assert.ok(!question.includes(board.projectId));
      assert.doesNotMatch(question,/lower\.mp4|side\.mp4/);
      assert.match(question,/"hasBase":false/);
      const data=JSON.parse(question.split('\n').at(-1));
      assert.deepEqual(data,{motion:'动作 '+id,duration:4,visibleSeconds:1.25,...(id!=='full'?{split:id}:{})});
      calls.push([id,providerRef.model]);
      if(id===failed){
        await delay(10,undefined,{signal});
        return {status:'unreadable',content:''};
      }
      return {status:'read',content:JSON.stringify({prompt:'A steady shot of the '+id+' area.',exclude:[],route:'veda'})};
    }
  };
  return {board,tasks,calls,fail:id=>failed=id,select:model=>provider=model};
}

test('preflight shares in-flight work, resumes only the missing shot, and isolates projects, boards and models',async t=>{
  const {tasks,board,calls,fail,select}=fixture(t);
  const start=(override={})=>planInitialMotions(tasks,{...board,...override});
  fail('left');
  const first=start();
  const duplicate=start();
  select('two');
  for(const outcome of await Promise.allSettled([first,duplicate]))assert.match(outcome.reason.message,/recast_motion_unreadable/);
  assert.deepEqual(calls,[['top','one'],['left','one'],['full','one']]);
  fail(null);
  select('one');
  const ready=await start();
  assert.deepEqual(ready.map(m=>m.id),['top','left','full']);
  for(const m of ready){
    assert.equal(m.route,'veda');
    assert.equal(m.sha256,board.plan.shots.find(s=>s.id===m.id).firstFrame.sha256);
    assert.ok(m.prompt.includes('the '+m.id+' area'));
  }
  assert.deepEqual(calls.slice(3),[['left','one']]);
  select('two');
  await start();
  assert.deepEqual(calls.slice(-3),[['top','two'],['left','two'],['full','two']]);
  await start({projectId:'other'});
  await start({manifestSha256:'b'.repeat(64)});
  assert.equal(calls.length,13);
});

test('first planning binds the template contact sheet and accepted frame feedback to this shot',async t=>{
  const {board,tasks}=fixture(t);
  const root=board.task.sourceWorkspace;
  const path=join(root,'inputs','template.mp4');
  mkdirSync(join(root,'inputs'));
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=s=96x64:r=24:d=1.25','-c:v','libx264',path]);
  const sha256=createHash('sha256').update(readFileSync(path)).digest('hex');
  const ref={kind:'file',path,projectId:board.projectId,availability:'available',source:{kind:'recast_upload',slot:'template',sha256}};
  tasks.projects={store:{get:()=>({recastMode:'fixed-template'}),references:()=>[ref]}};
  board.plan.target={width:96,height:64,fps:24};
  board.recipes=board.recipes.slice(0,1);
  const expected=[];
  tasks.recastVision=async({question,referenceImages})=>{
    const input=JSON.parse(question.split('\n').at(-1));
    assert.equal(input.split,'top');
    assert.equal(input.routing,undefined);
    assert.doesNotMatch(question,/template\.mp4|private-project|OTHER_SHOT/);
    assert.match(question,/"hasTemplate":true/);
    assert.match(question,/模板同镜 1\.250 秒/);
    assert.deepEqual(referenceImages.map(r=>r.role),['template']);
    assert.equal(referenceImages[0].bytes.readUInt16BE(),0xffd8);
    expected.push(input.initialFeedback);
    const overlay={elements:[{kind:'arrow',points:[[0.2,0.1],[0.4,0.25]],start:0.25}]};
    return {status:'read',content:JSON.stringify({prompt:'The person blinks softly.',exclude:[],route:'hybrid',overlay})};
  };
  const start=note=>planInitialMotions(tasks,{...board,feedback:new Map([['top',note],['left','OTHER_SHOT']])});
  const [result]=await start('让标注稍微靠右');
  assert.equal(result.route,'hybrid');
  assert.equal(result.overlay.visibleSeconds,1.25);
  await start('让标注稍微靠右');
  await start('保留上方标注');
  assert.deepEqual(expected,['让标注稍微靠右','保留上方标注']);
  writeFileSync(path,'changed');
  await assert.rejects(start('保留上方标注'),/recast_reference_template_changed/);
  assert.equal(expected.length,2);
});

test('a restarted host loads committed motion prompts and re-plans only interrupted or changed shots',async t=>{
  const {tasks,board,calls,fail}=fixture(t);
  const workspace=board.task.sourceWorkspace;
  const home=realpathSync(mkdtempSync(join(tmpdir(),'recast-home-')));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const constraints=new Map([['top',['eyeglasses']]]);
  async function withHost(run){
    const ops=new Operations({home,workspace});
    const host=new TaskManager({ops,home,workspace});
    host.projects={store:{home}};
    host.modelProviderRef=tasks.modelProviderRef;
    host.recastVision=tasks.recastVision;
    try{
      await run(()=>planInitialMotions(host,{...board,constraints}),
        ()=>motionProgress(host,board.projectId,board.manifestSha256));
    }finally{
      await host.close();
      ops.close();
    }
  }
  fail('left');
  await withHost(async start=>assert.rejects(start(),/recast_motion_unreadable/));
  assert.deepEqual(calls.splice(0),[['top','one'],['left','one'],['full','one']]);
  assert.ok(!readdirSync(workspace).includes('recast-planning'));
  fail(null);
  await withHost(async (start,progress)=>{
    assert.deepEqual(progress(),{completed:2,running:false});
    const result=await start();
    assert.deepEqual(result.map(m=>m.id),['top','left','full']);
    assert.deepEqual(result[0].exclude,['eyeglasses']);
    assert.deepEqual(calls.splice(0),[['left','one']]);
    assert.deepEqual(progress(),{completed:3,running:false});
  });
  constraints.set('top',['earrings']);
  await withHost(async start=>{
    assert.deepEqual((await start())[0].exclude,['earrings']);
    assert.deepEqual(calls.splice(0),[['top','one']]);
  });
  const directory=join(home,'recast-planning');
  const files=readdirSync(directory);
  assert.equal(files.length,1);
  writeFileSync(join(directory,files[0]),'{"incomplete":');
  await withHost(async (start,progress)=>{
    assert.equal(progress(),undefined);
    await start();
    assert.deepEqual(calls,[['top','one'],['left','one'],['full','one']]);
  });
});

test('local composition skips the provider, and changed frames and stopped hosts cannot be read',async t=>{
  const {tasks,board,calls}=fixture(t);
  assert.deepEqual(await planInitialMotions({},{recipes:[]}),[]);
  tasks.recastSignal=AbortSignal.abort();
  await assert.rejects(planInitialMotions(tasks,board),{name:'AbortError'});
  delete tasks.recastSignal;
  writeFileSync(join(board.task.sourceWorkspace,'top.png'),'changed');
  await assert.rejects(planInitialMotions(tasks,{...board,recipes:board.recipes.slice(0,1)}),/film_first_frame_changed:top/);
  assert.deepEqual(calls,[]);
});
