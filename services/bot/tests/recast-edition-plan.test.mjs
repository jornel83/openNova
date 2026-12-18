import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {buildEdition,validateEditionEdits} from '../tasks/recast-edition-plan.mjs';
import {normalizeFilmPlan} from '../tasks/film-production.mjs';
import {prepareFilmEdit} from '../tasks/film-edit-plan.mjs';
import {stageFilmEditFiles} from '../tasks/film-edit-files.mjs';

const template={path:'inputs/template.mp4',sha256:'a'.repeat(64)};
const overlay={path:'analysis/old/overlay.png',sha256:'b'.repeat(64)};
const image={path:'analysis/recast-images/new/image.png',sha256:'c'.repeat(64)};
const root='/studio/project';
const edit=(from,mode='keep',changes={})=>({id:from,from,mode,frames:24,...changes});
function delivered(manifest){
  const shots=manifest.shots.map(shot=>shot.kind==='local'?{...shot,status:'planned'}:{
    ...shot,status:'succeeded',fileStatus:'available',metadata:{duration:4},
    artifact:{path:root+'/'+shot.outputDir+'-r2/video.mp4',sha256:'e'.repeat(64)},
    outputDir:shot.outputDir+'-r2',
  });
  return {version:manifest.version,taskStatus:'completed',outputStatus:'available',shots};
}

function fixture(){
  const version='old';
  const firstFrame={path:'analysis/old/frames/S05.png',sha256:'f'.repeat(64)};
  const shots=[{id:'S01',kind:'local',label:'原片'},
    {id:'S05',kind:'generate',label:'人物',firstFrame,model:'minimax-h3-veda',prompt:'眨眼',duration:4,
      outputDir:'exports/old/shots/S05'},
    {id:'S17',kind:'local'},{id:'S18',kind:'local'}];
  const manifest={kind:'recast_storyboard_v1',version,target:{width:720,height:1280,fps:24,duration:4},
    shots,previews:shots.map(({id})=>({id,path:'analysis/old/previews/'+id+'.png'})),
    timelinePath:'analysis/old/timeline.json',exportPath:'exports/old/final.mp4'};
  const timeline={kind:'film_edit_v1',version,audio:template,firstFrames:{S05:firstFrame},segments:[
    {shot:'S01',inFrame:0,outFrame:24,source:{...template,startFrame:0},caption:'旧字幕'},
    {shot:'S05',inFrame:24,outFrame:48,source:{shotId:'S05'},overlay,transitionFrames:6,caption:'原字幕'},
    {shot:'S17',inFrame:48,outFrame:72,source:{shotId:'S05',startFrame:4},bottom:{...template,startFrame:48},
      topHeight:640,topCrop:'top',bottomCrop:'bottom'},
    {shot:'S18',inFrame:72,outFrame:96,source:{...template,startFrame:32},right:{shotId:'S05'},leftWidth:360},
  ]};
  const frames=new Map([['S01',{...image,label:'新造型',motionPrompt:'自然转头'}]]);
  const edits={shots:shots.map(shot=>edit(shot.id)),audio:'keep'};
  return {manifest,timeline,production:delivered(manifest),version:'revision-1',assets:{template},frames,root,edits};
}

test('a revised cut freezes the selected take, including references in other panels',()=>{
  const data=fixture();
  data.edits.shots[0]=edit('S01','frame',{portrait:'before',frameIndex:2,feedback:'换装',caption:''});
  data.edits.shots[1]=edit('S05','motion',{feedback:'微笑',frames:100});
  const snapshot=structuredClone(data);
  const {manifest,timeline,origins}=buildEdition(data);
  assert.deepEqual(data,snapshot);
  assert.equal(manifest.timelinePath,'analysis/revision-1/timeline.json');
  assert.equal(manifest.exportPath,'exports/revision-1/final.mp4');
  assert.deepEqual(manifest.shots.map(s=>s.kind),['generate','generate','local','local']);
  assert.equal(manifest.shots[0].label,'新造型');
  assert.deepEqual(manifest.shots.slice(0,2).map(s=>[s.duration,s.prompt,s.outputDir]),[
    [4,'自然转头','exports/revision-1/shots/S01'],[5,'微笑','exports/revision-1/shots/S05'],
  ]);
  assert.deepEqual(timeline.firstFrames,{S01:image,S05:data.timeline.firstFrames.S05});
  assert.deepEqual(timeline.segments.map(s=>[s.inFrame,s.outFrame]),[[0,24],[24,124],[124,148],[148,172]]);
  assert.equal(manifest.target.duration,172/24);
  assert.equal(timeline.segments[0].caption,undefined);
  assert.deepEqual(timeline.segments[0].source,{shotId:'S01'});
  assert.deepEqual(timeline.segments[1],{...data.timeline.segments[1],outFrame:124});
  const old={path:'exports/old/shots/S05-r2/video.mp4',sha256:'e'.repeat(64)};
  assert.deepEqual(timeline.segments[2],{...data.timeline.segments[2],source:{...old,startFrame:4},inFrame:124,outFrame:148});
  assert.deepEqual(timeline.segments[3].right,old);
  assert.deepEqual(timeline.segments[3].source,data.timeline.segments[3].source);
  assert.deepEqual(origins.S01,{originId:'S01',startFrame:0,frames:24,firstFrame:image,prompt:'自然转头'});
  assert.equal(origins.S17.firstFrame.sha256,data.timeline.firstFrames.S05.sha256);
  assert.deepEqual(timeline.audio,template);
  const {version,shots,target,timelinePath,exportPath}=manifest;
  assert.doesNotThrow(()=>normalizeFilmPlan({version,target,timelinePath,exportPath,
    shots:shots.map(({duration,prompt,...shot})=>shot),scope:{generateShots:['S01','S05'],allowEdit:true}}));
});

test('deleting a master never removes the already rendered take used by a comparison',()=>{
  const data=fixture();
  data.edits.shots=[edit('S17'),edit('S18')];
  const {manifest,timeline}=buildEdition(data);
  assert.deepEqual(manifest.shots.map(s=>s.kind),['local','local']);
  assert.deepEqual(timeline.firstFrames,{});
  assert.equal(timeline.segments[0].source.path,timeline.segments[1].right.path);
  assert.equal(timeline.segments[0].source.startFrame,4);
  assert.equal(timeline.segments[0].bottom.startFrame,48);
});

test('a copied shot can return to its template or reuse its clean frame in later editions',()=>{
  const data=fixture();
  data.edits.shots=[edit('S05','keep',{id:'R1',frames:8,removeOverlay:true,caption:'新字幕'}),
    edit('S05','keep',{frames:4}),edit('S18')];
  data.edits.audio='mute';
  const first=buildEdition(data);
  assert.equal(first.timeline.audio,'mute');
  assert.deepEqual(first.timeline.firstFrames,{});
  const [copy,kept]=first.timeline.segments;
  assert.equal(copy.transitionFrames,undefined);
  assert.equal(copy.overlay,undefined);
  assert.equal(copy.caption,'新字幕');
  assert.deepEqual(kept.overlay,overlay);
  assert.equal(kept.transitionFrames,4);
  assert.deepEqual(copy.source,kept.source);
  assert.equal(first.manifest.previews[0].path,data.timeline.firstFrames.S05.path);
  assert.equal(first.origins.R1.originId,'S05');
  const audio={path:'inputs/new.wav',sha256:'d'.repeat(64)};
  const second=buildEdition({...first,production:delivered(first.manifest),version:'revision-2',root,
    assets:{template,audio,origins:first.origins},frames:new Map([['S18',image],['S05',image]]),
    edits:{audio:'replace',shots:[edit('S18','template'),edit('R1','motion'),edit('S05','template',{caption:'新标题'})]}});
  assert.deepEqual(second.timeline.audio,audio);
  assert.deepEqual(second.timeline.segments[0],{shot:'S18',inFrame:0,outFrame:24,source:{...template,startFrame:32}});
  assert.deepEqual(second.timeline.segments[2],{shot:'S05',inFrame:48,outFrame:72,source:{...template,startFrame:24},
    caption:'新标题',transitionFrames:4});
  assert.deepEqual(second.timeline.firstFrames,{R1:data.timeline.firstFrames.S05});
  assert.equal(second.manifest.shots[1].prompt,'眨眼');
  assert.equal(second.origins.R1.startFrame,24);
  assert.equal(second.origins.R1.frames,24);
  assert.equal(second.origins.R1.originId,'S05');
});

test('template mode clears text, panels and the old overlay unless a new caption was requested',()=>{
  const data=fixture();
  data.edits.shots=[edit('S05','template')];
  data.edits.audio='source';
  data.frames.set('S05',image);
  const {manifest,timeline}=buildEdition(data);
  assert.equal(timeline.audio,'source');
  assert.deepEqual(timeline.segments,[{shot:'S05',inFrame:0,outFrame:24,source:{...template,startFrame:24}}]);
  assert.deepEqual(manifest.previews,[{id:'S05',...image}]);
});

test('a new take inherits only its own constraints, including after copying and a local-only export',()=>{
  const data=fixture();
  data.assets.exclusions={S05:['eyeglasses']};
  data.edits.shots=[edit('S05'),edit('S17'),edit('S05','motion',{id:'R1'}),edit('S05','frame',{id:'R2',portrait:'after'})];
  data.frames.set('R2',{...image,motionPrompt:'微笑'});
  const first=buildEdition(data);
  for(const id of ['S05','S17','R1'])assert.deepEqual(first.origins[id].exclude,['eyeglasses']);
  assert.equal(first.origins.R2.exclude,undefined);
  const second=buildEdition({...first,production:delivered(first.manifest),root,version:'revision-2',
    assets:{template,origins:first.origins,exclusions:{R1:[]}},
    edits:{audio:'keep',shots:[edit('S05','motion',{id:'R3'}),edit('R1','motion'),edit('R2')]}});
  assert.deepEqual(second.origins.R3.exclude,['eyeglasses']);
  assert.deepEqual(second.origins.R1.exclude,[]);
  assert.equal(second.origins.R2.exclude,undefined);
});

test('legacy locals and unmodified rendered takes stage as frozen editor inputs, including soundtrack and panels',async t=>{
  const data=fixture();
  const folder=realpathSync(mkdtempSync(join(tmpdir(),'recast-edition-plan-')));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  data.root=folder;
  // Only exercise input binding and staging. No codecs, providers or real
  // project files are involved in the test.
  function file(path,payload){
    const full=join(folder,path);
    mkdirSync(dirname(full),{recursive:true});
    writeFileSync(full,payload);
    return {path,sha256:createHash('sha256').update(payload).digest('hex')};
  }
  const original=file(template.path,'template');
  const layer=file(overlay.path,'overlay');
  const clip=file(data.production.shots[1].outputDir+'/video.mp4','old take');
  data.production.shots[1].artifact={...clip,path:join(folder,clip.path)};
  data.assets.localInputs=[original,layer];
  data.assets.template=original;
  data.timeline.audio=original;
  data.timeline.segments[1].overlay=layer;
  delete data.manifest.shots[1].kind;
  for(const segment of data.timeline.segments){
    for(const source of [segment.source,segment.bottom])if(source?.path===template.path)delete source.sha256;
  }
  const {manifest,timeline}=buildEdition(data);
  assert.equal(manifest.shots.every(s=>s.kind==='local'),true);
  assert.deepEqual(timeline.segments[0].source,{...original,startFrame:0});
  assert.deepEqual(timeline.segments[2].bottom,{...original,startFrame:48});
  assert.deepEqual(timeline.segments[2].source,{...clip,startFrame:4});
  file(manifest.timelinePath,JSON.stringify(timeline));
  const task={sourceWorkspace:folder,filmProduction:manifest};
  const plan=await prepareFilmEdit(task,manifest);
  assert.equal(plan.inputs.length,3);
  assert.equal(plan.config.output,manifest.exportPath);
  const temp=join(folder,'editor');
  mkdirSync(temp);
  const config=await stageFilmEditFiles(folder,temp,plan);
  const [opening,take,repeated,comparison]=config.clips;
  assert.equal(readFileSync(config.soundtrack,'utf8'),'template');
  assert.equal(readFileSync(take.path,'utf8'),'old take');
  assert.equal(readFileSync(take.overlay.path,'utf8'),'overlay');
  assert.equal(opening.path,config.soundtrack);
  assert.equal(repeated.path,take.path);
  assert.equal(repeated.start,4/24);
  assert.equal(repeated.bottom.path,opening.path);
  assert.equal(comparison.right.path,take.path);
  writeFileSync(join(folder,original.path),'swapped input');
  await assert.rejects(prepareFilmEdit(task,manifest),/film_edit_input_changed:S01/);
});

test('reject malformed client edits before accepting frames or selecting files',()=>{
  const shot=edit('S01','frame',{portrait:'after'});
  const validate=shots=>validateEditionEdits({shots,audio:'keep'});
  for(const patch of [{id:'../bad'},{id:'__proto__'},{from:''},{mode:'unknown'},{frames:1.5},{frames:0},
    {feedback:'a'.repeat(1001)},{feedback:'\0'},{feedback:1},{frameIndex:-1},{frameIndex:2.5},{portrait:'unknown'},
    {caption:'bad{caption}'},{caption:'\n'},{caption:'x'.repeat(101)},{removeOverlay:1},{path:'inputs/evil.png'},
    {model:'other'},{prompt:'override'},{outputDir:'exports/old'}]){
    assert.throws(()=>validate([{...shot,...patch}]),/invalid_recast_edition/);
  }
  for(const shots of [[],[shot,{...shot,id:'s01'}],[edit('S01','motion',{frameIndex:1})],
    [edit('S01','motion',{portrait:'after'})],[edit('S01','keep',{feedback:'test'})],
    Array.from({length:51},(_,i)=>({...shot,id:'R'+i}))]){
    assert.throws(()=>validate(shots),/invalid_recast_edition/);
  }
  for(const extra of [{audio:'arbitrary'},{audioPath:'arbitrary'}]){
    assert.throws(()=>validateEditionEdits({shots:[shot],audio:'keep',...extra}),/invalid_recast_edition/);
  }
});

test('reject stale, unavailable, out-of-bounds and unbound materials',()=>{
  for(const [change,error] of [
    [d=>{d.timeline.version='other';},/recast_storyboard_changed/],
    [d=>{d.version='old';},/recast_storyboard_changed/],
    [d=>{d.edits.shots=[edit('S05','keep',{id:'S17'})];},/invalid_recast_edition/],
    [d=>{d.edits.shots=[edit('missing')];},/invalid_recast_edition/],
    [d=>{d.edits.shots=[edit('S01','motion')];},/recast_revision_unavailable/],
    [d=>{d.edits.shots=[edit('S05','motion',{frames:361})];},/recast_media_short:S05/],
    [d=>{d.edits.shots=[edit('S17','keep',{frames:93})];},/recast_media_short:S17/],
    [d=>{d.edits.audio='replace';},/film_edit_input_missing:audio/],
    [d=>{d.production.shots[1].following=true;},/film_edit_input_missing:S05/],
    [d=>{d.production.shots[1].fileStatus='changed';},/film_edit_input_missing:S05/],
    [d=>{d.production.shots[1].artifact.path='/studio/other/clip.mp4';},/recast_storyboard_changed/],
    [d=>{d.production.shots[1].artifact.sha256='';},/recast_storyboard_changed/],
    [d=>{d.timeline.segments[2].source.sha256='1'.repeat(64);},/recast_storyboard_changed/],
    [d=>{d.timeline.segments[0].source.path='../outside.mp4';},/recast_storyboard_changed/],
    [d=>{d.edits.shots=[edit('S01','frame',{portrait:'before'})];d.frames.clear();},/film_edit_input_missing:S01/],
  ]){
    const data=fixture();
    change(data);
    assert.throws(()=>buildEdition(data),error);
  }
});
