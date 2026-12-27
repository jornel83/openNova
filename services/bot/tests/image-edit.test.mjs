import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {createImageEditService} from '../projects/image-edit.mjs';
import {listProjectDeliveries} from '../projects/deliveries.mjs';
import {createControls} from '../controls.mjs';
import {legacyImagePython} from '../images/runtime.mjs';
import {runImageGenerator} from '../images/runner.mjs';
import {archiveBundle,captureBundle} from '../skills/bundle.mjs';
import {ROOT} from '../../runtime/sources.mjs';

const python=legacyImagePython();
const local={skip:existsSync(python)?false:'需要安装本地图片运行环境'};
const panel=(axis,first='before')=>({intent:'split',axis,first,regions:[
  {left:0,top:0,right:10000,bottom:10000,[axis==='x'?'right':'bottom']:4000},
  {left:0,top:0,right:10000,bottom:10000,[axis==='x'?'left':'top']:4000},
]});
const source=()=>execFileSync(python,['-I','-B','-c',`
from PIL import Image
import sys
im = Image.new("RGB", (150,100))
im.putdata([(x,y,77) for y in range(im.height) for x in range(im.width)])
im.save(sys.stdout.buffer,"PNG")`]);

async function fixture(t,plans,{runner=runImageGenerator}={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-image-edit-')));
  const workspace=join(home,'default'),directory=join(home,'保存位置');
  mkdirSync(directory);
  const ops=new Operations({home,workspace});
  const store=new ProjectStore({ops,home,workspace});
  const sessions={activate:async()=>({sessionId:'new'}),capture:()=>({sessionId:'old'})};
  const context={capture:()=>({kind:'none'}),restore:()=>{}};
  const projects=new ProjectService({store,sessions,ops,context});
  const requests=new Requests(ops,async()=>assert.fail('no chat generation'));
  const reads=[],exports=[],opens=[];
  const snapshot=archiveBundle(home,captureBundle(join(ROOT,'skills/image-production'),{root:ROOT,source:'bundled'}));
  const deps={ops,projects,home,getRuntime:version=>{
    if(version)assert.equal(version,snapshot.version);
    return snapshot;
  },providerRef:()=>({id:'test'}),readNative:async input=>{
    reads.push(input);
    return {status:'read',content:JSON.stringify(plans[reads.length-1])};
  },runner:(envelope,options)=>{
    assert.equal(envelope.tool,'media_export');
    exports.push(envelope.arguments.action);
    return runner(envelope,options);
  }};
  const editor=createImageEditService(deps);
  const documents={open:async (arg,options)=>{opens.push({arg,options});return {status:'dispatched'};}};
  const handle=createControls({ops,requests,projects,context,documents,imageEdit:editor});
  t.after(async()=>{
    await editor.close();await requests.close();ops.close();
    rmSync(home,{recursive:true,force:true});
  });
  const projectId=(await handle('/project-action',{action:'create',actionId:'create-a',
    name:'图片编辑',sceneId:'film',directory})).result.id;
  const files=[],png=source();
  for(let i=0;i<plans.length;i++){
    const upload=await handle('/project-asset-upload',{projectId,actionId:'asset-'+i,slot:'image-edit',
      filename:'角色'+i+'.png',stream:Readable.from([png])});
    files.push({name:upload.originalName,path:upload.relativePath,sha256:upload.sha256});
  }
  await handle('/project-action',{action:'select',projectId,revision:projects.state().revision,actionId:'choose-a'});
  const expectedProject=projects.state();
  const action=body=>handle('/image-edit-action',{expectedProject,...body});
  const start={action:'start',actionId:'start-a',files,brief:'将每张图里的前后状态分开',allowVision:true};
  const state=async()=>{
    await editor.idle();
    return (await handle('/image-edit-state',{projectId})).workflow;
  };
  return {action,state,editor,start,reads,exports,opens,ops,projects,projectId,directory,deps,handle};
}

test('two layouts use original pixels, isolate project receipts, and only relabel the corrected group',local,async t=>{
  const f=await fixture(t,[panel('y'),panel('x','after')]);
  const {action,start,state,directory,ops,projectId}=f;
  writeFileSync(join(directory,'角色0_前状态.png'),'existing');
  assert.equal(await state(),null);
  await assert.rejects(action({...start,allowVision:false}),/image_edit_vision_consent/);
  const initial=await action(start);
  assert.equal(initial.workflow.status,'running');
  await action(start);
  const w=await state();
  assert.equal(w.status,'ready');
  assert.deepEqual(w.groups.map(g=>[g.status,g.reason||'']),[['ready',''],['ready','']]);
  assert.deepEqual(w.groups.map(g=>g.pieces.map(p=>[p.name,p.width,p.height])),[
    [['角色0_前状态_2.png',150,40],['角色0_后状态.png',150,60]],
    [['角色1_前状态.png',90,100],['角色1_后状态.png',60,100]],
  ]);
  assert.deepEqual(f.exports,['image_preview','crop_region','crop_region','image_preview','crop_region','crop_region']);
  assert.equal(f.reads.length,2);
  assert.ok(f.reads.every(r=>r.requireVision&&r.bytes[0]===0xff&&!r.question.includes(directory)));
  assert.ok(!readdirSync(join(directory,'inputs')).some(path=>path.endsWith('.jpg')));
  assert.equal(ops.list('tool').length,4);
  assert.ok(ops.list('tool').every(r=>r.imageEdit&&r.generation.remoteCalls===0));
  assert.equal(ops.snapshotOperations({focus:'work',projectId:'another'},[]).length,0);
  const correct={action:'adjust',actionId:'adjust-b',revision:w.revision,brief:'第 2 组前后反了'};
  await action(correct);
  const next=await state();
  await action(correct);
  assert.equal(f.exports.length,6);
  assert.deepEqual(next.groups[0],w.groups[0]);
  assert.equal(next.groups[1].pieces[0].sha256,w.groups[1].pieces[1].sha256);
  assert.equal(next.groups[1].pieces[0].name,'角色1_前状态.png');
  const {items}=listProjectDeliveries(f.deps,{projectId});
  assert.equal(items.length,4);
  assert.ok(items.every(item=>item.status==='ready'));
  assert.deepEqual(items.map(item=>item.version).sort(),next.groups.flatMap(group=>group.pieces.map(p=>p.sha256)).sort());
  assert.equal(readFileSync(join(directory,'角色0_前状态.png'),'utf8'),'existing');
  execFileSync(python,['-I','-B','-c',`
from PIL import Image
import sys
for path, offset in zip(sys.argv[1:],[(0,0),(0,40),(0,0),(60,0)]):
    im = Image.open(path)
    assert all(im.getpixel((x,y)) == (x+offset[0],y+offset[1],77,255) for x in range(im.width) for y in range(im.height))
`,...next.groups.flatMap(g=>g.pieces.map(p=>join(directory,p.path)))]);
  await assert.rejects(action({...correct,actionId:'stale'}),/image_edit_changed/);
  await assert.rejects(action({...correct,brief:'第1组前后反了'}),/image_edit_changed/);
  await assert.rejects(action({...correct,actionId:'no-index',revision:next.revision,brief:'把上面多留一点'}),/image_edit_choose_group/);
  await action({actionId:'folder',action:'open'});
  assert.equal(f.opens[0].options.reveal,true);
  assert.equal(f.opens[0].arg.path,join(directory,next.groups[0].pieces[0].path));
  assert.deepEqual(createImageEditService(f.deps).state({projectId}).workflow,next);
});

test('one uncertain group does not block the others, confirms in place, or allows explicit equal halves',local,async t=>{
  const single={...panel('x','unknown'),intent:'single',regions:[panel('x').regions[1]]};
  const f=await fixture(t,[panel('y','unknown'),{intent:'confirm'},single,{intent:'skip'},{intent:'edit'}]);
  await f.action(f.start);
  const w=await f.state();
  assert.deepEqual(w.groups.map(g=>g.status),['confirm','confirm','ready','skipped','edit']);
  assert.deepEqual(w.groups.map(g=>g.pieces.map(p=>p.label)),[['上图','下图'],[],['右图'],[],[]]);
  await f.action({action:'confirm',index:0,axis:'y',first:'after',revision:w.revision,actionId:'confirm-order'});
  const sorted=await f.state();
  assert.equal(sorted.groups[0].pieces[0].sha256,w.groups[0].pieces[1].sha256);
  assert.equal(f.exports.filter(s=>s==='crop_region').length,3);
  await f.action({action:'confirm',index:1,axis:'x',first:'before',revision:sorted.revision,actionId:'confirm-halves'});
  const final=await f.state();
  assert.deepEqual(final.groups[1].pieces.map(p=>p.width),[75,75]);
  assert.equal(f.reads.length,5);
});

test('retry only runs an unfinished export and does not repeat vision or overwrite a sibling',local,async t=>{
  let crops=0;
  const f=await fixture(t,[panel('x')],{runner:(e,options)=>{
    if(e.arguments.action==='crop_region'&&++crops===2)return {status:'failed',error:{code:'conflict'}};
    return runImageGenerator(e,options);
  }});
  await f.action(f.start);
  const w=await f.state();
  assert.equal(w.groups[0].status,'failed');
  assert.equal(w.groups[0].pieces.length,1);
  await f.action({action:'retry',actionId:'only-failed',index:0,revision:w.revision});
  const result=await f.state();
  assert.equal(result.groups[0].status,'ready');
  assert.deepEqual(result.groups[0].pieces[0],w.groups[0].pieces[0]);
  assert.equal(crops,3);
  assert.equal(f.reads.length,1);
});

test('restart after an executor publishes a PNG reuses its receipt and never resends interrupted vision',local,async t=>{
  const {promise:staged,resolve:pause}=Promise.withResolvers();
  let once=true;
  const f=await fixture(t,[panel('y'),panel('x')],{runner:async(e,options)=>{
    const receipt=await runImageGenerator(e,options);
    if(e.arguments.action==='crop_region'&&once){
      once=false;pause();
      await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
    }
    return receipt;
  }});
  await f.action(f.start);
  await Promise.race([staged,f.editor.idle().then(()=>assert.fail('did not execute crop'))]);
  await f.editor.close();
  const restored=createImageEditService(f.deps);
  restored.recover();
  await restored.idle();
  const w=restored.state({projectId:f.projectId}).workflow;
  assert.deepEqual(w.groups.map(g=>g.status),['ready','failed']);
  assert.deepEqual(readdirSync(f.directory).filter(p=>p.endsWith('.png')).sort(),['角色0_前状态.png','角色0_后状态.png'].sort());
  assert.equal(f.reads.length,1);
  assert.equal(f.ops.list('tool').length,2);
  await restored.close();
});

function savedWorkflow(f){
  return JSON.parse(f.ops.db.prepare('SELECT body FROM opennova_image_edit WHERE project_id=?').get(f.projectId).body);
}

function simulateRemount(f,legacy,wrongBirthtime=false){
  const saved=savedWorkflow(f);
  const {dev,ino,birthtimeMs}=statSync(f.directory);
  assert.deepEqual(saved.parent,[dev,ino]);
  saved.parent=[dev+1,ino];
  if(legacy)delete saved.parentBirthtimeMs;
  else if(wrongBirthtime)saved.parentBirthtimeMs=birthtimeMs-1000;
  f.ops.db.prepare('UPDATE opennova_image_edit SET body=? WHERE project_id=?').run(JSON.stringify(saved),f.projectId);
  return saved;
}

for(const legacy of [true,false]){
  const binding=legacy?'legacy':'current';
  test(`a device change preserves ${binding} split history and rebinds on the next adjustment`,local,async t=>{
    const plans=[panel('x')];
    const f=await fixture(t,plans);
    await f.action(f.start);
    const before=await f.state();
    assert.equal(before.groups[0].status,'ready');
    const stale=simulateRemount(f,legacy);
    assert.deepEqual(await f.state(),before);
    await f.action({action:'open',actionId:'reveal-after-remount'});
    assert.equal(f.opens.length,1);
    assert.deepEqual(savedWorkflow(f),stale);
    plans.push(panel('y'));
    const adjust={action:'adjust',actionId:'after-remount',index:0,revision:before.revision,brief:'改成上下拆分',allowVision:true};
    await f.action(adjust);
    const next=await f.state();
    assert.equal(next.groups[0].status,'ready');
    assert.deepEqual(next.groups[0].pieces.map(p=>p.height),[40,60]);
    assert.deepEqual(next.history.slice(0,-1),before.history);
    assert.ok(before.groups[0].pieces.every(p=>existsSync(join(f.directory,p.path))));
    const saved=savedWorkflow(f),dir=statSync(f.directory);
    assert.deepEqual(saved.parent,[dir.dev,dir.ino]);
    assert.equal(saved.parentBirthtimeMs,dir.birthtimeMs);
    await f.action(adjust);
    assert.deepEqual(await f.state(),next);
    assert.equal(f.reads.length,2);
    assert.equal(f.ops.list('tool').length,4);
  });

  const changes=['directory','source','receipt'];
  if(!legacy)changes.push('birthtime');
  for(const change of changes){
    test(`a device change cannot rebind a ${binding} split with a changed ${change}`,local,async t=>{
      const f=await fixture(t,[{intent:'confirm'}]);
      await f.action(f.start);
      const before=await f.state();
      assert.equal(before.groups[0].status,'confirm');
      const saved=simulateRemount(f,legacy,change==='birthtime');
      if(change==='directory'){
        // Preserve the uploaded file itself, but put it under a new same-name directory.
        renameSync(f.directory,f.directory+'.old');
        mkdirSync(f.directory);
        renameSync(join(f.directory+'.old','inputs'),join(f.directory,'inputs'));
        assert.notEqual(statSync(f.directory).ino,saved.parent[1]);
      }else if(change==='source'){
        const input=join(f.directory,f.start.files[0].path);
        renameSync(input,input+'.old');
        writeFileSync(input,'replacement');
      }else if(change==='receipt'){
        const update=f.ops.db.prepare("UPDATE opennova_project_command SET body=json_set(body,'$.source.sha256',?) WHERE id=?");
        assert.equal(update.run('0'.repeat(64),'asset-0').changes,1);
      }
      await assert.rejects(f.action({action:'confirm',actionId:'unsafe-remount',index:0,axis:'x',first:'before',
        revision:before.revision}),/project_directory_unavailable|image_edit_source_changed/);
      assert.deepEqual(savedWorkflow(f),saved);
      assert.equal(f.reads.length,1);
      assert.deepEqual(f.exports,['image_preview']);
    });
  }
}

test('changed sources, stale selections and changed output files are rejected',local,async t=>{
  const f=await fixture(t,[panel('x')]);
  const {action,start,directory}=f;
  await assert.rejects(action({...start,expectedProject:{projectId:f.projectId,revision:-1}}),/project_state_changed/);
  await assert.rejects(action({...start,files:[{...start.files[0],path:'../other.png'}]}),/image_edit_source_changed/);
  await assert.rejects(action({...start,files:[{...start.files[0],sha256:'0'.repeat(64)}]}),/image_edit_source_changed/);
  assert.equal(f.reads.length,0);
  await action(start);
  const w=await f.state();
  const output=join(directory,w.groups[0].pieces[0].path);
  const piece=w.groups[0].pieces[0];
  const preview=()=>f.handle('/project-media-preview',{projectId:f.projectId,path:piece.path,expectedSha256:piece.sha256});
  assert.equal((await preview()).contentType,'image/png');
  writeFileSync(output,'replaced');
  await assert.rejects(preview(),/image_edit_source_changed/);
  await assert.rejects(action({action:'open',actionId:'changed'}),/image_edit_source_changed/);
  await action({action:'swap',actionId:'swap-unsafe',index:0,revision:w.revision});
  assert.equal((await f.state()).groups[0].status,'failed');
  assert.equal(readFileSync(output,'utf8'),'replaced');
  assert.equal(f.opens.length,0);
});

test('recropping uses the original, retains old exports, and refuses a subsequent same-name source replacement',local,async t=>{
  const plans=[panel('x')];
  const f=await fixture(t,plans);
  await f.action(f.start);
  const w=await f.state();
  const wider=panel('x');
  wider.regions[0].right=6000;
  wider.regions[1].left=6000;
  plans.push(wider);
  await f.action({action:'adjust',actionId:'wider',index:0,revision:w.revision,brief:'左边再多保留一些',allowVision:true});
  const next=await f.state();
  assert.deepEqual(next.groups[0].pieces.map(piece=>piece.width),[90,60]);
  assert.equal(f.reads.length,2);
  assert.deepEqual(f.reads[1].bytes,f.reads[0].bytes);
  assert.ok(w.groups[0].pieces.every(piece=>existsSync(join(f.directory,piece.path))));
  assert.equal(readdirSync(f.directory).filter(p=>p.endsWith('.png')).length,4);
  writeFileSync(join(f.directory,f.start.files[0].path),'changed');
  await f.action({action:'adjust',actionId:'again',index:0,revision:next.revision,brief:'把两边裁得一样大',allowVision:true});
  const failed=await f.state();
  assert.equal(failed.groups[0].status,'failed');
  assert.equal(f.reads.length,2);
  assert.deepEqual(failed.groups[0].pieces,next.groups[0].pieces);
  assert.equal(f.ops.list('tool').length,4);
});
