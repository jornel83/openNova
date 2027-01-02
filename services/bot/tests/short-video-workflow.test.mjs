/** H2.6 host integration. Real temporary projects and SQLite, deterministic offline adapters. */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import {execFileSync} from 'node:child_process';
import {createBridge} from '../http.mjs';
import {createControls} from '../controls.mjs';
import {Operations} from '../operations.mjs';
import {ProjectService} from '../projects/service.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {digest} from '../projects/music-spark.mjs';
import {createShortVideoService} from '../projects/short-video.mjs';
import {shortVideoWebAccess} from '../projects/short-video-plan-sources.mjs';
import {loadUserLinkRead,saveUserLinkRead} from '../../agent/web-config.mjs';
import {pendingWindowReviews,reviewedWindows} from '../projects/short-video-overlays.mjs';
import {materialLibrary} from '../projects/short-video-files.mjs';
import {loadResearchConfig,publicResearchConfig} from '../research/config.mjs';
import {createContentFetcher} from '../../agent/web-fetch-content.mjs';
import {loadSettings} from '../../agent/settings.mjs';

const picture=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZJgAAAAASUVORK5CYII=','base64');
const clip=Buffer.from('000000146674797069736f6d0000020069736f6d','hex');
const shots=()=>[1,2,3].map(i=>({title:'镜头 '+i,prompt:'第 '+i+' 个画面',dialogue:'对白 '+i,seconds:4}));
const brief={topic:'图1是阿简，图3是厨房。阿简和小蓝讨论煎蛋粘锅。',ratio:'9:16',quality:720,seconds:null};

async function fixture(t,{plain=false,realCut=false,modelContext,audit,planner,arkCredential,documents,browserAccess,
  inspectText=async()=>({status:'clear',regions:[]}),compareFrames,reviewMedia,visualContext}={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-short-video-'))),workspace=join(home,'default');
  const ops=new Operations({home,workspace}),store=new ProjectStore({ops,home,workspace});
  const projects=new ProjectService({store,ops,sessions:{activate:async()=>({sessionId:'test'}),capture:()=>({sessionId:'old'})},
    context:{capture:()=>({kind:'none'}),restore(){}}});
  const create=async(sceneId='social')=>{
    const id=(await projects.action({action:'create',actionId:randomUUID(),name:'短片 '+randomUUID().slice(0,8),sceneId})).result.id;
    if(projects.state().projectId!==id||projects.state().focus!=='work')
      await projects.action({action:'select',actionId:randomUUID(),projectId:id,revision:projects.state().revision,focus:'work'});
    return id;
  };
  const projectId=await create(),root=projects.project().workspace;
  const plans=[],renders=[],cuts=[],hooks={};
  async function plan(input){
    plans.push(input);
    if(input.stage==='research')return {title:'煎蛋',summary:'调研摘要',seconds:12,hasCharacters:!plain,
      sources:[1,2].map(i=>({title:'资料 '+i,url:'https://example.org/'+i,excerpt:'要点 '+i}))};
    if(input.stage==='directions')return {recommended:1,options:[1,2,3].map(i=>({
      title:'创意 '+i,format:'科普短剧',synopsis:'故事梗概 '+i,hook:'开场 '+i,reason:'推荐理由 '+i,
    }))};
    if(input.stage==='storyboard')return {
      roles:plain?[]:[{name:'阿简',description:'棕色围裙',ref:1},{name:'小蓝',description:'深蓝长发、精灵耳',ref:null}],
      scene:{description:'厨房',ref:3},shots:hooks.shots??shots(),
    };
    if(input.stage==='edit')return hooks.edit(input.prior);
    throw Error('unexpected_plan');
  }
  async function generate(input){
    renders.push(input);
    if(hooks.generate)await hooks.generate(input);
    const bytes=input.kind==='image'?picture:hooks.clip??Buffer.concat([clip,Buffer.from(input.requestId)]);
    if(!input.receipt){
      const proof={id:input.requestId,requestId:input.requestId,phase:'done',
        ...(input.kind==='video'?{video:{taskId:'task-'+input.requestId},artifact:{sha256:digest(bytes)}}:{})};
      input.onReceipt(hooks.prove?hooks.prove(proof):proof);
    }
    writeFileSync(input.output,bytes,{flag:'wx'});
    return {path:input.output};
  }
  async function compose(input){
    cuts.push(input);
    if(hooks.cutError)throw Error(hooks.cutError);
    const path=input.output,subtitlePath=path.slice(0,-4)+'.srt';
    // Distinct mocked cuts have distinct bytes. Explicit duplicates are exercised below.
    writeFileSync(path,hooks.cutBytes??(cuts.length===1?clip:Buffer.concat([clip,Buffer.from(String(cuts.length))])),{flag:'wx'});
    writeFileSync(subtitlePath,hooks.srtBytes??'1\n00:00:00,000 --> 00:00:04,000\n对白 1\n',{flag:'wx'});
    const coverPath=path.slice(0,-4)+'.jpg';
    writeFileSync(coverPath,hooks.coverBytes??Buffer.from('ffd8ffd9','hex'),{flag:'wx'});
    return {path,subtitlePath,coverPath,seconds:input.shots.reduce((n,s)=>n+s.seconds,0),width:720,height:1280};
  }
  const scores=[],tracks=[],scoreFile=join(root,'music.wav');
  const music={
    state:()=>({versions:tracks,revision:tracks.length}),
    async action(request){
      scores.push(request);
      if(request.action==='resume'){
        const track=tracks.find(t=>t.id===request.id);
        assert.equal(track.status,'paused');
        track.status='succeeded';return;
      }
      const id='music_'+randomUUID().replaceAll('-','');
      writeFileSync(scoreFile,Buffer.alloc(16));
      tracks.push({id,status:hooks.music??'succeeded',error:hooks.musicError,seconds:request.seconds,sha256:digest(readFileSync(scoreFile))});
      ops.put({kind:'music_action',id:'music-action-'+digest(request.actionId),projectId,jobId:id});
    },
    media:({projectId:id,id:jobId,sha256})=>{
      assert.equal(id,projectId);
      assert.equal(sha256,tracks.find(track=>track.id===jobId).sha256);
      return {path:scoreFile};
    },
  };
  let service,handle;
  async function restart(){
    await service?.close();
    service=createShortVideoService({home,ops,projects,music,modelContext:visualContext??modelContext,audit,arkCredential,
      inspectText:inspectText??undefined,compareFrames,reviewMedia,plan:planner??(modelContext?undefined:plan),generate,compose:realCut?undefined:compose});
    handle=createControls({home,ops,projects,shortVideo:service,documents,browserAccess,requests:{exclusive:fn=>fn(),
      submit:(id,text,source,entry)=>ops.submit(id,text,source,undefined,projects.admit(entry))}});
    service.recover();
  }
  await restart();
  t.after(async()=>{await service.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const state=()=>service.state({projectId}).workflow;
  const call=(name,body,interactive=true)=>handle('/'+name,body,interactive);
  const upload=(filename,bytes,actionId=randomUUID(),id=projectId)=>call('project-asset-upload',
    {actionId,projectId:id,slot:'short-video',webClient:true,filename,stream:Readable.from([bytes])});
  const body=(action,fields={})=>({action,actionId:randomUUID(),revision:state()?.revision??0,expectedProject:projects.state(),...fields});
  async function wait(status='ready'){
    const end=Date.now()+(realCut?30000:3000);
    await tick();
    while(state()?.status==='running'&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,5));
    const w=state();
    assert.equal(w?.status,status,`${w?.job?.kind??'idle'} ${w?.status} ${w?.error??''}`);
    return w;
  }
  async function act(action,fields,status){
    await call('short-video-action',body(action,fields));
    return wait(status);
  }
  const media=async id=>call('short-video-media',{projectId,id});
  const directions=()=>act('directions',{summary:'编辑后的摘要',selected:[1],seconds:12});
  async function board(input=brief){
    await act('research',{brief:input});
    const w=await directions();
    return act('storyboard',{group:0,choice:w.choice,option:{...w.groups[0].options[w.choice],title:'选用自定标题'}});
  }
  return {workspace:root,projectId,projects,ops,plans,renders,cuts,hooks,scores,tracks,scoreFile,create,restart,state,call,upload,body,act,wait,media,directions,board};
}

test('short video: retry disabled research after enabling native web, retain both references and report a blocked video',async t=>{
  const tmp=mkdtempSync(join(tmpdir(),'short-video-research-'));
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const configFile=join(tmp,'config.json'),secretsFile=join(tmp,'secrets.json');
  const config=enabled=>{
    writeFileSync(configFile,JSON.stringify({web:{enabled,provider:'deepseek'}}));
    writeFileSync(secretsFile,JSON.stringify({web:{deepseek_api_key:'fixture-key'}}));
    return publicResearchConfig(loadResearchConfig({configFile,secretsFile,env:{}}));
  };
  const link='https://example.org/video?xsec_token=private',source='https://example.org/recipe';
  const observed=[],queries=[],images=[],prompts=[];
  const reader=await createContentFetcher(loadSettings().harnessRoot);
  reader.transport.fetch=async({url})=>{
    observed.push(url);
    return {url,statusCode:url===link?403:200,truncated:false,body:{kind:'html',
      content:url===link?'请登录后查看':'<article><h1>麻婆豆腐</h1><p>烹饪调研样例</p></article>'}};
  };
  const ctx={webConfig:config(false),fetchPage:(request,signal)=>reader.fetch(request,signal),
    search:async({query})=>{queries.push(query);return {sources:[{url:source,title:'做法',snippet:'摘要'}]};},
    readNative:async({filename})=>{images.push(filename);return {status:'read',content:'参考图描述'};},
    complete:async({text})=>{prompts.push(text);return JSON.stringify({title:'制作麻婆豆腐',summary:'来自公开文章',seconds:30,hasCharacters:true});}};
  const {act,upload,restart,call,renders}=await fixture(t,{modelContext:ctx});
  const access=()=>call('short-video-state',{researchOnly:true});
  assert.deepEqual(await access(),{webAccess:{read:false,search:false}});
  const refs=[];
  for(const number of [1,2])refs.push({number,id:(await upload('角色'+number+'.png',picture)).reference.id});
  const topic='用图1和图2里的两个角色介绍麻婆豆腐，参考网上的烹饪资料。';
  const failed=await act('research',{brief:{...brief,topic,url:link,refs}},'failed');
  assert.equal(failed.error,'short_video_plan_web_disabled');
  assert.equal(observed.length+images.length+queries.length+prompts.length,0);
  ctx.webConfig=config(true);
  await restart();
  assert.deepEqual(await access(),{webAccess:{read:true,search:true}});
  const w=await act('resume',{});
  assert.equal(w.stage,'research');
  assert.equal(w.brief.files.length,2);
  assert.equal(images.length,2);
  assert.deepEqual(observed,[link,source]);
  assert.deepEqual(queries,['麻婆豆腐']);
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/烹饪调研样例/);
  assert.doesNotMatch(prompts[0],/xsec_token|private|fixture-key/);
  assert.deepEqual(w.research.sources.map(s=>s.url),[source]);
  assert.match(w.research.webNotes.join(''),/指定链接未能读取/);
  assert.equal(renders.length,0);
});

test('short video: numbered uploads, recommendation, individual preview, retake, review and project export',async t=>{
  const opened=[];
  const documents={async open(command,options){opened.push({command,options});return {status:'dispatched'};}};
  const {workspace,projectId,plans,renders,cuts,hooks,upload,act,media,call,body,board,restart,state}=await fixture(t,{documents});
  const actor=await upload('阿简.png',picture);
  const scene=await upload('厨房.png',picture);
  const main=await upload('文稿.md',Buffer.from('# 为什么鸡蛋粘锅'));
  let w=await board({...brief,url:'https://example.org/post?xsec_token=test-value#private',main:main.reference.id,refs:[{number:1,id:actor.reference.id},{number:3,id:scene.reference.id}]});
  assert.deepEqual(plans.map(p=>p.stage),['research','directions','storyboard']);
  assert.equal(plans[0].brief.seconds,null);
  assert.deepEqual(plans[0].files.map(f=>[f.number,f.path]),[[null,main.path],[1,actor.path],[3,scene.path]]);
  assert.deepEqual(plans[1].research.sources.map(s=>s.title),['资料 2']);
  assert.equal(plans[2].research.summary,'编辑后的摘要');
  assert.equal(plans[2].directions.options[1].title,'选用自定标题');
  assert.equal(w.choice,1);assert.equal(w.stage,'board');
  const list=w.board.shots;
  list[0].locked=true;
  await assert.rejects(act('looks',{shots:list}),/short_video_confirmation/);
  w=await act('looks',{shots:list,allowGeneration:true});
  const {role0,role1,scene:background}=w.board.looks;
  assert.equal(role0.image,actor.reference.id);assert.equal(role0.number,1);
  assert.equal(background.image,scene.reference.id);assert.equal(background.number,3);
  assert.equal(renders.length,1);
  assert.equal((await media(role1.image)).path,renders[0].output);
  const change={key:'role1',request:'只把长发扎成高马尾，保留精灵耳',allowGeneration:true};
  const before=w.board;
  w=await act('regenerate',change);
  assert.deepEqual(w.board,before);
  assert.deepEqual(renders.at(-1).references,[renders[0].output]);
  assert.match(renders.at(-1).prompt,/只把长发扎成高马尾/);
  assert.match(renders.at(-1).prompt,/保持不变/);
  const discarded=w.candidate.image;
  assert.deepEqual((await act('discard')).board,before);
  w=await act('regenerate',{...change,request:'只改成齐耳短发'});
  await assert.rejects(act('accept',{image:discarded}),/short_video_invalid/);
  w=await act('accept',{image:w.candidate.image});
  assert.equal(w.board.looks.role1.request,'只改成齐耳短发');
  assert.equal(w.board.looks.role1.history[0].image,role1.image);
  assert.deepEqual(w.board.looks.role0,role0);assert.deepEqual(w.board.looks.scene,background);
  const replacement=await upload('夜景.png',picture);
  w=await act('replace',{key:'scene',asset:replacement.reference.id});
  assert.equal(w.assets[w.board.looks.scene.image].upload,true);
  assert.equal(w.board.looks.scene.history[0].number,3);
  w=await act('confirm',{looks:w.board.looks});
  w=await act('render',{shots:w.board.shots,allowGeneration:true});
  assert.equal(w.stage,'chat');assert.equal(renders.length,6);
  assert.deepEqual(renders.at(-1).references,[actor.path,renders[2].output,replacement.path]);
  const original=w.board.shots.map(s=>s.media);
  w=await act('compose',{captions:true,music:false});
  assert.equal(w.versions.length,1);assert.equal(w.versions[0].seconds,12);
  assert.equal(cuts.length,1);assert.equal(cuts[0].captions,true);
  hooks.edit=({shots})=>({summary:'只改第 2 镜',shots:shots.map((s,i)=>i===2?s:{...s,dialogue:'重写对白'})});
  w=await act('edit',{request:'改第二镜的对白'});
  assert.deepEqual(w.proposal.changed,[1]);
  assert.deepEqual(w.board.shots.map(s=>s.media),original);
  await assert.rejects(act('compose',{captions:true}),/short_video_confirmation/);
  w=await act('compose',{captions:true,allowGeneration:true});
  assert.equal(renders.length,7);assert.equal(cuts.length,2);
  assert.equal(w.board.shots[0].media,original[0]);
  assert.notEqual(w.board.shots[1].media,original[1]);assert.equal(w.board.shots[2].media,original[2]);
  w=await act('restore',{number:1});
  assert.deepEqual(w.board.shots.map(s=>s.media),original);
  const command=body('export',{number:1});
  await call('short-video-action',command);
  await call('short-video-action',command);
  await restart();
  w=state();
  assert.equal(w.final,1);assert.equal(w.versions.length,2);
  const {mp4,srt,plan,folder}=w.versions[0].saved;
  assert.ok(folder.startsWith(join(workspace,'short-video')+'/'));
  assert.deepEqual(readdirSync(folder).sort(),['制作单.json','字幕.srt','成片.mp4','封面.jpg'].sort());
  assert.deepEqual(readFileSync((await media(mp4)).path),clip);
  assert.match(readFileSync((await media(srt)).path,'utf8'),/对白 1/);
  const sheet=JSON.parse(readFileSync((await media(plan)).path,'utf8'));
  assert.equal(sheet.brief.url,'https://example.org/post');
  assert.ok(!JSON.stringify(sheet).includes('test-value'));
  assert.equal(sheet.board.looks.role1.request,'只改成齐耳短发');
  assert.ok(sheet.sources.some(s=>s.id===replacement.reference.id&&s.origin==='用户上传'));
  assert.ok(!JSON.stringify(sheet).includes(workspace));
  assert.equal((await call('short-video-state',{projectId})).workflow.final,1);
  const reveal=body('revealExport',{number:1,path:'/not/a/requestable/path'});
  await assert.rejects(call('short-video-action',reveal,false),/short_video_unavailable/);
  await assert.rejects(call('short-video-action',body('revealExport',{number:2})),/short_video_export_unavailable/);
  await call('short-video-action',reveal);
  assert.equal(opened.length,1);
  assert.equal(opened[0].command.path,join(folder,'成片.mp4'));
  assert.equal(opened[0].options.reveal,true);
  assert.equal(opened[0].options.selectContext,false);
  assert.deepEqual(state(),w);
  writeFileSync(join(folder,'成片.mp4'),'changed');
  await assert.rejects(call('short-video-action',body('revealExport',{number:1})),/project_asset_changed/);
  assert.equal(opened.length,1);
});

test('short video: no characters uses keyframes, source offset and stills without generating clips',async t=>{
  const {board,act,upload,renders,cuts,hooks}=await fixture(t,{plain:true});
  const scene=await upload('景.png',picture),main=await upload('片.mov',clip);
  let w=await board({...brief,topic:'全片无人出镜。图3是场景。',main:main.reference.id,refs:[{id:scene.reference.id,number:3}]});
  assert.deepEqual(Object.keys(w.board.looks),['frame0','frame1','frame2']);
  assert.equal(w.board.looks.frame0.image,scene.reference.id);
  const queue=w.board.shots.map((s,i)=>({...s,method:i===1?'source':'still',offset:i===1?1.25:0}));
  w=await act('looks',{shots:queue,allowGeneration:true});
  assert.equal(renders.length,2);
  for(const r of renders)assert.match(r.prompt,/无人出镜/);
  w=await act('confirm',{looks:w.board.looks});
  w=await act('render',{allowGeneration:true,shots:w.board.shots});
  assert.equal(w.stage,'chat');
  w=await act('compose',{captions:false});
  assert.deepEqual(cuts[0].shots.map(s=>s.path),[scene.path,main.path,renders.at(-1).output]);
  assert.equal(cuts[0].shots[1].offset,1.25);
  assert.equal(cuts[0].captions,false);
  hooks.edit=({shots})=>({shots:shots.map((s,i)=>i===1?{...s,seconds:2}:s),summary:'缩短第二镜'});
  w=await act('edit',{request:'缩短第二镜'});
  assert.deepEqual(w.proposal.changed,[]);
  w=await act('compose',{captions:false});
  assert.equal(w.versions.at(-1).seconds,10);
  assert.equal(renders.length,2);
});

test('short video: pending receipt resumes the same render without repeating completed work',async t=>{
  const {board,act,renders,hooks,body,call,wait,restart,state}=await fixture(t);
  const w=await board();
  const remote={id:'private-receipt',phase:'running'};
  hooks.generate=async input=>{
    if(renders.length===2){
      input.onReceipt(remote);
      throw Error('short_video_media_pending');
    }
  };
  const cmd=body('looks',{shots:w.board.shots,allowGeneration:true});
  await call('short-video-action',cmd);
  const p=await wait('paused');
  assert.equal(p.job.position,1);assert.equal(p.job.total,3);
  assert.equal(p.job.hasReceipt,true);assert.equal(p.job.phase,remote.phase);
  assert.ok(!JSON.stringify(p).includes(remote.id));
  assert.ok(!JSON.stringify(p).includes(renders[0].output));
  await call('short-video-action',cmd);
  await assert.rejects(call('short-video-action',{...cmd,allowGeneration:false}),/short_video_changed/);
  await assert.rejects(call('short-video-action',{...cmd,actionId:randomUUID()}),/short_video_changed/);
  assert.equal(renders.length,2);
  await restart();
  assert.equal(state().status,'paused');
  await assert.rejects(act('resume'),/short_video_confirmation/);
  const resumed=await act('resume',{allowGeneration:true});
  assert.equal(renders.length,4);
  assert.equal(renders[1].requestId,renders[2].requestId);
  assert.equal(renders[1].output,renders[2].output);
  assert.deepEqual(renders[2].receipt,remote);
  assert.deepEqual(p.board.looks.role0,resumed.board.looks.role0);
  assert.equal(Object.keys(resumed.assets).length,3);
});

for(const saved of [true,false])test(`short video: interrupted in flight ${saved?'with':'before'} receipt`,async t=>{
  const {board,act,renders,hooks,body,call,restart,state}=await fixture(t);
  const w=await board();
  const started=Promise.withResolvers();
  hooks.generate=async input=>{
    if(saved)input.onReceipt({id:'remote',phase:'pending'});
    started.resolve();
    await new Promise((_,reject)=>input.signal.addEventListener('abort',()=>reject(input.signal.reason),{once:true}));
  };
  await call('short-video-action',body('looks',{shots:w.board.shots,allowGeneration:true}));
  await started.promise;
  assert.equal(state().status,'running');
  await restart();
  hooks.generate=null;
  assert.equal(renders.length,1);
  assert.equal(state().status,saved?'paused':'unconfirmed');
  if(saved){
    await act('resume',{allowGeneration:true});
    assert.equal(renders[1].requestId,renders[0].requestId);
    assert.equal(renders[1].receipt.id,'remote');
    assert.equal(renders.length,4);
  }else{
    await assert.rejects(act('resume',{allowGeneration:true}),/short_video_media_unconfirmed/);
    await assert.rejects(act('dismiss'),/short_video_invalid/);
    assert.equal(renders.length,1);
  }
});

test('short video: only authorized social projects and registered local assets can participate',async t=>{
  const {projects,projectId,create,act,body,call,upload,media,state,plans}=await fixture(t);
  for(const name of ['short-video-state','short-video-action','short-video-media','project-asset-upload'])
    await assert.rejects(call(name,{projectId,slot:'short-video'},false),/short_video_unavailable/);
  await assert.rejects(upload('文件.gif',Buffer.from('GIF87a')),/unsupported_project_asset_type/);
  await assert.rejects(upload('文件.png',clip),/invalid_project_asset_content/);
  await assert.rejects(upload('空白.txt',Buffer.alloc(0)),/invalid_project_asset_content/);
  for(const [extension,contents] of [['doc',Buffer.from('d0cf11e0a1b11ae1','hex')],['docx',Buffer.from('504b0304','hex')],
    ['pdf',Buffer.from('%PDF-1.4')],['txt',Buffer.from('正文')],['markdown',Buffer.from('# 标题')]]){
    const file=await upload(`文档.${extension}`,contents);
    assert.deepEqual(readFileSync(file.path),contents);
    await assert.rejects(act('research',{brief:{...brief,refs:[{id:file.reference.id,number:1}]}}),/short_video_invalid/);
  }
  const key=randomUUID(),image=await upload('参考图.png',picture,key);
  const {id}=image.reference;
  assert.equal((await upload('参考图.png',picture,key)).reference.id,id);
  await assert.rejects(upload('参考图.png',Buffer.concat([picture,Buffer.of(1)]),key),/project_action_conflict/);
  await assert.rejects(act('research',{brief:{...brief,refs:[{id,number:1},{id,number:1}]}}),/short_video_invalid/);
  await assert.rejects(act('research',{brief:{...brief,main:image.path}}),/short_video_invalid/);
  await assert.rejects(act('research',{brief:{...brief,seconds:301}}),/short_video_invalid/);
  assert.equal(state(),null);
  const input={...brief,refs:[{id,number:1}]};
  const original=await act('research',{brief:input});
  assert.deepEqual((await media(id)).path,image.path);
  await assert.rejects(media(image.path),/short_video_invalid/);
  const stale=body('directions',{summary:'不应执行',selected:[1],seconds:12});
  const other=await create();
  assert.equal(projects.state().projectId,other);
  await assert.rejects(call('short-video-action',stale),/project_state_changed/);
  await assert.rejects(call('short-video-action',body('research',{brief:input,revision:0})),/project_asset_changed/);
  assert.equal((await call('short-video-state',{projectId:other})).workflow,null);
  assert.deepEqual(state(),original);
  const film=await create('film');
  await assert.rejects(upload('图.png',picture,randomUUID(),film),/invalid_project_scene/);
  await assert.rejects(call('short-video-state',{projectId:film}),/invalid_project_scene/);
  await assert.rejects(call('short-video-action',body('research',{brief,revision:0})),/invalid_project_scene/);
  writeFileSync(image.path,'changed');
  await assert.rejects(media(id),/project_asset_changed/);
  assert.equal(plans.length,1);
});

test('short video: pausing finishes the current shot and returning to a direction retains completed media',async t=>{
  const {board,act,renders,hooks,body,call,wait,state,plans}=await fixture(t);
  let w=await board();
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  hooks.generate=async()=>{started.resolve();await release.promise;};
  await call('short-video-action',body('looks',{shots:w.board.shots,allowGeneration:true}));
  await started.promise;
  try{
    await call('short-video-action',body('pause'));
    assert.equal(state().job.stop,true);
  }finally{release.resolve();}
  const paused=await wait('paused');
  assert.equal(paused.job.position,1);
  assert.equal(renders.length,1);
  w=await act('resume',{allowGeneration:true});
  assert.equal(renders.length,3);
  assert.deepEqual(paused.board.looks.role0,w.board.looks.role0);
  const first=w.board,group=w.groups[0];
  w=await act('storyboard',{group:0,choice:0,option:group.options[0]});
  assert.equal(w.choice,0);assert.equal(w.board.looks.role0.image,undefined);
  w=await act('storyboard',{group:0,choice:1,option:group.options[1]});
  assert.equal(w.choice,1);
  assert.deepEqual(w.board,first);
  assert.equal(plans.filter(p=>p.stage==='storyboard').length,2);
  await act('looks',{shots:w.board.shots});
  assert.equal(renders.length,3);
});

test('short video: a denied Spark grant survives reopening, unknown transport details never reach the workflow',async t=>{
  const {board,act,hooks,state,restart,renders}=await fixture(t);
  const w=await board();
  for(const reason of ['spark_api_image_not_granted','private:token']){
    hooks.generate=async()=>{throw Object.assign(Error('short_video_media_invalid'),{reason});};
    const failed=await act('looks',{shots:w.board.shots,allowGeneration:true},'failed');
    assert.equal(failed.job.reason,reason==='private:token'?undefined:reason);
    await restart();
    assert.equal(state().job.reason,failed.job.reason);
    assert.equal(JSON.stringify(state()).includes('private:token'),false);
    await act('dismiss');
  }
  assert.equal(renders.length,2);
});

test('short video: reuse a paused soundtrack receipt on restart and retry local export without new generation',async t=>{
  const {board,act,renders,hooks,scores,tracks,scoreFile,cuts,restart,projectId}=await fixture(t);
  let w=await board();
  w=await act('looks',{shots:w.board.shots,allowGeneration:true});
  w=await act('confirm',{looks:w.board.looks});
  w=await act('render',{shots:w.board.shots,allowGeneration:true});
  await assert.rejects(act('compose',{music:true}),/short_video_confirmation/);
  hooks.music='paused';hooks.musicError='spark_api_music_not_granted';
  w=await act('compose',{captions:false,music:true,allowGeneration:true},'paused');
  assert.equal(w.error,'short_video_music_paused');
  assert.equal(w.job.reason,'spark_api_music_not_granted');
  assert.equal(scores[0].expectedProject.projectId,projectId);
  assert.equal(scores[0].seconds,12);
  assert.equal(scores[0].lyrics,'[Instrumental]');
  assert.equal(cuts.length,0);
  await restart();
  tracks[0].status='succeeded';
  hooks.cutError='short_video_cut_encode';
  w=await act('resume',{allowGeneration:true},'failed');
  assert.equal(w.error,hooks.cutError);
  assert.equal(w.job.reason,undefined);
  assert.equal(w.versions.length,0);
  hooks.cutError=null;
  w=await act('resume',{allowGeneration:true});
  assert.equal(w.versions.length,1);
  w=await act('compose',{captions:true,music:true,allowGeneration:true});
  assert.equal(w.versions.length,2);
  assert.equal(renders.length,6);
  assert.equal(scores.length,1);
  assert.deepEqual(cuts.map(c=>c.musicPath),[scoreFile,scoreFile,scoreFile]);
  assert.equal(new Set(cuts.map(c=>c.output)).size,3);
});

test('short video: resume paused music from the review without a second generation',async t=>{
  const {board,act,hooks,scores,tracks}=await fixture(t);
  let w=await board();
  w=await act('looks',{shots:w.board.shots,allowGeneration:true});
  w=await act('confirm',{looks:w.board.looks});
  await act('render',{shots:w.board.shots,allowGeneration:true});
  hooks.music='paused';
  w=await act('compose',{captions:false,music:true,allowGeneration:true},'paused');
  assert.equal(w.job.canDismiss,false);
  w=await act('resume',{allowGeneration:true});
  assert.deepEqual(scores.map(s=>s.action),['generate','resume']);
  assert.equal(scores[1].id,tracks[0].id);
  assert.equal(tracks.length,1);
  assert.equal(w.versions.length,1);
});

test('short video: an invalid receipt cannot restart generation or discard the existing reservation',async t=>{
  const {board,act,hooks,renders}=await fixture(t);
  let w=await board();
  hooks.generate=async input=>{
    if(!input.receipt)input.onReceipt({id:'pending',phase:'submitted'});
    throw Error('short_video_media_invalid');
  };
  w=await act('looks',{shots:w.board.shots,allowGeneration:true},'unconfirmed');
  assert.equal(w.job.hasReceipt,true);
  await assert.rejects(act('dismiss'),/short_video_invalid/);
  hooks.generate=null;
  await act('resume',{allowGeneration:true});
  assert.equal(renders[0].requestId,renders[1].requestId);
  assert.equal(renders[1].receipt.id,'pending');
});

test('short video: user replacement survives a revised keyframe prompt',async t=>{
  const {board,act,upload}=await fixture(t,{plain:true});
  let w=await board();
  w=await act('looks',{shots:w.board.shots,allowGeneration:true});
  const replacement=await upload('主景.png',picture);
  w=await act('replace',{key:'frame0',asset:replacement.reference.id});
  const shots=w.board.shots;
  shots[0].prompt='调整运镜，缓慢推进';
  w=await act('saveBoard',{shots});
  assert.equal(w.board.looks.frame0.image,replacement.reference.id);
});


test('short video: new model choices survive reopening and require separate cloud approvals on generation and retakes',async t=>{
  const arkCredential=()=> 'test-only-ark-key';
  const {board,act,restart,state,renders,cuts,hooks}=await fixture(t,{arkCredential});
  const list=(await board({...brief,ratio:'16:9',quality:1080})).board.shots;
  assert.deepEqual(list.map(s=>s.method),['h3','h3','h3']);
  Object.assign(list[0],{method:'seedance',seconds:2,cast:[1],lines:[{speaker:'小蓝',text:list[0].dialogue}]});
  list[1].method='happywan';
  await act('saveBoard',{shots:list});
  await restart();
  assert.deepEqual(state().board.shots.map(s=>s.method),['seedance','happywan','h3']);
  await act('looks',{shots:state().board.shots,allowGeneration:true});
  const {shots}=(await act('confirm')).board;
  await assert.rejects(act('render',{shots,allowGeneration:true,allowSeedance:true}),/short_video_cloud_confirmation/);
  await assert.rejects(act('render',{shots,allowGeneration:true,allowCloud:true}),/short_video_seedance_confirmation/);
  assert.equal(renders.length,3);
  let w=await act('render',{shots,allowGeneration:true,allowSeedance:true,allowCloud:true});
  const [a,b,scene,seed,wan,h3]=renders;
  assert.deepEqual([seed.method,wan.method,h3.method],['seedance','happywan','h3']);
  assert.deepEqual([seed.seconds,seed.quality,seed.ratio],[4,1080,'16:9']);
  assert.deepEqual(seed.references,[b.output,scene.output]);
  assert.match(seed.prompt,/小蓝：“对白 1”/);assert.doesNotMatch(seed.prompt,/<d>/);
  assert.equal(seed.arkCredential,arkCredential);
  for(const r of [a,b,scene,wan,h3])assert.equal(r.arkCredential,undefined);
  assert.equal(w.board.shots[0].seconds,2);
  const rest=w.board.shots.slice(1).map(s=>s.media);
  await assert.rejects(act('redo',{index:0,request:'',allowGeneration:true,allowCloud:true}),/short_video_seedance_confirmation/);
  await act('redo',{index:0,request:'拉近',allowGeneration:true,allowSeedance:true});
  hooks.edit=({shots})=>({shots:shots.map((s,i)=>i===0?{...s,prompt:'新的画面'}:s),summary:'重做首镜'});
  w=await act('edit',{request:'重做首镜'});
  assert.deepEqual(w.proposal.changed,[0]);
  assert.equal(w.proposal.shots[0].method,'seedance');
  await assert.rejects(act('compose',{allowGeneration:true,allowCloud:true}),/short_video_seedance_confirmation/);
  w=await act('compose',{allowGeneration:true,allowSeedance:true});
  assert.deepEqual(renders.slice(6).map(r=>r.method),['seedance','seedance']);
  assert.deepEqual(w.board.shots.slice(1).map(s=>s.media),rest);
  assert.equal(cuts[0].shots[0].seconds,2);
  assert.equal(cuts[0].shots[0].path,renders.at(-1).output);
  assert.doesNotMatch(JSON.stringify(w),/test-only-ark-key/);
});

test('short video: an uploaded Seedance first frame and its private receipt survive restart without a second submit',async t=>{
  const {board,act,upload,restart,state,renders,hooks}=await fixture(t,{plain:true});
  const list=(await board()).board.shots;
  assert.ok(list.every(s=>s.method==='h3'));
  Object.assign(list[1],{method:'seedance',generationSeconds:15});
  await act('looks',{shots:list,allowGeneration:true});
  await act('confirm');
  await act('frames',{indices:[1],allowGeneration:true});
  const file=await upload('首帧.png',picture);
  const w=await act('frameUpload',{index:1,asset:file.reference.id});
  const ticket={phase:'video',video:{taskId:'private-cgt-id'}};
  hooks.generate=input=>{
    if(input.method==='seedance'&&!input.receipt){
      input.onReceipt(ticket);throw Error('short_video_media_pending');
    }
  };
  await act('render',{shots:w.board.shots,allowGeneration:true,allowSeedance:true},'paused');
  await restart();
  const paused=state();
  assert.equal(paused.job.seedance,true);assert.equal(paused.job.cloud,false);
  assert.equal(paused.job.hasReceipt,true);assert.doesNotMatch(JSON.stringify(paused),/private-cgt-id/);
  await assert.rejects(act('resume',{allowGeneration:true,allowCloud:true}),/short_video_seedance_confirmation/);
  const done=await act('resume',{allowGeneration:true,allowSeedance:true});
  assert.equal(done.stage,'chat');
  const videos=renders.filter(v=>v.kind==='video');
  assert.deepEqual(videos.map(v=>v.method),['h3','seedance','seedance','h3']);
  const [,submitted,recovered]=videos;
  assert.deepEqual(submitted.references,[file.path]);assert.equal(submitted.firstFrame,true);
  assert.deepEqual([submitted.seconds,submitted.quality,submitted.ratio],[15,720,'9:16']);
  assert.deepEqual(recovered.receipt,ticket);assert.equal(recovered.requestId,submitted.requestId);
  assert.equal(done.board.shots[1].keyframe.image,file.reference.id);
  assert.equal(done.timings.filter(r=>r.method==='seedance').length,1);
});

test('short video: mixed recovery checks only the providers with unfinished shots',async t=>{
  const {board,act,hooks,renders}=await fixture(t);
  const list=(await board()).board.shots;
  list[0].method='seedance';list[1].method='happywan';
  await act('looks',{shots:list,allowGeneration:true});
  const {shots}=(await act('confirm')).board;
  hooks.generate=input=>{
    if(input.method==='h3'||input.receipt)return;
    input.onReceipt({phase:'video',video:{taskId:'private-'+input.method}});
    throw Error('short_video_media_pending');
  };
  const approved={allowGeneration:true,allowSeedance:true,allowCloud:true};
  const first=await act('render',{shots,...approved},'paused');
  assert.equal(first.job.seedance,true);assert.equal(first.job.cloud,true);
  await assert.rejects(act('resume',{...approved,allowSeedance:false}),/short_video_seedance_confirmation/);
  await assert.rejects(act('resume',{...approved,allowCloud:false}),/short_video_cloud_confirmation/);
  const second=await act('resume',approved,'paused');
  assert.equal(second.job.seedance,false);assert.equal(second.job.cloud,true);
  await assert.rejects(act('resume',{allowGeneration:true,allowSeedance:true}),/short_video_cloud_confirmation/);
  const done=await act('resume',{allowGeneration:true,allowCloud:true});
  assert.equal(done.stage,'chat');
  assert.deepEqual(renders.filter(r=>r.kind==='video'&&!r.receipt).map(r=>r.method),['seedance','happywan','h3']);
});

test('short video: reopening and saving legacy local shots preserves source offsets and never requests a video model',async t=>{
  const {board,act,upload,restart,state,renders,cuts}=await fixture(t,{plain:true});
  const file=await upload('主素材.mov',clip);
  const list=(await board({...brief,main:file.reference.id})).board.shots;
  const legacy=['motion','still','source'];
  list.forEach((s,i)=>{s.method=legacy[i];});list[2].offset=1.25;
  await act('saveBoard',{shots:list});
  await restart();
  let w=await act('saveBoard',{shots:state().board.shots});
  assert.deepEqual(w.board.shots.map(s=>s.method),legacy);
  await act('looks',{shots:w.board.shots,allowGeneration:true});
  w=await act('confirm');
  await act('render',{shots:w.board.shots,allowGeneration:true});
  await act('compose',{captions:false});
  assert.equal(renders.filter(r=>r.kind==='video').length,0);
  assert.equal(cuts[0].shots[2].path,file.path);assert.equal(cuts[0].shots[2].offset,1.25);
});

test('short video: HappyWan requires explicit cloud confirmation even when Spark generation is allowed',async t=>{
  const {board,act,renders}=await fixture(t);
  let w=await board();
  w=await act('looks',{shots:w.board.shots,allowGeneration:true});
  w=await act('confirm',{looks:w.board.looks});
  const shots=w.board.shots;
  shots[0].method='happywan';
  shots[1].method='motion';
  shots[2].method='still';
  const count=renders.length;
  await assert.rejects(act('render',{shots,allowGeneration:true}),/short_video_cloud_confirmation/);
  assert.equal(renders.length,count);
  w=await act('render',{shots,allowGeneration:true,allowCloud:true});
  assert.equal(renders.length,count+1);
  assert.equal(renders.at(-1).method,'happywan');
  assert.equal(renders.at(-1).quality,720);
  assert.equal(w.board.shots[1].media,w.board.looks.scene.image);
  await assert.rejects(act('redo',{index:0,request:'',allowGeneration:true}),/short_video_cloud_confirmation/);
  assert.equal(renders.length,count+1);
});

test('short video: lock other clips, change only subtitle and resolution, and restore the previous cut',async t=>{
  const {board,act,renders,cuts}=await fixture(t);
  let w=await board();
  w=await act('looks',{shots:w.board.shots,allowGeneration:true});
  w=await act('confirm',{looks:w.board.looks});
  w=await act('render',{shots:w.board.shots,allowGeneration:true});
  w=await act('lock',{index:1,others:true});
  assert.deepEqual(w.board.shots.map(s=>s.locked),[true,false,true]);
  await assert.rejects(act('redo',{index:0,request:'',allowGeneration:true}),/short_video_invalid/);
  const count=renders.length;
  await act('compose',{captions:true});
  const subtitles=['第一行','修改后的字幕',''];
  w=await act('compose',{captions:true,quality:1080,subtitles});
  assert.equal(cuts[1].quality,1080);
  assert.deepEqual(cuts[1].shots.map(s=>s.subtitle),subtitles);
  assert.equal(cuts[1].shots[1].dialogue,'对白 2');
  w=await act('restore',{number:1});
  assert.equal(w.brief.quality,720);
  assert.equal(w.board.shots[1].subtitle,undefined);
  assert.equal(renders.length,count);
  w=await act('redo',{index:1,request:'只改第二镜',allowGeneration:true});
  assert.equal(renders.length,count+1);
  assert.match(renders.at(-1).prompt,/只改第二镜/);
});


async function videoWeb(t,f){
  const server=createBridge({token:'private-api',web:{assets:f.workspace},handle:(path,body,user)=>f.call(path.slice(1),body,user===true)});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const headers={Origin:origin,'Content-Type':'application/json','X-OpenNova-Web':'1'};
  const post=(name,body)=>fetch(origin+'/web/'+name,{method:'POST',headers,body:JSON.stringify(body)});
  const session=await post('session',{});
  headers.Cookie=session.headers.get('set-cookie').split(';')[0];
  const projectId=f.projectId;
  assert.equal((await post('api/short-video-state',{projectId})).status,403);
  headers['X-OpenNova-CSRF']=(await session.json()).csrf;
  const readMedia=async(id,range)=>{
    const response=await post('api/short-video-media',{id,projectId});
    const data=await response.json();
    assert.equal(response.status,200,data.error);
    const {url}=data;
    assert.match(url,/^\/web\/media\/[a-f0-9]{64}$/);
    assert.equal((await fetch(origin+url)).status,401);
    return fetch(origin+url,{headers:{Cookie:headers.Cookie,...range?{Range:range}:{}}});
  };
  return {post,origin,headers,readMedia};
}

test('short video: authenticated HTTP upload, motion edit, real local export and range playback',async t=>{
  const f=await fixture(t,{realCut:true});
  const {projectId}=f;
  const {post,origin,headers,readMedia}=await videoWeb(t,f);
  const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
  const image=execFileSync(bin('ffmpeg'),['-v','error','-f','lavfi','-i','testsrc2=s=360x640','-frames:v','1','-f','image2pipe','-c:v','png','pipe:1']);
  const imported=await fetch(origin+'/web/upload/project-asset',{method:'POST',headers:{...headers,'Content-Type':'image/png',
    'X-OpenNova-Project-Id':projectId,'X-OpenNova-Slot':'short-video','X-OpenNova-Filename':'test.png','X-OpenNova-Action-Id':randomUUID()},body:image});
  assert.equal(imported.status,200);
  const asset=(await imported.json()).reference.id;
  let w=await f.board({...brief,refs:[{id:asset,number:3}]});
  const action=async(name,fields)=>{
    const response=await post('api/short-video-action',f.body(name,fields));
    assert.equal(response.status,200,await response.text());
    return f.wait();
  };
  // Supply the remaining references manually so the test cannot call any model.
  for(const key of ['role0','role1'])w=await action('replace',{key,asset});
  w=await action('confirm',{looks:w.board.looks});
  w=await action('render',{shots:w.board.shots.map((s,i)=>({...s,seconds:1,method:i?'still':'motion'})),allowGeneration:true});
  assert.equal(f.renders.length,0);
  w=await action('compose',{captions:true,subtitles:['开场','主体','结尾']});
  w=await action('export',{number:1});
  const saved=w.versions[0].saved;
  const read=(key,range)=>readMedia(saved[key],range);
  const part=await read('mp4','bytes=4-7');
  assert.equal(part.status,206);assert.equal(await part.text(),'ftyp');
  const jpg=await read('cover');
  assert.equal(jpg.headers.get('content-type'),'image/jpeg');
  assert.equal(Buffer.from(await jpg.arrayBuffer()).subarray(0,2).toString('hex'),'ffd8');
  assert.match(await (await read('srt')).text(),/主体/);
  const plan=await (await read('plan')).json();
  assert.equal(plan.height,1280);assert.equal(plan.decisions.length,3);
  const csv=await read('csv');assert.match(csv.headers.get('content-type'),/text\/csv/);
  assert.match(await csv.text(),/本地合成/);
  const clean=await read('clean','bytes=4-7');assert.equal(await clean.text(),'ftyp');
  execFileSync(bin('ffmpeg'),['-nostdin','-v','error','-xerror','-i',join(saved.folder,'成片.mp4'),'-f','null','-']);
});


test('short video: first-frame lock and history, cast isolation, repeat audit and local version edits',async t=>{
  const audits=[];
  const audit=async({shot,asr})=>{
    audits.push([shot.offset,asr]);
    return {sourceDuration:5,audioStart:.25,audioEnd:4.45,offset:.25,missing:[],warnings:[],cues:[],burnIn:true,
      visualChecked:true,embeddedText:'present',visualReview:{status:'failed',checked:true,embeddedText:'present'},
      audioSource:asr?'asr':'vad',captionCandidates:[{x:.2,y:.76,w:.6,h:.08,start:1,end:2}]};
  };
  const {act,board,upload,renders,cuts,restart,state}=await fixture(t,{audit});
  let w=await board();
  const list=w.board.shots;
  Object.assign(list[0],{cast:[1],generationSeconds:6,actions:['举起勺子'],lines:[{speaker:'阿简',offscreen:true,text:list[0].dialogue}]});
  list[1].cast=[];list[2].cast=[0];
  w=await act('looks',{shots:list,allowGeneration:true});
  w=await act('confirm');
  const [a,b,scene]=renders.map(r=>r.output);
  await assert.rejects(act('frames',{indices:[0]}),/short_video_confirmation/);
  w=await act('frames',{indices:[0,1],allowGeneration:true});
  const first=w.board.shots[0].keyframe.image,food=w.board.shots[1].keyframe.image;
  assert.deepEqual(renders[3].references,[b,scene]);assert.deepEqual(renders[4].references,[scene]);
  const uploadId=(await upload('局部修改.png',picture)).reference.id;
  w=await act('frameUpload',{index:0,asset:uploadId});
  w=await act('frameRestore',{index:0,item:0});
  assert.equal(w.board.shots[0].keyframe.image,first);
  w=await act('frameLock',{index:0});
  await assert.rejects(act('frameUpload',{index:0,asset:uploadId}),/short_video_invalid/);
  w=await act('replace',{key:'role1',asset:uploadId});
  assert.equal(w.board.shots[1].keyframe.image,food);
  assert.equal(w.board.shots[0].keyframe.image,first);
  w=await act('confirm');
  w=await act('render',{shots:w.board.shots,allowGeneration:true});
  assert.deepEqual(renders[5].references,[renders[3].output]);
  assert.deepEqual(renders[6].references,[renders[4].output]);
  assert.deepEqual(renders[7].references,[a,scene]);
  assert.match(renders[5].prompt,/举起勺子/);assert.match(renders[5].prompt,/阿简（画外音）/);
  assert.equal(renders[5].seconds,6);
  w=await act('textMode',{index:0,mode:'repair'});
  await assert.rejects(act('inspect',{asr:true}),/short_video_invalid/);
  w=await act('inspect',{asr:true,allowAnalysis:true});
  assert.ok(w.board.shots[0].fixText);
  assert.deepEqual(audits,[[0,false],[0,false],[0,false],[0,true],[0,true],[0,true]]);
  w=await act('compose',{captions:true,fps:24,coverAt:1.5});
  assert.equal(w.lastCheck,undefined);
  assert.equal(cuts[0].shots[1].audit.captionCandidates[0].start,1);
  assert.equal(cuts[0].shots[1].audit.captionCandidates[0].end,2);
  assert.equal(cuts[0].shots[0].audioEnd,4.45);
  assert.equal(cuts[0].shots[0].repairs.length,1);
  await restart();assert.equal(state().board.shots[0].keyframe.image,first);
  w=await act('voice',{index:0,pitchRatio:.95});assert.ok(w.unsavedCut);
  w=await act('compose',{fps:30});
  assert.equal(cuts[1].shots[0].pitchRatio,.95);
  w=await act('restore',{number:1});
  assert.equal(w.fps,24);assert.equal(w.coverAt,1.5);assert.ok(!w.unsavedCut);
  assert.equal(renders.length,8);
});

test('short video: explicit pickup selection, real previous-frame extraction and reuse with original voice',async t=>{
  const {act,board,hooks,renders,upload,cuts}=await fixture(t,{realCut:false,audit:async()=>({
    sourceDuration:5,offset:0,cues:[],missing:['下锅'],warnings:[]})});
  const ffmpeg=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
  hooks.clip=execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=red:s=160x256:r=24:d=5',
    '-vf','drawbox=c=blue:t=fill:enable=gte(t\\,4)','-c:v','libx264','-movflags','empty_moov+frag_keyframe','-f','mp4','pipe:1']);
  let w=await board();
  w=await act('looks',{shots:w.board.shots,allowGeneration:true});w=await act('confirm');
  w=await act('render',{shots:w.board.shots,allowGeneration:true});
  const media=w.board.shots.map(s=>s.media),num=renders.length;
  hooks.edit=prior=>({summary:'补两段',shots:prior.shots,pickups:[1,2].map(index=>({index,duration:32/24,request:'下锅',previous:true}))});
  w=await act('edit',{request:'保留声音，只补画面'});
  await assert.rejects(act('confirmPickups',{indices:[1]}),/short_video_confirmation/);
  await assert.rejects(act('confirmPickups',{indices:[0],allowGeneration:true}),/short_video_invalid/);
  w=await act('confirmPickups',{indices:[1],allowGeneration:true});
  assert.equal(renders.length,num+1);
  assert.deepEqual(w.board.shots.map(s=>s.media),media);
  assert.ok(w.board.shots[1].insert);assert.ok(!w.board.shots[2].insert);
  const rgb=execFileSync(ffmpeg,['-v','error','-i',renders.at(-1).references[0],'-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
  assert.ok(rgb[0]>200&&rgb[2]<30,'use selected red cut, not unused blue tail');
  const asset=(await upload('已有素材.mp4',hooks.clip)).reference.id;
  w=await act('insertFile',{index:2,asset,at:0,duration:44/24});
  w=await act('adjustInsert',{index:2,at:0,duration:44/24,offset:.1,span:3,ambience:true});
  w=await act('compose',{fps:24,captions:true});
  const first=cuts[0].shots;
  assert.deepEqual(first[1].segments.map(s=>s.frames),[32,64]);
  assert.deepEqual(first[2].segments.map(s=>s.frames),[44,52]);
  assert.equal(first[2].ambience.length,1);assert.notEqual(first[2].path,first[2].segments[0].path);
  w=await act('removeInsert',{index:2});
  w=await act('compose',{fps:30,captions:true});
  assert.deepEqual(cuts[1].shots[1].segments.map(s=>s.frames),[40,80]);
  assert.ok(!cuts[1].shots[2].segments);assert.equal(renders.length,num+1);
  w=await act('restore',{number:1});assert.equal(w.board.shots[2].insert.media,asset);
});

const linkedBrief={...brief,topic:'',url:'https://www.xiaohongshu.com/explore/1234?xsec_token=private'};
const captured=()=>({status:'captured',duration:30,count:18,
  images:[1,2].map(i=>({mime:'image/jpeg',bytes:Buffer.from('ffd8ff0'+i+'ffd9','hex')}))});
const browserModel=()=>({
  webConfig:{available:true,httpAvailable:true},
  fetchPage:async({url})=>({url,statusCode:403,body:{kind:'text',content:'请登录后查看'}}),
  observeVideo:async()=>captured(),
  readNative:async()=>({status:'read',content:'F01 开场锅中红油跳动，F18 两人品尝。'}),
  complete:async()=>JSON.stringify({title:'麻婆豆腐',summary:'开场红油特写',seconds:30,hasCharacters:true}),
});

test('short video: live submitted-link permission opens only the supplied article or video without a search key',async t=>{
  const temp=mkdtempSync(join(tmpdir(),'nova-link-read-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const configFile=join(temp,'config.json'),secretsFile=join(temp,'secrets.json');
  writeFileSync(configFile,JSON.stringify({web:{enabled:false}}));
  const webConfig=publicResearchConfig(loadResearchConfig({configFile,secretsFile,env:{}}));
  const reader=await createContentFetcher(loadSettings({},configFile).harnessRoot);
  const article='https://example.org/recipe?token=private',reads=[],videos=[],prompts=[],queries=[];
  reader.transport.fetch=async({url})=>{
    reads.push(url);
    return {url,statusCode:200,truncated:false,body:{kind:'html',
      content:'<article><h1>麻婆豆腐</h1><p>烹饪文章样例</p></article>'}};
  };
  const policy={env:{},configFile};
  const context={...browserModel(),webConfig,curateWeb:true,readUserLinks:()=>loadUserLinkRead(policy),
    fetchPage:(request,signal)=>reader.fetch(request,signal),
    observeVideo:async({url})=>{videos.push(url);return captured();},
    search:async({query})=>{queries.push(query);return {sources:[]};},
    complete:async({text})=>{
      const request=JSON.parse(text);prompts.push(request);
      if('topic' in request)return JSON.stringify({subject:'麻婆豆腐',tasks:[
        {kind:'search',query:'麻婆豆腐 步骤'},{kind:'article',target:'link',url:'https://invented.test/'},
      ]});
      if(request.candidates)return JSON.stringify({decision:'finish',selected:[]});
      return JSON.stringify({title:'麻婆豆腐',summary:'家庭烹饪',seconds:30,hasCharacters:false});
    }};
  const browserAccess={access:()=>shortVideoWebAccess(context),setRead:enabled=>saveUserLinkRead(enabled,policy),
    desktop:()=>assert.fail('an article does not need the browser')};
  const {act,call,renders}=await fixture(t,{modelContext:context,browserAccess});
  const access=async()=>(await call('short-video-state',{researchOnly:true})).webAccess;
  const supplied=url=>({brief:{...brief,topic:'麻婆豆腐',url}});
  assert.deepEqual(await access(),{read:false,search:false});
  assert.equal((await act('research',supplied(article),'failed')).error,'short_video_plan_web_disabled');
  assert.equal(prompts.length+reads.length+videos.length,0);
  assert.deepEqual(await call('browser-access',{action:'enableRead'}),{state:'readable',read:true,search:false});
  assert.equal(prompts.length+reads.length+videos.length,0);
  assert.deepEqual(await access(),{read:true,search:false});
  const first=(await act('resume')).research;
  assert.deepEqual(first.sources.map(s=>s.url),['https://example.org/recipe']);
  assert.match(first.sources[0].excerpt,/烹饪文章样例/);
  const second=(await act('research',supplied(linkedBrief.url))).research;
  assert.equal(second.observation.status,'observed');
  assert.deepEqual(reads,[article]);assert.deepEqual(videos,[linkedBrief.url]);
  assert.doesNotMatch(JSON.stringify({first,second,prompts}),/private|xsec_token|invented\.test/);
  assert.deepEqual(prompts.filter(r=>'topic' in r).map(r=>r.tools.map(t=>t.kind)),[['article'],['video']]);
  assert.deepEqual(await call('browser-access',{action:'disableRead',site:'www.xiaohongshu.com'}),
    {state:'disabled',site:'www.xiaohongshu.com',read:false,search:false});
  assert.deepEqual(await access(),{read:false,search:false});
  assert.equal((await act('research',supplied(linkedBrief.url),'failed')).error,'short_video_plan_web_disabled');
  assert.equal(videos.length,1);
  assert.equal(queries.length+renders.length,0);
});

test('a link alone survives HTTP 403, yields previewable sheets and carries visual evidence into directions and storyboard',async t=>{
  const ctx=browserModel(),seen=[],prompts=[],vision=[];
  ctx.observeVideo=async({url,onProgress})=>{seen.push(url);onProgress('正在取帧');return captured();};
  ctx.readNative=async args=>{vision.push(args);return {status:'read',content:'F01 红油特写，F18 两人品尝'};};
  ctx.search=async()=>{throw Error('should not search');};
  ctx.complete=async({text})=>{
    prompts.push(JSON.parse(text));
    return JSON.stringify([
      {title:'麻婆豆腐',summary:'开场红油特写',seconds:12,hasCharacters:true},
      {recommended:1,options:[1,2,3].map(i=>({title:'麻婆豆腐 '+i,format:'情景短剧',synopsis:'剧情 '+i,hook:'开场',reason:'推荐'}))},
      {roles:[{name:'阿简',description:'厨师'}],scene:{description:'厨房'},shots:shots()},
    ][prompts.length-1]);
  };
  const {act,restart,media,renders}=await fixture(t,{modelContext:ctx});
  const r=(await act('research',{brief:linkedBrief})).research;
  assert.deepEqual(seen,[linkedBrief.url]);assert.equal(r.observation.status,'observed');assert.equal(r.observation.count,18);
  assert.equal(vision.length,1);assert.equal(vision[0].requireVision,true);assert.equal(vision[0].referenceImages.length,1);
  assert.match(vision[0].question,/未分析原声/);
  assert.deepEqual(prompts[0].referenceNumbers,[]);assert.equal(prompts[0].materials[0].id,'参考观察');
  assert.equal(r.sources.length,0);assert.doesNotMatch(r.summary,/未使用网络资料/);
  assert.doesNotMatch(JSON.stringify(r),/未分析参考视频|xsec_token|private|bytes|\.jpg/);
  await restart();
  const path=(await media(r.observation.sheets[0])).path;
  assert.deepEqual(readFileSync(path),captured().images[0].bytes);
  const d=await act('directions',{summary:r.summary,seconds:12,selected:[]});
  const board=await act('storyboard',{group:0,choice:d.choice,option:d.groups[0].options[d.choice]});
  assert.equal(board.stage,'board');
  for(const prompt of prompts.slice(1))assert.match(prompt.videoNotes[0].text,/F01 红油/);
  assert.doesNotMatch(JSON.stringify(prompts),/xsec_token|private|bytes|\.jpg/);
  assert.equal(seen.length,1);assert.equal(renders.length,0);
});

test('linked two-role brief ignores unrelated AI docs and allows skip plus video-only retry without duplicate calls',async t=>{
  const ctx=browserModel(),queries=[],vision=[],browser=[],completions=[];
  ctx.search=async({query})=>{
    queries.push(query);return {sources:[
      {url:'https://example.org/docs/models',title:'参考视频生成 - 跳转到主要内容',snippet:'千问AI平台 搜索文档 SDK'},
      {url:'https://example.org/recipe',title:'食谱',snippet:'麻婆豆腐的做法'},
      {url:'https://example.org/other',title:'食材',snippet:'麻婆豆腐用料'},
    ]};
  };
  const loading=Promise.withResolvers();
  ctx.observeVideo=async({signal,onProgress,url})=>{
    browser.push(url);
    if(browser.length===1){
      loading.resolve(onProgress);
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    }
    return captured();
  };
  ctx.readNative=async({filename})=>{vision.push(filename);return {status:'read',content:filename==='frame.jpg'?'F01 红油特写':'角色图'};};
  ctx.complete=async({text})=>{completions.push(text);return browserModel().complete();};
  const {call,act,body,wait,state,upload,renders}=await fixture(t,{modelContext:ctx});
  const refs=[];
  for(const number of [1,2])refs.push({number,id:(await upload('角色'+number+'.png',picture)).reference.id});
  await call('short-video-action',body('research',{brief:{...linkedBrief,refs,topic:'用图1和图2里的两个角色介绍麻婆豆腐，参考网上的烹饪资料。'}}));
  const update=await loading.promise;
  assert.ok(state().job.canSkipVideo);
  const skip=body('skipVideo');
  update('等待登录');
  await call('short-video-action',skip);
  const first=await wait();
  assert.equal(first.research.observation.status,'skipped');
  assert.equal(first.research.sources.length,2);assert.deepEqual(queries,['麻婆豆腐']);
  assert.deepEqual(vision,['角色1.png','角色2.png']);
  assert.doesNotMatch(completions[0],/千问|xsec_token|private/);
  const result=await act('retryVideo',{selected:[1],summary:'只参考镜头节奏',seconds:24});
  assert.equal(result.research.summary,'只参考镜头节奏');assert.equal(result.research.seconds,24);
  assert.equal(result.research.observation.status,'observed');assert.equal(result.research.sources.length,1);
  assert.equal(result.research.sources[0].title,'食材');assert.equal(result.originalResearch.sources.length,2);
  assert.equal(result.brief.files.length,2);assert.match(result.research.videoNotes[0].text,/红油/);
  assert.equal(completions.length,1);assert.equal(queries.length,1);
  assert.deepEqual(vision,['角色1.png','角色2.png','frame.jpg']);assert.equal(renders.length,0);
});

test('a plate of thumbnails without a successful vision response is never labelled observed or sent to a text planner',async t=>{
  const ctx=browserModel();let launches=0,calls=0,plans=0;
  ctx.observeVideo=async()=>{launches++;return captured();};
  ctx.readNative=async()=>++calls===1?{status:'error'}:{status:'read',content:'F01 在灶台旁'};
  ctx.complete=async()=>{plans++;return browserModel().complete();};
  const {act,restart,call,body}=await fixture(t,{modelContext:ctx});
  const first=await act('research',{brief:linkedBrief});
  assert.equal(first.research.observation.status,'failed');assert.ok(first.research.needsVideo);assert.equal(plans,0);
  assert.equal(first.research.videoNotes,undefined);assert.equal(first.research.observation.sheets.length,2);
  await assert.rejects(call('short-video-action',body('directions',{summary:'xxx',seconds:12,selected:[]})),/short_video_invalid/);
  await restart();
  const second=await act('retryVideo',{summary:'',seconds:23,selected:[]});
  assert.equal(second.research.observation.status,'observed');assert.equal(second.research.seconds,23);
  assert.equal(launches,1);assert.equal(calls,2);assert.equal(plans,1);
});

test('browser evidence survives a downstream planning failure, no second upload or browser on resume',async t=>{
  const ctx=browserModel();let launches=0,calls=0,plans=0,pages=0,read=true;
  ctx.readUserLinks=()=>read;
  ctx.fetchPage=async req=>{pages++;return browserModel().fetchPage(req);};
  ctx.observeVideo=async()=>{launches++;return captured();};
  ctx.readNative=async()=>{calls++;return {status:'read',content:'F02 切豆腐'};};
  ctx.complete=async()=>{
    if(++plans===1)throw Error('network failure');
    return browserModel().complete();
  };
  const {act,restart}=await fixture(t,{modelContext:ctx});
  assert.equal((await act('research',{brief:linkedBrief},'failed')).error,'short_video_plan_model');
  assert.equal(plans,1);
  await restart();
  read=false;
  assert.equal((await act('resume',{},'failed')).error,'short_video_plan_web_disabled');
  assert.deepEqual([launches,calls,pages,plans],[1,1,1,1]);
  read=true;
  const second=await act('resume',{});
  assert.equal(second.research.observation.status,'observed');assert.match(second.research.videoNotes[0].text,/F02/);
  assert.equal(launches,1);assert.equal(calls,1);assert.equal(plans,2);assert.equal(pages,1);
});

test('a new research job in the same project never adopts a dismissed article checkpoint',async t=>{
  const urls=['https://example.org/moon','https://example.org/sun'],pages=[],prompts=[];
  const modelContext={...browserModel(),readUserLinks:()=>true,
    fetchPage:async({url})=>{
      pages.push(url);
      return {url,statusCode:200,body:{kind:'text',content:url===urls[0]?'旧资料，月相变化。':'新资料，太阳活动。'}};
    },
    complete:async({text})=>{
      prompts.push(text);
      return prompts.length<=2?'{}':JSON.stringify({title:'太阳',summary:'太阳活动 [1]',seconds:12,hasCharacters:false});
    }};
  const {act,restart,ops}=await fixture(t,{modelContext});
  await act('research',{brief:{...brief,url:urls[0]}},'failed');
  assert.equal(ops.list('short_video')[0].job.researchCheckpoint.prepared.sources[0].url,urls[0]);
  await restart();
  await act('dismiss');
  const next=await act('research',{brief:{...brief,url:urls[1]}});
  assert.deepEqual(pages,urls);
  assert.equal(prompts.length,3);
  assert.match(prompts[0],/旧资料/);
  assert.doesNotMatch(prompts[2],/旧资料/);
  assert.match(prompts[2],/新资料/);
  assert.equal(next.research.sources[0].url,urls[1]);
});

test('HTTP 200 login shell is not creative evidence, real visible frames still get analysed when available',async t=>{
  const ctx=browserModel();let opened=0,analysed=0,search=0;
  ctx.fetchPage=async({url})=>({url,statusCode:200,body:{kind:'text',content:'小红书 - 你的生活兴趣社区\n扫码登录后查看'}});
  ctx.observeVideo=async()=>++opened===1?{status:'blocked',message:'请先登录。'}:captured();
  ctx.search=async()=>{search++;return {sources:[]};};
  ctx.readNative=async()=>{analysed++;return {status:'read',content:'F03 原料特写'};};
  const {act}=await fixture(t,{modelContext:ctx});
  const {research:first}=await act('research',{brief:linkedBrief});
  assert.equal(first.observation.status,'blocked');assert.ok(first.needsVideo);
  assert.deepEqual(first.sources,[]);assert.equal(analysed,0);
  const {research:second}=await act('retryVideo',{summary:'',seconds:30,selected:[]});
  assert.equal(second.observation.status,'observed');assert.equal(second.needsVideo,undefined);
  assert.equal(opened,2);assert.equal(analysed,1);assert.equal(search,0);
});

test('disabled network, an ordinary article and a reader profile cannot launch the video browser',async t=>{
  const ctx=browserModel();let opened=0,read=0;
  ctx.observeVideo=async()=>{opened++;return captured();};
  ctx.fetchPage=async({url})=>{read++;return {url,statusCode:200,body:{kind:'text',content:'麻婆豆腐的做法'}};};
  ctx.webConfig={enabled:false,available:true,httpAvailable:true};
  const {act}=await fixture(t,{modelContext:ctx});
  assert.equal((await act('research',{brief:linkedBrief},'failed')).error,'short_video_plan_web_disabled');
  assert.equal(opened+read,0);
  await act('dismiss',{});
  ctx.webConfig={enabled:true,httpAvailable:true};
  for(const url of ['https://www.zhihu.com/question/123','https://www.xiaohongshu.com/user/profile/1234']){
    const result=await act('research',{brief:{...linkedBrief,url}});
    assert.equal(result.canObserveVideo,false);assert.equal(result.research.observation,undefined);
  }
  assert.equal(opened,0);assert.equal(read,2);
});

test('only the interactive owner may request a pairing code and connection refresh only returns capability flags',async t=>{
  const ctx=browserModel();
  let connected=false,issued=0;
  ctx.videoBridge=()=>({
    status:()=>({paired:true,connected,videoObserve:connected?1:0,extensionOrigin:'private-origin',pending:3}),
    pairing:()=>{issued++;return {code:'fixture-code',expiresAt:Date.now()+60000};},
  });
  const {call,state}=await fixture(t,{modelContext:ctx});
  await assert.rejects(async()=>call('short-video-state',{pairVideo:true},false),/short_video_unavailable/);
  const access=async()=>(await call('short-video-state',{researchOnly:true})).webAccess.browser;
  assert.deepEqual(await access(),{paired:true,connected:false,videoObserve:0});
  assert.equal(issued,0);
  const pair=await call('short-video-state',{pairVideo:true});
  assert.equal(pair.code,'fixture-code');
  connected=true;
  assert.deepEqual(await access(),{paired:true,connected:true,videoObserve:1});
  assert.equal(issued,1);
  assert.ok(!state());
});

const oldResearch=()=>({
  title:'麻婆豆腐',seconds:30,hasCharacters:true,summary:'旧的调研摘要',
  sources:[{url:'https://example.org/old',title:'过期资料',excerpt:'旧资料'}],
  observation:{status:'observed',pages:2,duration:30,count:18,sheets:['sheet-1','sheet-2']},
  videoNotes:[{id:'参考观察',text:'F01 红油特写，F18 两人品尝'}],
});
const freshResearch=seconds=>({...oldResearch(),seconds,summary:'重新调研的结果',
  sources:[{url:'https://example.org/new',title:'新资料',excerpt:'新依据'}]});

test('refreshResearch uses only retained evidence and numbered metadata, and never starts a second worker',async t=>{
  const pending=Promise.withResolvers(),started=Promise.withResolvers(),calls=[];
  const planner=async input=>{
    calls.push(input);
    if(!input.refreshResearch)return oldResearch();
    input.onResearchProgress('检索新资料');
    input.saveResearchCheckpoint({proof:'internal-article-checkpoint'});
    started.resolve();
    await pending.promise;
    return freshResearch(input.brief.seconds);
  };
  const {call,act,upload,body,state,wait,renders}=await fixture(t,{modelContext:browserModel(),planner});
  const reference=await upload('角色.png',picture);
  const prior=await act('research',{brief:{...linkedBrief,refs:[{id:reference.reference.id,number:3}]}});
  rmSync(reference.path);
  const request=body('refreshResearch',{summary:'  '+prior.research.summary+' ',seconds:42});
  await call('short-video-action',request);
  await started.promise;
  const now=state();
  assert.equal(now.status,'running');assert.equal(now.job.kind,'research');assert.equal(now.job.refreshResearch,true);
  assert.equal(now.job.label,'检索新资料');assert.equal(now.job.canSkipVideo,false);
  assert.deepEqual(now.research,prior.research);assert.deepEqual(now.originalResearch,prior.originalResearch);
  assert.doesNotMatch(JSON.stringify(now),/internal-article-checkpoint|researchCheckpoint/);
  const input=calls[1];
  assert.deepEqual(input.refreshResearch,{...prior.research,seconds:42});
  assert.equal(Object.hasOwn(input.refreshResearch,'userRequirement'),false);
  assert.equal(input.brief.seconds,42);assert.deepEqual(input.files,prior.brief.files);assert.equal(input.files[0].number,3);
  for(const key of ['observeVideo','readNative','videoBridge'])assert.equal(Object.hasOwn(input,key),false);
  input.onResearchProgress('检索新资料');assert.equal(state().revision,now.revision);
  await call('short-video-action',request);assert.equal(calls.length,2);
  await assert.rejects(call('short-video-action',{...request,actionId:randomUUID()}),/short_video_changed/);
  await assert.rejects(call('short-video-action',body('refreshResearch',{summary:'重试',seconds:22})),/short_video_busy/);
  await assert.rejects(call('short-video-action',body('skipVideo')),/short_video_invalid/);
  pending.resolve();
  const result=await wait();
  assert.deepEqual(result.research,freshResearch(42));assert.deepEqual(result.originalResearch,result.research);
  assert.equal(result.job,undefined);assert.deepEqual(result.assets,prior.assets);
  await call('short-video-action',request);
  input.onResearchProgress('已过期的进度');input.saveResearchCheckpoint({proof:'late'});
  assert.equal(state().revision,result.revision);assert.equal(calls.length,2);assert.equal(renders.length,0);
});

test('refreshResearch preserves an edited summary across video retry and resumes only its own saved checkpoint',async t=>{
  let attempts=0;const received=[];
  const planner=async input=>{
    if(input.retryResearch)return {...oldResearch(),summary:input.retryResearch.summary};
    if(!input.refreshResearch){
      input.onResearchProgress('初次查询');
      input.saveResearchCheckpoint({query:'first-checkpoint'});
      return {...oldResearch(),observation:{status:'blocked'},videoNotes:[]};
    }
    received.push(input);
    if(++attempts===1){
      input.saveResearchCheckpoint({query:'private-checkpoint'});
      throw Error('short_video_plan_web_search');
    }
    return freshResearch(input.brief.seconds);
  };
  const {act,restart,renders}=await fixture(t,{modelContext:browserModel(),planner});
  await act('research',{brief:linkedBrief});
  const summary='开场保留小蓝尝辣的反应';
  const prior=await act('retryVideo',{summary,selected:[0],seconds:30});
  assert.equal(prior.originalResearch.summary,oldResearch().summary);
  assert.equal(prior.research.summary,summary);
  const failed=await act('refreshResearch',{summary,seconds:41},'failed');
  assert.equal(failed.error,'short_video_plan_web_search');
  assert.deepEqual(failed.research,prior.research);assert.deepEqual(failed.originalResearch,prior.originalResearch);
  assert.doesNotMatch(JSON.stringify(failed),/private-checkpoint/);
  await restart();
  const resumed=await act('resume');
  assert.equal(received.length,2);
  assert.equal(received[0].researchCheckpoint,undefined);
  assert.deepEqual(received[1].researchCheckpoint,{query:'private-checkpoint'});
  for(const input of received){
    assert.equal(input.refreshResearch.userRequirement,summary);assert.equal(input.brief.seconds,41);
    assert.equal(input.observeVideo,undefined);
  }
  assert.equal(renders.length,0);assert.deepEqual(resumed.research,freshResearch(41));
});

test('failed refreshResearch can be dismissed without changing the old result; a new brief detaches old evidence',async t=>{
  const planner=async input=>{
    if(input.refreshResearch||input.brief.topic==='新选题')throw Error('short_video_plan_web_empty');
    return oldResearch();
  };
  const {act}=await fixture(t,{planner});
  const prior=await act('research',{brief:linkedBrief});
  const failed=await act('refreshResearch',{summary:'新要求',seconds:17},'failed');
  assert.equal(failed.error,'short_video_plan_web_empty');
  const dismissed=await act('dismiss');
  assert.equal(dismissed.stage,'research');assert.deepEqual(dismissed.research,prior.research);
  assert.deepEqual(dismissed.originalResearch,prior.originalResearch);assert.deepEqual(dismissed.brief,prior.brief);
  await act('research',{brief:{...brief,topic:'新选题'}},'failed');
  const newBrief=await act('dismiss');
  assert.equal(newBrief.stage,'brief');assert.equal(newBrief.brief.topic,'新选题');
  assert.equal(newBrief.research,undefined);assert.equal(newBrief.originalResearch,undefined);
  await assert.rejects(act('refreshResearch',{summary:'新要求',seconds:17}),/short_video_invalid/);
});

test('refreshResearch rejects missing or invalid inputs and cannot supersede existing directions or a board',async t=>{
  const {act,plans,directions}=await fixture(t);
  const fields={summary:'新要求',seconds:21};
  await assert.rejects(act('refreshResearch',fields),/short_video_invalid/);
  await act('research',{brief});
  for(const bad of [{seconds:0},{seconds:301},{seconds:1.5},{summary:123},{summary:'a'.repeat(2401)}]){
    await assert.rejects(act('refreshResearch',{...fields,...bad}),/short_video_invalid/);
  }
  const group=await directions();
  await assert.rejects(act('refreshResearch',fields),/short_video_invalid/);
  await act('storyboard',{group:0,choice:group.choice,option:group.groups[0].options[group.choice]});
  await assert.rejects(act('refreshResearch',fields),/short_video_invalid/);
  assert.deepEqual(plans.map(p=>p.stage),['research','directions','storyboard']);
});

test('research and refreshResearch resume their own checkpoints after an interrupted worker',async t=>{
  const calls=[];
  const planner=async input=>{
    const key=input.refreshResearch?'refresh':'first';
    calls.push([key,input.researchCheckpoint?.phase]);
    if(!input.researchCheckpoint){
      input.onResearchProgress('核对资料');
      input.saveResearchCheckpoint({phase:key+'-checkpoint'});
      return new Promise((_,reject)=>input.signal.addEventListener('abort',()=>reject(input.signal.reason),{once:true}));
    }
    return input.refreshResearch?freshResearch(input.brief.seconds):oldResearch();
  };
  const {call,act,body,restart,state,renders}=await fixture(t,{planner});
  for(const refreshing of [false,true]){
    const action=refreshing?'refreshResearch':'research';
    const fields=refreshing?{summary:oldResearch().summary,seconds:25}:{brief:linkedBrief};
    await call('short-video-action',body(action,fields));
    assert.equal(state().job.refreshResearch,refreshing);
    assert.equal(state().job.label,'核对资料');
    assert.doesNotMatch(JSON.stringify(state()),/-checkpoint/);
    await restart();
    assert.equal(state().status,'paused');assert.equal(state().job.refreshResearch,refreshing);
    if(refreshing)assert.deepEqual(state().research,oldResearch());
    const resumed=await act('resume');
    assert.deepEqual(resumed.research,refreshing?freshResearch(25):oldResearch());
  }
  assert.deepEqual(calls,[['first',undefined],['first','first-checkpoint'],['refresh',undefined],['refresh','refresh-checkpoint']]);
  assert.equal(renders.length,0);
});

const researchRow=(changes={})=>({id:'search-1',kind:'search',title:'核对麻婆豆腐的做法',status:'running',...changes});

test('research plan publishes only bounded display fields without replacing the current activity',async t=>{
  const pending=Promise.withResolvers();
  let current;
  const planner=async input=>{
    current=input;
    input.onResearchProgress('查看食材资料');
    input.saveResearchCheckpoint({secret:'internal-checkpoint'});
    await pending.promise;
    return {...oldResearch(),researchPlan:{tasks:[researchRow({status:'done'})]}};
  };
  const {call,body,state,wait}=await fixture(t,{planner});
  await call('short-video-action',body('research',{brief}));
  const before=state();assert.equal(before.job.researchPlan,undefined);
  const row=researchRow({detail:' 查阅 https://private.invalid/a?token=private 和材料 ',query:'private-query',
    providerRef:'private-provider',url:'https://private.invalid',checkpoint:{secret:'private'}});
  const raw={tasks:[row,{...row,title:'重复'},researchRow({id:1}),researchRow({id:'bad-1',kind:'browser'}),
    researchRow({id:'bad-2',status:'unknown'}),researchRow({id:'https://private.invalid'}),null,
    researchRow({id:'t2',kind:'video',status:'reused',detail:{raw:'private'}})],
    conclusion:'已有证据 www.private.invalid/a',gaps:['尚未核对',null,{token:'private'},'xsec_token=private'],
    checkpoint:'private',model:'private'};
  current.onResearchPlan(raw);
  const first=state();
  assert.equal(first.revision,before.revision+1);
  assert.equal(first.job.label,'查看食材资料');
  assert.deepEqual(first.job.researchPlan,{tasks:[researchRow({detail:'查阅 和材料'}),
    researchRow({id:'t2',kind:'video',status:'reused'})],conclusion:'已有证据',gaps:['尚未核对']});
  assert.doesNotMatch(JSON.stringify(first.job),/private|https?:|www\.|checkpoint|token/i);
  row.title='意外修改';raw.gaps.push('新字段');
  current.onResearchPlan(null);current.onResearchPlan({tasks:[null]});current.onResearchPlan(first.job.researchPlan);
  current.onResearchProgress('查看食材资料');
  assert.equal(state().revision,first.revision);
  const kinds=['search','article','video','material','synthesis'],statuses=['pending','running','done','reused','skipped','failed'];
  current.onResearchPlan({tasks:Array.from({length:24},(_,i)=>researchRow({id:'任务-'+i,kind:kinds[i%5],
    status:statuses[i%6],title:'题'.repeat(500),detail:'文'.repeat(600)}))});
  current.onResearchProgress('整理最新资料');
  const bounded=state().job.researchPlan;
  assert.equal(bounded.tasks.length,20);assert.equal(bounded.tasks.at(-1).id,'任务-19');
  assert.equal(bounded.tasks[0].title.length,160);assert.equal(bounded.tasks[0].detail.length,360);
  assert.deepEqual([...new Set(bounded.tasks.map(v=>v.kind))],kinds);
  assert.deepEqual([...new Set(bounded.tasks.map(v=>v.status))],statuses);
  pending.resolve();
  const completed=await wait();
  assert.equal(completed.job,undefined);assert.equal(completed.research.researchPlan.tasks[0].status,'done');
  current.onResearchPlan(raw);assert.equal(state().revision,completed.revision);
});

test('refresh plan and checkpoint survive restart independently, with stale callbacks ignored',async t=>{
  const calls=[];
  const planner=async input=>{
    if(!input.refreshResearch)return oldResearch();
    calls.push(input);
    if(input.researchCheckpoint)return freshResearch(input.brief.seconds);
    input.onResearchPlan({tasks:[researchRow({status:'failed',detail:'资料暂不可用'})]});
    input.saveResearchCheckpoint({internal:'private-proof'});
    return new Promise((_,reject)=>input.signal.addEventListener('abort',()=>reject(input.signal.reason),{once:true}));
  };
  const {call,body,act,restart,state}=await fixture(t,{planner});
  await act('research',{brief});
  await call('short-video-action',body('refreshResearch',{summary:oldResearch().summary,seconds:23}));
  const running=state();
  assert.equal(running.job.refreshResearch,true);assert.equal(running.job.researchPlan.tasks[0].status,'failed');
  assert.deepEqual(running.research,oldResearch());
  await restart();
  const paused=state();
  assert.equal(paused.status,'paused');assert.deepEqual(paused.job.researchPlan,running.job.researchPlan);
  assert.doesNotMatch(JSON.stringify(paused),/private-proof/);
  calls[0].onResearchPlan({tasks:[researchRow()]});calls[0].onResearchProgress('过期消息');
  calls[0].saveResearchCheckpoint({internal:'stale'});
  assert.deepEqual(state(),paused);
  const resumed=await act('resume');
  assert.deepEqual(calls[1].researchCheckpoint,{internal:'private-proof'});
  assert.deepEqual(resumed.research,freshResearch(23));
});

test('late browser events and image callbacks cannot overwrite a retried research job',async t=>{
  const oldBrowser=Promise.withResolvers(),retryStarted=Promise.withResolvers();
  const ctx=browserModel(),attempts=[],observers=[];
  let pendingCapture;
  ctx.observeVideo=async input=>{
    observers.push(input);
    if(observers.length===1)return oldBrowser.promise;
    retryStarted.resolve();
    return new Promise((_,reject)=>input.signal.addEventListener('abort',()=>reject(input.signal.reason),{once:true}));
  };
  const planner=async input=>{
    attempts.push(input);
    const read=input.observeVideo({url:linkedBrief.url,signal:input.signal});
    if(attempts.length===1){
      pendingCapture=read.catch(()=>null);
      throw Error('short_video_plan_web_search');
    }
    input.onResearchPlan({tasks:[researchRow({title:'等待视频'})]});
    const result=await read;
    return {...oldResearch(),observation:result};
  };
  const {call,body,act,state,wait}=await fixture(t,{planner,modelContext:ctx});
  const failed=await act('research',{brief:linkedBrief},'failed');
  assert.equal(failed.job.canSkipVideo,false);assert.equal(observers[0].signal.aborted,true);
  await call('short-video-action',body('resume'));
  await retryStarted.promise;
  const current=state();assert.equal(current.job.canSkipVideo,true);
  attempts[0].onVideoProgress('旧任务');attempts[0].saveVideo({material:{text:'旧画面'}});
  attempts[0].onResearchPlan({tasks:[researchRow({title:'旧任务'})]});
  observers[0].onProgress('迟到的取帧');
  oldBrowser.resolve(captured());await pendingCapture;
  assert.deepEqual(state(),current);
  await call('short-video-action',body('skipVideo'));
  const complete=await wait();
  assert.equal(complete.research.observation.status,'skipped');
  attempts[1].onVideoProgress('迟到的进度');attempts[1].saveVideo({material:{text:'迟到的画面'}});
  assert.deepEqual(state(),complete);
});

test('ordinary chat reopens a 12-shot short video, reviews a paused frame and refines its proposal without media calls',async t=>{
  const audit=async()=>({warnings:['检查起点'],missing:[],cues:[],offset:0,sourceDuration:5});
  const {act,board,call,body,projectId,projects,ops,restart,state,hooks,plans,renders,cuts,scores,wait}=await fixture(t,{audit});
  hooks.shots=Array.from({length:12},(_,i)=>({title:'分镜'+(i+1),dialogue:'原声'+(i+1),seconds:i%2?2:3,prompt:'原稿'+(i+1)}));
  const initial=await board();
  await act('looks',{shots:initial.board.shots,allowGeneration:true});
  const looks=await act('confirm');
  await act('render',{shots:looks.board.shots,allowGeneration:true});
  const chatRef=()=>({revision:state().revision,version:state().currentVersion??null});
  const binding={focus:'work',projectId};
  async function message(input,ref=chatRef(),imageIds){
    const id=randomUUID();
    const receipt=await call('ask',{id,text:input,projectScoped:true,source:'web',expectedProject:projects.state(),imageIds,shortVideoRef:ref});
    assert.equal(receipt.shortVideoContext,undefined);
    assert.deepEqual(receipt.shortVideoRef,ref);
    return ops.finish(id,{status:'completed',binding,projectId,text:'讨论结果 '+input});
  }
  const pre=await message('先合成再看');
  assert.equal(pre.shortVideoContext.version,null);
  await act('lock',{index:0});
  await act('compose',{captions:true});
  const original=await act('export',{number:1});
  const originalDB=ops.list('short_video')[0];
  assert.equal(originalDB.versions[0].shotSeconds,undefined);
  const count=renders.length;
  await restart();
  const w=state(),v=w.versions[0];
  assert.equal(w.stage,'chat');assert.equal(v.seconds,30);
  assert.deepEqual(v.shotSeconds,[3,2,3,2,3,2,3,2,3,2,3,2]);
  const frame=await call('project-chat-image-upload',{projectId,filename:'暂停帧.png',stream:Readable.from([picture])});
  const photo=await call('project-chat-image-upload',{projectId,filename:'参考图.png',stream:Readable.from([picture])});
  const ref={...chatRef(),video:v.video,shotIndex:4,imageIndex:1,time:12.36};
  await assert.rejects(message('错误定位',{...ref,shotIndex:3},[photo.id,frame.id]),/short_video_feedback_invalid/);
  const first=await message('这张图和定妆照有什么差别',ref,[photo.id,frame.id]);
  assert.deepEqual(first.shortVideoContext.frame,{imageNumber:2,shotNumber:5,time:12.36,secondsIntoShot:2.36});
  assert.equal(first.shortVideoContext.shots[0].locked,true);
  assert.deepEqual(ops.list('short_video')[0],originalDB);
  assert.equal(first.shortVideoContext.editable,true);
  const next=await message('先缩短这个镜头');
  await assert.rejects(act('edit',{feedbackId:first.id}),/short_video_feedback_invalid/);
  await assert.rejects(act('edit',{feedbackId:next.id,request:'伪造输入'}),/short_video_feedback_invalid/);
  hooks.edit=({shots,feedback})=>{
    assert.equal(feedback.assistant,next.text);
    assert.equal(feedback.prior.length,1);assert.equal(feedback.prior[0].shotNumber,5);
    assert.equal(feedback.prior[0].reply,first.text);
    return {shots:shots.map((s,i)=>i===4?{...s,seconds:2}:s),summary:'缩短第 5 镜'};
  };
  const command=body('edit',{feedbackId:next.id,captions:true});
  await call('short-video-action',command);
  const planned=await wait();
  assert.equal(planned.proposal.shots[4].seconds,2);assert.equal(planned.board.shots[4].seconds,3);
  assert.equal(plans.at(-1).prior.request,next.input);
  const calls=plans.length;
  await call('short-video-action',command);
  assert.equal(calls,plans.length);
  await assert.rejects(act('edit',{feedbackId:next.id}),/short_video_changed/);
  const correction=await message('只保留原时长，不要动第 5 镜');
  assert.deepEqual(correction.shortVideoContext.proposal.changes,[{index:4,seconds:2}]);
  hooks.edit=({feedback,shots})=>{
    assert.equal(feedback.proposal.summary,'缩短第 5 镜');
    assert.equal(feedback.prior.length,0);
    return {shots,summary:'保留原时长'};
  };
  await act('edit',{feedbackId:correction.id,captions:true});
  await restart();
  assert.equal(state().proposal.summary,'保留原时长');
  assert.equal(state().board.shots[4].seconds,3);
  assert.deepEqual(state().versions,original.versions);
  assert.deepEqual(ops.list('short_video')[0].receipts,originalDB.receipts);
  assert.equal(cuts.length,1);assert.equal(renders.length,count);assert.equal(scores.length,0);
  await act('discard');
  await act('voice',{index:4,pitchRatio:1.08});
  const stale=await message('仅讨论',{...ref,revision:state().revision},[photo.id,frame.id]);
  assert.equal(stale.shortVideoContext.editable,false);
  await assert.rejects(act('edit',{feedbackId:stale.id}),/short_video_feedback_restore/);
  await act('compose',{captions:false});
  const old=await message('回看第 1 版',{...ref,revision:state().revision},[photo.id,frame.id]);
  assert.equal(old.shortVideoContext.currentVersion,2);assert.equal(old.shortVideoContext.editable,false);
  await assert.rejects(act('edit',{feedbackId:old.id}),/short_video_feedback_restore/);
  assert.equal(renders.length,count);
});

// Re-number only the old device in the durable row. The temporary files,
// project references and their original upload proofs stay untouched.
function remountedVideo(ops){
  const w=ops.list('short_video')[0];
  const before=w.dev;
  w.dev++;
  for(const asset of Object.values(w.assets)){
    const [dev,...rest]=asset.signature.split(':');
    assert.equal(Number(dev),before);
    asset.signature=[w.dev,...rest].join(':');
  }
  ops.put(w);
  return w;
}

test('short video remount: read an exported cut and its paused frame without writing, then persist on the next edit',async t=>{
  const opened=[];
  const documents={async open(command,options){opened.push({command,options});return {status:'dispatched'};}};
  const audit=async()=>({warnings:[],missing:[],cues:[],offset:0,sourceDuration:4});
  const f=await fixture(t,{realCut:true,audit,documents});
  const {projectId,projects,ops,call,body,act,restart,upload,hooks,renders,plans,scores}=f;
  const ffmpeg=(...args)=>execFileSync(process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg',
    ['-nostdin','-v','error',...args]);
  hooks.clip=ffmpeg('-f','lavfi','-i','color=red:s=160x256:r=24:d=4','-c:v','libx264',
    '-movflags','empty_moov+frag_keyframe','-f','mp4','pipe:1');
  hooks.shots=Array.from({length:12},(_,i)=>({title:'镜头'+i,dialogue:'对白'+i,seconds:i%2?2:3,prompt:'动作'+i}));
  const refs=[];
  for(const number of [1,3])refs.push({number,id:(await upload('参考'+number+'.png',picture)).reference.id});
  const initial=await f.board({...brief,refs});
  await act('looks',{shots:initial.board.shots,allowGeneration:true});
  const looks=await act('confirm');
  await act('render',{shots:looks.board.shots,allowGeneration:true});
  for(const number of [1,2]){
    await act('compose',{captions:false,music:false,fps:number===1?30:24});
    await act('export',{number});
  }
  const original=ops.list('short_video')[0];
  assert.equal(original.final,2);
  assert.equal(Object.keys(original.receipts).length,renders.length);
  assert.ok(renders.length>=12);
  const counts=[renders.length,plans.length,scores.length];
  const stale=remountedVideo(ops);
  await restart();
  const {workflow}=await call('short-video-state',{projectId});
  assert.equal(workflow.board.shots.length,12);
  const cut=workflow.versions[1];
  assert.equal(cut.seconds,30);
  const {readMedia}=await videoWeb(t,f);
  const [preview,mp4,csv]=await Promise.all([readMedia(cut.video,'bytes=4-7'),readMedia(cut.saved.mp4,'bytes=4-7'),readMedia(cut.saved.csv)]);
  for(const part of [preview,mp4]){
    assert.equal(part.status,206);
    assert.equal(await part.text(),'ftyp');
  }
  assert.equal(csv.status,200);
  assert.match(await csv.text(),/本地合成/);
  const file=await f.media(cut.video);
  assert.equal(file.version.dev,original.dev);
  const bytes=ffmpeg('-ss','12.36','-i',file.path,'-frames:v','1','-f','image2pipe','-c:v','png','pipe:1');
  const frame=await call('project-chat-image-upload',{projectId,filename:'暂停帧.png',stream:Readable.from([bytes])});
  const ref={revision:workflow.revision,version:2};
  for(const paused of [false,true]){
    const id=randomUUID();
    const shortVideoRef=paused?{...ref,video:cut.video,imageIndex:0,time:12.36,shotIndex:4}:ref;
    const reply=await call('ask',{id,projectScoped:true,source:'web',expectedProject:projects.state(),shortVideoRef,
      text:'是否保留原声？',...(paused?{imageIds:[frame.id]}:{})});
    assert.deepEqual(reply.shortVideoRef,shortVideoRef);
    const {shortVideoContext:context}=ops.finish(id,{status:'completed',projectId,binding:{focus:'work',projectId},text:'建议保留'});
    assert.equal(context.editable,true);
    assert.deepEqual(context.frame,paused?{imageNumber:1,shotNumber:5,time:12.36,secondsIntoShot:2.36}:undefined);
  }
  await call('short-video-action',body('revealExport',{number:2}));
  assert.equal(opened.length,1);
  assert.equal(opened[0].command.path,join(cut.saved.folder,'成片.mp4'));
  assert.equal(opened[0].options.reveal,true);
  assert.deepEqual(ops.list('short_video')[0],stale);
  // A failed write must roll back both the new action and any repaired binding.
  const edit=body('lock',{index:0});
  const put=ops.put.bind(ops);
  const fault=t.mock.method(ops,'put',record=>{
    if(record.kind==='short_video_action')throw Error('simulated_action_failure');
    return put(record);
  });
  await assert.rejects(call('short-video-action',edit),/simulated_action_failure/);
  fault.mock.restore();
  assert.deepEqual(ops.list('short_video')[0],stale);
  await call('short-video-action',edit);
  const updated=ops.list('short_video')[0];
  assert.equal(updated.board.shots[0].locked,true);
  assert.equal(updated.revision,original.revision+1);
  assert.equal(updated.dev,original.dev);
  for(const key of ['assets','versions','receipts','final','currentVersion'])assert.deepEqual(updated[key],original[key]);
  await restart();
  await assert.rejects(act('compose',{captions:false,music:false}),/short_video_no_change/);
  const next=await act('compose',{captions:true,music:false});
  assert.equal(next.currentVersion,3);
  assert.equal(next.final,2);
  assert.deepEqual(next.versions.slice(0,2),workflow.versions);
  assert.deepEqual(ops.list('short_video')[0].receipts,original.receipts);
  assert.deepEqual([renders.length,plans.length,scores.length],counts);
});

for(const saved of [true,false])test(`short video remount: refuse live and interrupted reservations ${saved?'with':'before'} a receipt`,async t=>{
  const {board,upload,ops,hooks,renders,body,call,state,media,restart}=await fixture(t);
  const id=(await upload('角色.png',picture)).reference.id;
  const w=await board({...brief,refs:[{number:1,id}]});
  const started=Promise.withResolvers();
  hooks.generate=async input=>{
    if(saved)input.onReceipt({id:'reserved',phase:'pending'});
    started.resolve();
    await new Promise((_,reject)=>input.signal.addEventListener('abort',()=>reject(input.signal.reason),{once:true}));
  };
  await call('short-video-action',body('looks',{shots:w.board.shots,allowGeneration:true}));
  await started.promise;
  assert.equal(state().status,'running');
  const stale=remountedVideo(ops);
  assert.ok(stale.job.outputId);
  const refused=/project_directory_unavailable|short_video_busy/;
  await assert.rejects(media(id),refused);
  await assert.rejects(call('short-video-action',body('pause')),refused);
  assert.deepEqual(ops.list('short_video')[0],stale);
  await restart();
  const pending=ops.list('short_video')[0];
  assert.equal(pending.status,saved?'paused':'unconfirmed');
  assert.equal(pending.dev,stale.dev);
  assert.deepEqual(pending.job,stale.job);
  assert.deepEqual(pending.assets,stale.assets);
  await assert.rejects(media(id),refused);
  await assert.rejects(call('short-video-action',body('resume',{allowGeneration:true})),refused);
  assert.deepEqual(ops.list('short_video')[0],pending);
  assert.equal(renders.length,1);
});

async function savedMedia(t,count=1){
  const f=await fixture(t);
  const refs=[];
  for(const number of [1,3])refs.push({number,id:(await f.upload('图片'+number+'.png',picture)).reference.id});
  await f.board({...brief,refs});
  const w=f.ops.list('short_video')[0],lib=materialLibrary(f.projects,w);
  for(let i=0;i<count;i++){
    const id='clip-'+i,path=lib.newFile(id,'.mp4');
    writeFileSync(path,clip,{flag:'wx'});
    lib.record(path,'video/mp4',id);
  }
  w.stage='chat';
  f.ops.put(w);
  const stale=remountedVideo(f.ops),id=refs[0].id;
  const ask={id:randomUUID(),source:'web',expectedProject:f.projects.state(),projectScoped:true,
    text:'这个镜头如何修改？',shortVideoRef:{revision:w.revision,version:null}};
  return {...f,stale,id,ask,path:w.assets['clip-0'].path};
}

test('short video remount: 54 files share one async scan, including uploads, without caching upload authority',async t=>{
  const {ops,media,call,ask,id,path,stale,projects,restart}=await savedMedia(t,52);
  const handle=await open(path,'r'),proto=Object.getPrototypeOf(handle);
  await handle.close();
  const reads=t.mock.method(proto,'read');
  const [reply]=await Promise.all([call('ask',ask),media(id),media('clip-51'),media('clip-0')]);
  assert.deepEqual(reply.shortVideoRef,ask.shortVideoRef);
  assert.equal(reads.mock.callCount(),54);
  for(let i=0;i<10;i++)await media('clip-'+i);
  assert.equal(reads.mock.callCount(),54);
  const actionId=projects.store.reference(id).source.actionId;
  const update=ops.db.prepare('UPDATE opennova_project_command SET body=? WHERE id=?');
  const saved=ops.db.prepare('SELECT body FROM opennova_project_command WHERE id=?').get(actionId).body;
  for(const mutate of [r=>r.source.slot='chat',r=>r.source.sha256='0'.repeat(64),r=>r.projectId='other',r=>r.version.ino++]){
    const receipt=JSON.parse(saved);
    mutate(receipt);
    update.run(JSON.stringify(receipt),actionId);
    await assert.rejects(media('clip-0'),/project_asset_changed/);
  }
  update.run(saved,actionId);
  await media('clip-0');
  assert.equal(reads.mock.callCount(),54);
  await restart();
  await media('clip-0');
  assert.equal(reads.mock.callCount(),108);
  ops.db.prepare('DELETE FROM opennova_project_reference WHERE id=?').run(id);
  await assert.rejects(media('clip-0'),/project_asset_changed/);
  assert.deepEqual(ops.list('short_video')[0],stale);
});

test('short video remount: a stale directory or even one bad unrelated file blocks the entire recovery',async t=>{
  const {ops,stale,media,id,call,body,ask,path}=await savedMedia(t);
  await media(id);
  for(const mutate of [w=>w.ino++,w=>w.birthtimeMs++,w=>w.workspace+='/.',w=>delete w.dev,w=>w.assets={}]){
    const row=structuredClone(stale);
    mutate(row);
    ops.put(row);
    await assert.rejects(media(id),/project_directory_unavailable/);
    assert.deepEqual(ops.list('short_video')[0],row);
  }
  for(const mutate of [a=>a.sha256='f'.repeat(64),a=>delete a.sha256,a=>a.size++,a=>a.signature+='0',
    a=>a.signature=a.signature.replace(/^\d+:/,'0:'),a=>a.path=path.replace('/media/','/media/../media/'),
    a=>a.path=stale.assets[id].path,a=>a.id='other',a=>a.upload=true]){
    const row=structuredClone(stale);
    mutate(row.assets['clip-0']);
    ops.put(row);
    await assert.rejects(media(id),/project_asset_changed/);
    assert.deepEqual(ops.list('short_video')[0],row);
  }
  ops.put(stale);
  await media(id);
  renameSync(path,path+'.bak');
  await assert.rejects(media(id),/project_asset_changed/);
  symlinkSync(path+'.bak',path);
  await assert.rejects(media(id),/project_asset_changed/);
  rmSync(path);
  writeFileSync(path,clip,{flag:'wx'});
  await assert.rejects(media(id),/project_asset_changed/);
  await assert.rejects(call('ask',ask),/project_asset_changed/);
  await assert.rejects(call('short-video-action',body('lock',{index:0})),/project_asset_changed/);
  assert.deepEqual(ops.list('short_video')[0],stale);
});

test('short video remount: check the whole set again if a file changes while another file is being hashed',async t=>{
  const {ops,stale,media,id,path}=await savedMedia(t,2);
  const handle=await open(path,'r'),proto=Object.getPrototypeOf(handle),read=proto.read;
  await handle.close();
  let count=0;
  t.mock.method(proto,'read',function(...args){
    if(++count===4)writeFileSync(path,Buffer.alloc(clip.length));
    return read.apply(this,args);
  });
  await assert.rejects(media(id),/project_asset_changed/);
  assert.equal(count,4);
  await assert.rejects(media(id),/project_asset_changed/);
  assert.deepEqual(ops.list('short_video')[0],stale);
});

test('short video remount: repeat admission if an ordinary request claims the same id during the first scan',async t=>{
  const {ops,stale,call,ask}=await savedMedia(t);
  const review=call('ask',ask);
  const plain=await call('ask',{...ask,shortVideoRef:undefined});
  assert.equal(plain.shortVideoRef,undefined);
  await assert.rejects(review,/request_conflict/);
  assert.equal(ops.request(ask.id).shortVideoRef,undefined);
  assert.deepEqual(ops.list('short_video')[0],stale);
});

test('short video remount: do not dispatch on the old project if selection changes during the scan',async t=>{
  const {ops,stale,call,body,ask,create,renders}=await savedMedia(t);
  const edit=call('short-video-action',body('lock',{index:0}));
  const review=call('ask',ask);
  await create();
  await assert.rejects(edit,/project_state_changed/);
  await assert.rejects(review,/project_state_changed/);
  assert.throws(()=>ops.request(ask.id),/unknown_id/);
  assert.deepEqual(ops.list('short_video')[0],stale);
  assert.equal(renders.length,0);
});

test('short video remount: a concurrent edit with the same id commits once, a different stale edit cannot overwrite it',async t=>{
  const {ops,stale,call,body}=await savedMedia(t);
  const edit=body('lock',{index:0});
  const outcomes=await Promise.allSettled([edit,edit,body('lock',{index:1})].map(b=>call('short-video-action',b)));
  assert.deepEqual(outcomes.map(r=>r.status),['fulfilled','fulfilled','rejected']);
  assert.equal(outcomes[2].reason.message,'short_video_changed');
  const current=ops.list('short_video')[0];
  assert.equal(current.revision,stale.revision+1);
  assert.equal(current.board.shots[0].locked,true);
  assert.ok(!current.board.shots[1].locked);
});

test('short video remount: a malformed row cannot write its recovered state or interrupted job to a different record',async t=>{
  const {ops,stale,id,call,body,media,restart}=await savedMedia(t);
  const edit=body('lock',{index:0}),target={kind:'short_video_action',id:randomUUID(),fingerprint:'existing'};
  ops.put(target);
  const corrupt=patch=>ops.db.prepare('UPDATE records SET body=? WHERE id=?').run(JSON.stringify({...stale,...patch}),stale.id);
  for(const patch of [{id:target.id},{kind:target.kind},{projectId:'wrong-project'}]){
    corrupt(patch);
    await assert.rejects(media(id),/short_video_changed/);
    await assert.rejects(call('short-video-action',edit),/short_video_changed/);
  }
  corrupt({id:target.id,status:'running',job:{kind:'shots',outputId:'reserved'}});
  await restart();
  const saved=ops.db.prepare('SELECT body FROM records WHERE id=?').get(target.id);
  assert.deepEqual(JSON.parse(saved.body),target);
});

test('short video remount: shutdown cancels a pending scan before any action commits',async t=>{
  const {ops,stale,call,body,media,id,restart}=await savedMedia(t);
  const edit=body('lock',{index:0});
  const aborted=assert.rejects(call('short-video-action',edit),{name:'AbortError'});
  await restart();
  await aborted;
  assert.deepEqual(ops.list('short_video')[0],stale);
  await media(id);
  assert.deepEqual(ops.list('short_video')[0],stale);
});

// Build 26.1227.94, reconstructed from the reported timings and labels only.
// No installed database, task ID, prompt dump, account or actual recording.
async function mapo94(t,{real=false,inspectText,compareFrames,reviewMedia,visualContext}={}){
  const {hasOverlayRequest}=await import('../projects/short-video-script.mjs');
  const {existsSync}=await import('node:fs');
  const f=await fixture(t,{realCut:real,inspectText,compareFrames,reviewMedia,visualContext});
  const {ops,projects,hooks,upload,act}=f;
  const ffmpeg=(...args)=>execFileSync(process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg',
    ['-nostdin','-v','error',...args]);
  const conflicted=[1,3,4,5,6,7,8,12];
  const time=[3,2,3,3,3,2,3,3,2,2,2,2];
  const label=n=>n===8?'少量补入第三份':n===4?'加入调料':'演示步骤';
  hooks.shots=time.map((seconds,i)=>({seconds,title:'分镜 '+(i+1),dialogue:label(i+1),
    prompt:'拍摄锅中豆腐，推近。'+(conflicted.includes(i+1)?'屏幕下方叠加教学字幕「'+label(i+1)+'」。禁止生成字幕。':'')}));
  const refs=[];
  const image=real?ffmpeg('-f','lavfi','-i','color=green:s=96x96','-frames:v','1','-f','image2pipe','-c:v','png','pipe:1'):picture;
  for(const number of [1,2])refs.push({number,id:(await upload('参考'+number+'.png',image)).reference.id});
  await f.board({...brief,topic:'麻婆豆腐',seconds:30,refs});
  const w=ops.list('short_video')[0],lib=materialLibrary(projects,w);
  const font='/System/Library/Fonts/STHeiti Light.ttc';
  const draw=(n,y)=>{
    const characters=existsSync(font)?"fontfile='"+font+"':text='"+label(n)+"'":"text='Seasoning "+n+"'";
    return 'drawtext='+characters+":x=(w-text_w)/2:y="+y+":fontsize=22:fontcolor=white:borderw=2:bordercolor=black"+
      (n===8?":enable='gte(t,2)*lt(t,2.667)'":'');
  };
  const source=(n,still=false)=>{
    const id=randomUUID(),path=lib.newFile(id,still?'.png':'.mp4');
    if(!real)writeFileSync(path,still?picture:Buffer.concat([clip,Buffer.from([n])]));
    else{
      const filter=still?(n===8?draw(4,365):'null'):[4,8].includes(n)?[draw(n,315),draw(n,374)].join(','):'null';
      ffmpeg('-f','lavfi','-i','color=0x916e34:s=288x512:r=24:d=3',
        ...(still?[]:['-f','lavfi','-i','sine=frequency=460:duration=3']),
        '-vf',filter,'-threads','1',...(still?['-frames:v','1']:['-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac']),path);
    }
    return lib.record(path,still?'image/png':'video/mp4',id);
  };
  const plain=source(0),clean=source(0,true),marked=source(8,true);
  w.board.shots=hooks.shots.map((row,i)=>{
    const media=[3,7].includes(i)?source(i+1):plain;
    w.receipts[media]={requestId:media,video:{taskId:'archived-'+media},artifact:{sha256:w.assets[media].sha256}};
    return {...row,offset:0,method:'h3',media,locked:false,keyframe:{image:i===7?marked:clean,locked:false,history:[],source:'generated'}};
  });
  w.board.looks.scene.image=clean;
  w.board.looks.role1.image=refs[1].id;
  w.stage='chat';w.fps=24;w.captions=false;
  ops.put(w);
  assert.deepEqual(w.board.shots.flatMap((s,i)=>hasOverlayRequest(s.prompt)?[i+1]:[]),conflicted);
  const one=await act('compose',{captions:false});
  assert.equal(one.versions[0].seconds,30);
  const row=ops.list('short_video')[0],library=materialLibrary(projects,row);
  // Reproduce independent version IDs with the same encoded bytes.
  const v=row.versions[0],copy=readFileSync(library.get(v.video).path);
  for(const number of [2,3,4]){
    const path=library.newFile(randomUUID(),'.mp4');
    writeFileSync(path,copy);
    row.versions.push({...structuredClone(v),number,video:library.record(path,'video/mp4'),request:'调整重复字幕'});
  }
  // The first historical mix was different.
  const first=library.newFile(randomUUID(),'.mp4');
  if(real)ffmpeg('-i',library.get(v.video).path,'-c','copy','-metadata','title=version1',first);
  else writeFileSync(first,Buffer.concat([copy,Buffer.from('v1')]));
  v.video=library.record(first,'video/mp4');
  row.currentVersion=4;
  ops.put(row);
  await act('export',{number:2});
  await f.restart();
  return {...f,previous:ops.list('short_video')[0],marked,clean};
}

test('26.1227.94: reviewed repair of a 30s legacy cut protects source audio, references, scope and four historic versions',async t=>{
  // Render the real synthetic MP4s and review their actual JPEG sheets. Only
  // the reader is simulated, using known ground truth from the generated clip.
  const {reviewVisualMedia}=await import('../images/visual-review.mjs');
  const visualContext={models:{activeRef:()=>({id:'chatgpt',model:'gpt-6.3-astra'})}};
  const subjects=new Map(),seen=[];
  const reviewMedia=async input=>{
    const {kind,asset,start,end,refs=[],brief}=input;
    const subject=subjects.get(asset.id);
    const proof=kind==='repair';
    const partial=proof&&brief.includes('保留未选区域');
    const frames=kind==='frame'&&subject===8;
    const stacked=kind==='shot'&&(subject===4||subject===8&&start<2.667&&end>2);
    const visible=frames||stacked||partial;
    const regions=stacked?[.59375,.71094].map(y=>({x:.15,y,w:.7,h:.083,start:subject===8?2:0,end:subject===8?2.667:3})):[];
    const reply={status:frames||stacked?'failed':'passed',reason:stacked?'同一画面出现重复两行。':frames?'有标题。':'画面符合要求。',
      issues:[],suggestion:'',embeddedText:visible?'present':'clear',embeddedKinds:visible?['teaching']:[],duplicates:!!stacked,
      texts:visible?[frames||subject===4?'加入调料':'少量补入第三份']:[],physicalText:false,missing:[],regions,
      ...(kind==='shot'&&!stacked?{cells:[]}:{}),
      ...(proof?{beforePresent:true,resolved:true,preserved:true}:{})};
    return reviewVisualMedia({...input,readNative:async({bytes,referenceImages})=>{
      seen.push({kind,start,end,prior:refs[0]?.id,jpeg:bytes[0]===255&&bytes[1]===216,
        paired:referenceImages?.length===1&&referenceImages[0].bytes[0]===255});
      return {status:'read',content:JSON.stringify(reply)};
    }});
  };
  const {act,state,projects,ops,previous,projectId,call,plans,renders,media,restart,marked}=await mapo94(t,
    {real:true,inspectText:null,reviewMedia,visualContext});
  subjects.set(marked,8);
  for(const n of [4,8])subjects.set(previous.board.shots[n-1].media,n);
  assert.equal(seen.length,0);
  await act('visualAuto',{enabled:true,allowAnalysis:true});
  assert.deepEqual(state().duplicates,[{number:3,sameAs:2},{number:4,sameAs:2}]);
  assert.equal(state().currentVersion,4);assert.equal(state().final,2);
  await assert.rejects(act('compose',{captions:false,music:false}),/short_video_no_change/);
  const four=await act('edit',{request:'第4镜的调料字幕重复了'});
  const [a]=four.proposal.repair.tasks;
  assert.deepEqual([a.index,a.from,a.to,a.frame,a.source,a.method],[3,8,11,'clear','present','local']);
  assert.ok(a.regions.length>=2);
  await act('discard');
  const id=randomUUID(),expectedProject=projects.state(),ref={version:4,revision:state().revision};
  await call('ask',{id,projectScoped:true,source:'web',expectedProject,shortVideoRef:ref,text:'第22秒 “少量补入第三份” 字幕重复了，帮我修复'});
  ops.finish(id,{status:'completed',projectId,binding:{projectId,focus:'work'},text:'建议重新生成整条视频。'});
  assert.equal(state().proposal,undefined);assert.equal(renders.length,0);
  const count=plans.length;
  const w=await act('edit',{feedbackId:id,captions:false});
  const task=w.proposal.repair.tasks[0],repairId=w.proposal.repair.id;
  assert.deepEqual([task.index,task.start,task.end,task.from,task.to,task.method],[7,19,22,21,22,'local']);
  assert.equal(task.frame,'present');assert.equal(task.source,'present');
  assert.ok(task.regions.length>=2);
  assert.ok(task.regions.every(r=>r.start>=2&&r.end<=2.81));
  assert.deepEqual(task.post,[]);
  assert.deepEqual(task.boundaries.map(n=>[n.index,n.from,n.source]),[[8,22,'clear']]);
  assert.equal(w.proposal.repair.reused.length,11);
  assert.equal(plans.length,count);assert.equal(renders.length,0);
  assert.deepEqual(ops.list('short_video')[0].board,previous.board);
  await assert.rejects(act('compose',{allowGeneration:true}),/short_video_confirmation/);
  await assert.rejects(act('compose',{repairId}),/short_video_confirmation/);
  const repairRegions=[{index:7,keep:[0,1]}];
  await assert.rejects(act('compose',{repairId,repairRegions,captions:true}),/short_video_repair_scope/);
  const approved=await act('compose',{repairId,repairRegions,captions:false,music:false});
  assert.equal(approved.currentVersion,5);assert.equal(approved.final,2);
  assert.equal(approved.versions[4].seconds,30);
  const check=approved.versions[4].verification;
  assert.equal(check.base,4);assert.equal(check.tasks.length,1);
  const [result]=check.tasks;
  assert.equal(result.index,7);
  assert.equal(result.applied,true);
  assert.ok(result.frames.some(f=>f.time===22&&f.edge&&f.changed===false),JSON.stringify(result.frames));
  assert.ok(result.frames.some(f=>f.time>=21&&f.time<21.67&&f.changed===true));
  assert.equal(check.status,'cleared',JSON.stringify(result));
  assert.equal(result.visualReview.beforePresent,true);
  assert.equal(result.visualReview.embeddedText,'clear');
  assert.ok(seen.every(item=>item.jpeg));
  assert.deepEqual(seen.filter(item=>item.kind==='repair'),[
    {kind:'repair',start:21,end:22,prior:previous.versions[3].video,jpeg:true,paired:true}]);
  const after=ops.list('short_video')[0];
  assert.ok(['spatial','temporal'].includes(after.versions[4].decisions[7].repair));
  assert.deepEqual(after.versions[4].decisions.map(d=>d.voice),previous.versions[3].decisions.map(d=>d.voice));
  t.diagnostic(JSON.stringify({base:check.base,version:approved.currentVersion,final:approved.final,
    status:check.status,shot:result.index+1,action:after.versions[4].decisions[7].repair,
    frames:result.frames.map(f=>[f.time,f.changed])}));
  assert.deepEqual(after.versions.slice(0,4),previous.versions);
  assert.deepEqual(after.receipts,previous.receipts);
  for(const [key,value] of Object.entries(previous.assets))assert.deepEqual(after.assets[key],value);
  for(const [i,old] of previous.board.shots.entries()){
    const s=after.board.shots[i];
    if(i!==7)assert.deepEqual(s,old);
    else assert.deepEqual({...s,textRepair:undefined},{...old,textRepair:undefined});
  }
  const audio=async v=>execFileSync(join(process.env.OPENNOVA_BIN_DIR??'','ffmpeg'),['-v','error','-i',(await media(v.video)).path,
    '-map','0:a:0','-c','copy','-f','hash','-']);
  assert.deepEqual(await audio(after.versions[4]),await audio(previous.versions[3]));
  await restart();assert.equal(state().currentVersion,5);assert.equal(state().final,2);
  assert.equal(renders.length,0);
  const restored=await act('restore',{number:4});
  assert.equal(restored.currentVersion,4);assert.equal(restored.final,2);
  assert.ok((await media(restored.versions[1].saved.mp4)).size);
  // Retain one of the duplicate physical lines instead of removing both.
  const single=await act('edit',{request:'第22秒字幕重复，去掉其中一行'});
  const proposal=single.proposal.repair;
  const partial=await act('compose',{repairId:proposal.id,repairRegions:[{index:7,keep:[0]}]});
  assert.equal(partial.currentVersion,6);assert.equal(partial.final,2);
  const oneLine=partial.versions.at(-1).verification;
  t.diagnostic(JSON.stringify({version:6,status:oneLine.status,
    frames:oneLine.tasks[0].frames.map(f=>[f.time,f.changed])}));
  assert.equal(oneLine.status,'cleared',JSON.stringify(oneLine));
  assert.equal(oneLine.tasks[0].visualReview.embeddedText,'present');
  assert.equal(oneLine.tasks[0].visualReview.duplicates,false);
  assert.ok(oneLine.tasks[0].frames.some(f=>f.time>=21&&f.time<21.67&&f.changed));
  assert.ok(oneLine.tasks[0].frames.some(f=>f.time===22&&!f.changed));
  // Verify the chosen rectangles against the actual encoded pictures, independently
  // of the simulated model. The known fixture coordinates are never used to
  // infer whether the source contains words.
  const pictureAt=async version=>execFileSync(join(process.env.OPENNOVA_BIN_DIR??'','ffmpeg'),[
    '-v','error','-ss','21.25','-i',(await media(version.video)).path,'-map','0:V:0','-frames:v','1','-pix_fmt','gray','-f','rawvideo','-']);
  const [original,both,one]=await Promise.all([previous.versions[3],after.versions[4],ops.list('short_video')[0].versions[5]].map(pictureAt));
  const differences=bytes=>[.59375,.71094].map(y=>{
    let changed=0;
    for(let i=Math.floor(y*1280)*720;i<Math.floor((y+.083)*1280)*720;i++)
      if(Math.abs(bytes[i]-original[i])>32)changed++;
    return changed;
  });
  const [first,second]=differences(both),[selected,retained]=differences(one);
  assert.ok(first>150&&second>150&&selected>150&&retained<second*.05,
    JSON.stringify({first,second,selected,retained}));
  assert.deepEqual(await audio(ops.list('short_video')[0].versions[5]),await audio(previous.versions[3]));
  assert.equal(renders.length,0);
});

const repeatedRegion={x:.15,y:.7,w:.7,h:.08};
const mockCheck=changed=>async({samples})=>({results:samples.map(()=>({changed}))});
const target8={index:7,from:21,to:21.67,request:'少量补入第三份字幕重复，去掉多余字'};
const cues8=rows=>Array.from({length:12},(_,i)=>i===7?rows:null);
const stepCue={kind:'teaching',text:'少量补入第三份',start:2,end:2.67,position:'middle',enabled:true};

test('26.1227.94: ambiguous requests and disabled tracks never silently generate or make another identical cut',async t=>{
  const {act,cuts,hooks,renders,ops,previous,state}=await mapo94(t);
  const bad=await act('edit',{request:'去掉上面那行字幕'});
  assert.ok(bad.proposal.repair.blocked);
  await assert.rejects(act('compose',{repairId:bad.proposal.repair.id,allowGeneration:true}),/short_video_no_change/);
  const p=await act('planRepair',{...target8,strategy:'post'});
  assert.match(p.proposal.repair.tasks[0].reason,/没有对应/);
  await assert.rejects(act('compose',{repairId:p.proposal.repair.id}),/short_video_no_change/);
  await act('discard');
  const boundary=await act('edit',{request:'22.000 秒的字幕重复了'});
  const [at]=boundary.proposal.repair.tasks;
  assert.equal(at.index,8);assert.equal(at.from,22);assert.ok(at.reason);
  assert.deepEqual(at.boundaries.map(b=>b.index),[7]);
  await act('discard');
  await assert.rejects(act('compose',{overlays:cues8([{...stepCue,enabled:false}])}),/short_video_no_change/);
  await assert.rejects(act('compose',{overlays:cues8([{...stepCue,end:3.5}])}),/short_video_invalid/);
  assert.equal(cuts.length,1);
  hooks.cutBytes=clip;
  const result=await act('compose',{quality:1080});
  assert.deepEqual(result.lastCheck,{status:'duplicate',base:4,sameAs:2});
  assert.equal(result.currentVersion,4);assert.equal(state().final,2);
  assert.deepEqual(ops.list('short_video')[0].versions,previous.versions);
  assert.deepEqual(ops.list('short_video')[0].assets,previous.assets);
  assert.throws(()=>readFileSync(cuts.at(-1).output),/ENOENT/);
  assert.equal(renders.length,0);
});

for(const changed of [false,null])test('26.1227.94: local post edit avoids generation, unverifiable frames do not pass ('+changed+')',async t=>{
  const {act,renders,ops,previous}=await mapo94(t,{compareFrames:mockCheck(changed)});
  const title={...stepCue,kind:'title',text:'麻婆豆腐',position:'top',start:0,end:3};
  const base=await act('compose',{overlays:cues8([stepCue,title])});
  assert.equal(base.currentVersion,5);
  const preview=await act('edit',{request:'去掉第8镜的教学字幕，保留标题'});
  const repair=preview.proposal.repair;
  assert.equal(repair.tasks[0].method,'post');assert.equal(repair.blocked,false);
  const result=await act('compose',{repairId:repair.id});
  const shot=result.board.shots[7];
  assert.equal(shot.media,previous.board.shots[7].media);
  assert.deepEqual(shot.overlays.find(r=>r.kind==='title'),title);
  assert.equal(shot.overlays.find(r=>r.kind==='teaching').enabled,false);
  const proof=result.versions.at(-1).verification;
  assert.equal(proof.status,changed===false?'unresolved':'review');
  assert.equal(proof.tasks[0].status,changed===false?'unchanged':'review');
  assert.deepEqual(ops.list('short_video')[0].receipts,previous.receipts);
  assert.equal(renders.length,0);
});

for(const status of ['unknown','present'])test('26.1227.94: stop before unsafe frame reuse and double burn on legacy footage ('+status+')',async t=>{
  const inspectText=async()=>({status,regions:status==='unknown'?[]:[repeatedRegion]});
  const {act,scores,renders,cuts,state}=await mapo94(t,{inspectText});
  const held=await act('compose',{overlays:cues8([stepCue]),allowGeneration:true,music:true});
  assert.deepEqual(held.lastCheck,{status:'inspect',indices:[7]});
  assert.equal(cuts.length,1);assert.equal(scores.length,0);
  await assert.rejects(act('compose',{allowGeneration:true}),/short_video_inspection_required/);
  assert.equal(scores.length,0);
  await act('textMode',{index:7,mode:'embedded'});
  assert.equal(state().lastCheck,undefined);
  await act('restore',{number:4});
  const blocked=await act('redo',{index:7,request:'不要画字幕',allowGeneration:true},'failed');
  assert.equal(blocked.error,status==='unknown'?'short_video_frame_unknown':'short_video_frame_text');
  await assert.rejects(act('resume',{allowGeneration:true}),/short_video_frame_/);
  assert.equal(renders.length,0);
  await act('dismiss');
  await act('frameDrop',{index:7});
  assert.equal(state().board.shots[7].keyframe,undefined);
  assert.equal(state().versions.length,4);
});

test('26.1227.94: plan a single redone shot, replace the marked frame, require approval and check returned proof',async t=>{
  let bad;
  const inspectText=async({asset})=>({status:asset.id===bad?'present':'clear',regions:[]});
  const {act,renders,hooks,ops,previous,marked,media}=await mapo94(t,{inspectText,compareFrames:mockCheck(false)});
  bad=marked;
  const preview=await act('planRepair',{...target8,strategy:'redo'});
  const plan=preview.proposal.repair;
  assert.equal(plan.tasks[0].replaceFrame,true);
  assert.deepEqual(preview.proposal.changed,[7]);
  assert.equal(plan.reused.length,11);
  await assert.rejects(act('compose',{repairId:plan.id}),/short_video_confirmation/);
  await assert.rejects(act('compose',{allowGeneration:true,repairId:'stale'}),/short_video_confirmation/);
  assert.equal(renders.length,0);
  const ok=await act('compose',{allowGeneration:true,repairId:plan.id});
  assert.equal(ok.currentVersion,5);
  assert.equal(renders.length,1);
  assert.ok(!renders[0].references.includes((await media(marked)).path));
  assert.doesNotMatch(renders[0].prompt,/叠加教学字幕/);
  assert.equal(ok.versions.at(-1).verification.status,'unresolved');
  assert.deepEqual(ok.board.shots.map(s=>s.media).filter((id,i)=>id!==previous.board.shots[i].media),[renders[0].requestId]);
  assert.ok(ops.list('short_video')[0].receipts[renders[0].requestId].artifact.sha256);
  await act('restore',{number:4});
  hooks.prove=r=>({...r,video:{taskId:'task-'+renders[0].requestId}});
  const retry=await act('planRepair',{...target8,strategy:'redo'});
  const rejected=await act('compose',{allowGeneration:true,repairId:retry.proposal.repair.id},'failed');
  assert.equal(rejected.error,'short_video_repair_receipt');
  await assert.rejects(act('resume',{allowGeneration:true}),/short_video_repair_receipt/);
  const back=await act('dismiss');
  assert.equal(back.board.shots[7].media,previous.board.shots[7].media);
  assert.equal(back.currentVersion,4);assert.equal(back.versions.length,5);
  assert.equal(renders.length,2);
});

test('26.1227.94: confirmed pickup preserves the main shot, requires fresh media and survives a restart',async t=>{
  const {act,renders,hooks,restart,state,previous}=await mapo94(t,{compareFrames:mockCheck(null)});
  const ffmpeg=join(process.env.OPENNOVA_BIN_DIR??'','ffmpeg');
  hooks.clip=execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=red:s=160x256:r=24:d=4','-c:v','libx264',
    '-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  const p=await act('planRepair',{...target8,strategy:'pickup'});
  const repairId=p.proposal.repair.id;
  await assert.rejects(act('confirmPickups',{indices:[7],repairId}),/short_video_confirmation/);
  await assert.rejects(act('confirmPickups',{indices:[8],repairId,allowGeneration:true}),/short_video_invalid/);
  assert.equal(renders.length,0);
  const shot=await act('confirmPickups',{indices:[7],repairId,allowGeneration:true});
  assert.equal(shot.pendingRepair.id,repairId);
  assert.equal(shot.board.shots[7].insert.at,2);assert.equal(shot.board.shots[7].insert.duration,.67);
  assert.equal(shot.board.shots[7].media,previous.board.shots[7].media);
  assert.doesNotMatch(renders[0].prompt,/叠加教学字幕/);
  await restart();
  assert.equal(state().pendingRepair.id,repairId);
  await assert.rejects(act('compose',{fps:30}),/short_video_repair_scope/);
  const v=await act('compose',{captions:false,music:false});
  assert.equal(v.currentVersion,5);assert.equal(v.versions[4].verification.status,'review');
  assert.equal(v.versions[4].verification.tasks[0].method,'pickup');
  assert.equal(renders.length,1);
});

test('26.1227.94: local review accepts only a subset of proposed bands, never client coordinates or adjacent shots',async t=>{
  const regions=[repeatedRegion,{...repeatedRegion,y:.82}];
  const inspectText=async()=>({status:'present',regions});
  const {act,renders,cuts}=await mapo94(t,{inspectText,compareFrames:mockCheck(true)});
  const w=await act('planRepair',{...target8,strategy:'local'});
  const repairId=w.proposal.repair.id;
  for(const row of [{index:8,keep:[1]},{index:7,keep:[]},{index:7,keep:[2]},{index:7,keep:[regions[1]]}]){
    await assert.rejects(act('compose',{repairId,repairRegions:[row]}),/short_video_invalid/);
  }
  const result=await act('compose',{repairId,repairRegions:[{index:7,keep:[1]}]});
  const expected=[{...regions[1],start:2,end:2.67}];
  assert.deepEqual(result.board.shots[7].textRepair.regions,expected);
  assert.deepEqual(cuts[1].shots[7].repairs,expected);
  assert.equal(cuts[1].shots[8].repairs,undefined);
  // Visual deltas without an encoder decision never amount to verified repair.
  assert.equal(result.versions.at(-1).verification.status,'review');
  assert.equal(renders.length,0);
});

test('26.1227.94: a previous physical-only classification cannot be turned into a repair band by local texture',async t=>{
  const inspectText=async()=>({status:'suspect',regions:[repeatedRegion]});
  const {act,ops,restart,renders}=await mapo94(t,{inspectText});
  const w=ops.list('short_video')[0];
  w.board.shots[7].audit={physicalText:true,embeddedText:'clear',visualChecked:true,offset:0,cues:[],warnings:[]};
  ops.put(w);
  await restart();
  const pending=await act('planRepair',{...target8,strategy:'local'});
  const plan=pending.proposal.repair;
  assert.equal(plan.blocked,true);
  assert.equal(plan.tasks[0].physical,true);
  assert.deepEqual(plan.tasks[0].regions,[]);
  await assert.rejects(act('compose',{repairId:plan.id}),/short_video_no_change/);
  assert.equal(renders.length,0);
});

for(const phase of ['image','video'])for(const risk of ['present','unknown'])
test('legacy queue resumes the frozen '+phase+' receipt before scanning a later '+risk+' frame',async t=>{
  let secondFrame,block=false;
  const order=[];
  const inspectText=async({asset})=>{
    if(block&&asset.id===secondFrame){order.push('second');return {status:risk};}
    return {status:'clear'};
  };
  const {act,board,renders,hooks,ops,restart,state}=await fixture(t,{plain:true,inspectText});
  let w=await board();
  await act('looks',{shots:w.board.shots,allowGeneration:true});
  await act('confirm');
  w=await act('frames',{indices:[1],allowGeneration:true});
  secondFrame=w.board.shots[1].keyframe.image;
  const ticket={phase,[phase]:{taskId:'test-only'}};
  hooks.generate=async input=>{
    if(!input.receipt){
      input.onReceipt(ticket);
      throw Error('short_video_media_pending');
    }
    order.push('poll');
  };
  await act('render',{shots:w.board.shots,allowGeneration:true},'paused');
  const before=renders.at(-1);
  const row=ops.list('short_video')[0];
  delete row.job.cleanPrompts;
  delete row.board.shots[1].keyframe.textStatus;
  // Also simulate the state saved by the previous build after a failed preflight.
  if(risk==='unknown')row.error='short_video_frame_unknown';
  ops.put(row);
  block=true;
  await restart();
  assert.equal(state().job.hasReceipt,true);
  await assert.rejects(act('dismiss'),/short_video_invalid/);
  await assert.rejects(act('resume'),/short_video_confirmation/);
  const failed=await act('resume',{allowGeneration:true},'failed');
  assert.deepEqual(order,['poll','second']);
  assert.equal(failed.error,risk==='unknown'?'short_video_frame_unknown':'short_video_frame_text');
  assert.equal(failed.job.position,1);
  assert.equal(failed.job.hasReceipt,false);
  assert.equal(failed.job.canDismiss,true);
  assert.equal(failed.board.shots[0].media,before.requestId);
  assert.equal(failed.board.shots[1].media,undefined);
  assert.equal(renders.at(-1).cleanPrompts,false);
  assert.equal(renders.at(-1).requestId,before.requestId);
  assert.deepEqual(renders.at(-1).receipt,ticket);
  assert.deepEqual(ops.list('short_video')[0].receipts[before.requestId],ticket);
  await assert.rejects(act('resume',{allowGeneration:true}),/short_video_frame_/);
  await act('dismiss');
  await act('frameDrop',{index:1});
  await restart();
  assert.equal(state().board.shots[0].media,before.requestId);
  block=false;hooks.generate=null;
  const done=await act('render',{shots:state().board.shots,allowGeneration:true});
  assert.equal(done.stage,'chat');
  assert.equal(renders.filter(r=>r.requestId===before.requestId).length,2);
  assert.equal(renders.at(-1).cleanPrompts,true);
});

test('a partial inpaint never authorizes a new burn over the remaining line',async t=>{
  let probes=0;
  const inspectText=async({asset})=>{
    if(asset.type.startsWith('image/'))return {status:'clear',regions:[]};
    probes++;
    return {status:'present',regions:[repeatedRegion,{...repeatedRegion,y:.82}]};
  };
  const {activeOverlays}=await import('../projects/short-video-overlays.mjs');
  const {act,restart,state,cuts,renders}=await mapo94(t,{inspectText,compareFrames:mockCheck(true)});
  const w=await act('planRepair',{...target8,strategy:'local'});
  await act('compose',{repairId:w.proposal.repair.id,repairRegions:[{index:7,keep:[1]}]});
  await restart();
  const before=probes;
  const result=await act('compose',{overlays:cues8([stepCue])});
  assert.ok(probes>before);
  assert.equal(result.currentVersion,5);
  assert.deepEqual(result.lastCheck,{status:'inspect',indices:[7]});
  assert.deepEqual(activeOverlays(result.board.shots[7],false),[]);
  assert.equal(cuts.length,2);
  await assert.rejects(act('compose',{}),/short_video_inspection_required/);
  await act('textMode',{index:7,mode:'embedded'});
  assert.equal(state().board.shots[7].textRepair.regions.length,1);
  assert.equal(renders.length,0);
});

test('26.1227.94: SRT-only edits and new covers reuse video assets across export, restart and restore',async t=>{
  const {act,state,previous,restart,media,ops,renders,scores}=await mapo94(t,{real:true});
  const file=async id=>readFileSync((await media(id)).path);
  const v4=previous.versions[3],saved=previous.versions[1].saved,original=await file(saved.srt);
  const subtitles=previous.board.shots.map(s=>s.dialogue);
  subtitles[7]='少量淀粉分三次加入';
  const v5=await act('compose',{captions:false,subtitles});
  assert.equal(v5.currentVersion,5);assert.equal(v5.final,2);
  assert.deepEqual(v5.versions.at(-1).attachments,{base:4,subtitles:true,cover:false});
  assert.equal(v5.versions.at(-1).video,v4.video);
  assert.equal(v5.versions.at(-1).cover,v4.cover);
  assert.equal(v5.versions.at(-1).verification,undefined);
  assert.deepEqual(v5.duplicates,[{number:3,sameAs:2},{number:4,sameAs:2}]);
  assert.match((await file(v5.versions.at(-1).subtitles)).toString(),/少量淀粉分三次加入/);
  await restart();
  await assert.rejects(act('compose',{captions:false,subtitles}),/short_video_no_change/);
  const v6=await act('compose',{coverAt:21.2});
  assert.equal(v6.currentVersion,6);
  assert.deepEqual(v6.versions.at(-1).attachments,{base:5,subtitles:false,cover:true});
  assert.equal(v6.versions.at(-1).video,v4.video);
  assert.equal(v6.versions.at(-1).subtitles,v5.versions.at(-1).subtitles);
  assert.notDeepEqual(await file(v6.versions.at(-1).cover),await file(v4.cover));
  assert.equal(v6.versions.at(-1).saved,undefined);
  const row=ops.list('short_video')[0];
  assert.equal(Object.keys(row.assets).length,Object.keys(previous.assets).length+2);
  assert.deepEqual(row.versions.slice(0,4),previous.versions);
  assert.deepEqual(row.receipts,previous.receipts);
  assert.equal(renders.length+scores.length,0);
  const exported=(await act('export',{number:6})).versions[5].saved;
  assert.notEqual(saved.folder,exported.folder);
  assert.deepEqual(await file(exported.mp4),await file(saved.mp4));
  assert.deepEqual(await file(exported.cover),await file(v6.versions[5].cover));
  assert.deepEqual(await file(exported.srt),await file(v5.versions[4].subtitles));
  assert.deepEqual(await file(saved.srt),original);
  await restart();
  assert.equal(state().final,6);
  assert.equal((await act('restore',{number:4})).board.shots[7].subtitle,undefined);
  assert.equal((await act('restore',{number:6})).board.shots[7].subtitle,subtitles[7]);
  assert.equal(state().coverAt,21.2);
});

test('a full render with duplicate MP4 bytes preserves new requested sidecars without claiming a picture repair',async t=>{
  const {act,previous,media,ops,cuts,hooks}=await mapo94(t);
  const v=previous.versions[3];
  const subtitles=v.board.shots.map(s=>s.dialogue);
  subtitles[7]='分次加入';
  hooks.cutBytes=clip;
  hooks.coverBytes=Buffer.from('ffd8aabbffd9','hex');
  hooks.srtBytes='1\n00:00:19,000 --> 00:00:22,000\n分次加入\n';
  const next=await act('compose',{captions:true,subtitles,coverAt:21.1});
  const edition=next.versions[4];
  assert.deepEqual(edition.attachments,{base:4,subtitles:true,cover:true});
  assert.equal(edition.verification,undefined);
  assert.equal(edition.video,v.video);
  assert.equal(next.currentVersion,5);assert.equal(next.final,2);
  assert.throws(()=>readFileSync(cuts.at(-1).output),/ENOENT/);
  assert.equal(readFileSync((await media(edition.subtitles)).path,'utf8'),hooks.srtBytes);
  assert.deepEqual(readFileSync((await media(edition.cover)).path),hooks.coverBytes);
  const row=ops.list('short_video')[0];
  assert.deepEqual(row.versions.slice(0,4),previous.versions);
  assert.equal(Object.keys(row.assets).length,Object.keys(previous.assets).length+2);
  await act('restore',{number:4});
  // An unchanged requested picture repair cannot sneak through on an incidental SRT or JPEG difference.
  const proof=await act('planRepair',{...target8,strategy:'redo'});
  const noChange=await act('compose',{repairId:proof.proposal.repair.id,allowGeneration:true});
  assert.equal(noChange.versions.length,5);
  assert.equal(noChange.currentVersion,4);
  assert.equal(noChange.lastCheck.status,'duplicate');
});

const visionModel=()=>({id:'chatgpt',model:'gpt-6.3-astra'});
const visionPass={status:'passed',reason:'无叠字',issues:[],suggestion:'',checked:true,physicalText:true,
  embeddedText:'clear',duplicates:false,missing:[],regions:[],texts:[],model:visionModel().model};
const reviewScenario=reviewMedia=>({inspectText:null,visualContext:{models:{activeRef:visionModel}},reviewMedia});
const reviewFrame=(w,index)=>({kind:'frame',image:w.board.shots[index].keyframe.image,index});

test('visual workflow: locked legacy frames and partial duplicate, immutable exports and no video submission',async t=>{
  const requests=[];
  const f=await mapo94(t,reviewScenario(async input=>{
    requests.push(input);
    if(input.kind==='frame')return visionPass;
    if(input.start===0)return {status:'uncertain',reason:'部分画面欠清晰',checked:false,embeddedText:'unknown'};
    return {...visionPass,status:'failed',reason:'两行相同',duplicates:true,texts:['少量补入第三份！'],embeddedKinds:['teaching'],
      embeddedText:'present',regions:[.88,.92].map(y=>({x:.1,y,w:.5,h:.04,start:2,end:2.67}))};
  }));
  const {act,restart,state,ops,call,body,wait,renders,previous}=f;
  const row=ops.list('short_video')[0];
  for(const index of [3,8])Object.assign(row.board.shots[index].keyframe,{locked:true,textStatus:'suspect'});
  row.board.shots[7].locked=true;ops.put(row);
  const frames=[3,8].map(i=>reviewFrame(state(),i));
  const shot={kind:'shot',image:state().board.shots[7].media,index:7};
  const scoped={...shot,start:2,end:2.67};
  await assert.rejects(act('visualReview',{targets:frames}),/permission/);
  await assert.rejects(act('visualReview',{targets:frames,allowAnalysis:true,expectedVisualModel:'changed'}),/permission/);
  await assert.rejects(act('visualReview',{targets:[frames[0],frames[0]],allowAnalysis:true}),/invalid/);
  await assert.rejects(act('visualReview',{targets:[{...frames[0],image:shot.image}],allowAnalysis:true}),/changed/);
  await assert.rejects(act('visualReview',{targets:[{...scoped,end:3.001}],allowAnalysis:true}),/invalid/);
  await assert.rejects(act('acceptVisual',{targets:[scoped],confirmed:true}),/invalid/);
  assert.equal(requests.length,0);
  const action=body('visualReview',{targets:[...frames,shot],allowAnalysis:true});
  await call('short-video-action',action);await wait();
  await call('short-video-action',action);
  assert.deepEqual(requests.map(r=>r.kind),['frame','frame','shot']);
  for(const {index} of frames){
    const frame=state().board.shots[index].keyframe;
    assert.equal(frame.visualReview.status,'passed');assert.equal(frame.textStatus,'clear');assert(frame.locked);
  }
  const w=await act('visualReview',{targets:[scoped],allowAnalysis:true});
  assert.equal(w.stage,'chat');assert.equal(w.unsavedCut,false);
  const a=w.board.shots[7].audit;
  assert.equal(a.visualReview.status,'uncertain');assert.equal(a.windowReview.status,'failed');
  assert.equal(a.windowReview.duplicates,true);assert.equal(a.windowReview.regions.length,2);
  assert.deepEqual([a.windowStart,a.windowEnd,requests.at(-1).start,requests.at(-1).end],[2,2.67,2,2.67]);
  assert.equal(w.board.shots[8].audit,undefined);
  assert.equal(w.visualCache,undefined);
  await restart();
  assert.deepEqual(state().board.shots[7].audit,a);
  assert.equal(requests.length,4);assert.equal(renders.length,0);
  const saved=ops.list('short_video')[0];
  for(const key of ['versions','assets','receipts','final','currentVersion'])assert.deepEqual(saved[key],previous[key]);
  assert.equal((await act('acceptVisual',{targets:frames,confirmed:true})).board.shots[8].keyframe.visualReview.status,'accepted');
  assert.equal(requests.length,4);
});

test('visual workflow: automatic review is bound to the provider, looks, frame revision and exact references',async t=>{
  const seen=[];
  const config=reviewScenario(async input=>{seen.push(input);return visionPass;});
  const {act,board,upload,restart,state}=await fixture(t,{...config,plain:true});
  let w=await board();
  assert.equal(w.visualAuto,false);
  await assert.rejects(act('visualAuto',{enabled:true}),/permission/);
  await act('visualAuto',{enabled:true,allowAnalysis:true});
  w=await act('looks',{shots:w.board.shots,allowGeneration:true});
  assert(seen.length>0);assert(seen.every(v=>v.kind==='look'));
  assert(Object.values(w.board.looks).every(l=>l.visualReview.status==='passed'));
  w=await act('confirm',{looks:w.board.looks});
  w=await act('frames',{indices:[0],allowGeneration:true});
  assert.equal(seen.at(-1).kind,'frame');
  const f=w.board.shots[0].keyframe;
  assert.equal(f.visualReview.status,'passed');assert.equal(f.textStatus,'clear');
  assert(seen.at(-1).refs.length);assert(seen.at(-1).allowVision);
  const firstCount=seen.length;
  await restart();assert.equal(state().visualAuto,true);
  const asset=(await upload('复核.png',picture)).reference.id;
  w=await act('frameUpload',{index:0,asset});
  assert.equal(seen.length,firstCount+1);
  assert.equal(seen.at(-1).asset.id,asset);
  w=await act('frameRestore',{index:0,item:0});
  assert.equal(seen.length,firstCount+1);
  assert.equal(w.board.shots[0].keyframe.image,f.image);
  assert.equal(w.board.shots[0].keyframe.visualReview.status,'passed');
  config.visualContext.models.activeRef=()=>({...visionModel(),model:'alternate'});
  assert.equal(state().visualAuto,false);
  await act('frames',{indices:[1],allowGeneration:true});
  assert.equal(seen.length,firstCount+1);
  assert.equal(state().board.shots[1].keyframe.textStatus,'unknown');
});

test('visual workflow: manual approval only covers exact reviewed frames, never a later replacement',async t=>{
  const calls=[];
  const {act,board,renders,upload}=await fixture(t,{...reviewScenario(async r=>calls.push(r)),plain:true});
  let w=await board();
  await act('looks',{shots:w.board.shots,allowGeneration:true});
  await act('confirm');
  w=await act('frames',{indices:[0,1],allowGeneration:true});
  const targets=[0,1].map(i=>reviewFrame(w,i));
  await assert.rejects(act('acceptVisual',{targets}),/confirmation/);
  await act('acceptVisual',{targets,confirmed:true});
  const asset=(await upload('不同内容.png',picture)).reference.id;
  w=await act('frameUpload',{asset,index:1});
  assert(!w.board.shots[1].keyframe.visualReview);
  await assert.rejects(act('acceptVisual',{targets,confirmed:true}),/changed/);
  const count=renders.length;
  const failed=await act('render',{shots:w.board.shots,allowGeneration:true},'failed');
  assert.equal(failed.error,'short_video_frame_unknown');assert.equal(renders.length,count);
  await act('dismiss');
  await act('acceptVisual',{targets:[reviewFrame(w,1)],confirmed:true});
  w=await act('render',{shots:w.board.shots,allowGeneration:true});
  assert.equal(w.stage,'chat');assert.equal(calls.length,0);
});

test('visual workflow: a stopped batch discards late results and never resumes silently',async t=>{
  const started=Promise.withResolvers(),pending=Promise.withResolvers();
  let calls=0;
  const {body,call,state,wait,restart}=await mapo94(t,reviewScenario(async input=>{
    calls++;started.resolve(input);await pending.promise;return visionPass;
  }));
  const targets=[3,8].map(i=>reviewFrame(state(),i));
  await call('short-video-action',body('visualReview',{targets,allowAnalysis:true}));
  const request=await started.promise;
  await call('short-video-action',body('pause'));
  assert(request.signal.aborted);pending.resolve();await wait();
  await restart();assert.equal(calls,1);assert(!state().board.shots[3].keyframe.visualReview);
  assert.equal(state().status,'ready');assert(!state().job);
});

test('visual workflow: text-only review is scoped and does not transmit looks or storyboard text',async t=>{
  const seen=[];
  const {state,act,ops,renders,restart}=await mapo94(t,reviewScenario(async r=>{seen.push(r);return visionPass;}));
  const old=ops.list('short_video')[0];
  old.board.shots[3].keyframe.textStatus='suspect';ops.put(old);
  const targets=[{...reviewFrame(state(),3),textOnly:true},{kind:'shot',index:7,image:state().board.shots[7].media,
    start:2,end:2.67,textOnly:true}];
  const w=await act('visualReview',{targets,allowAnalysis:true});
  assert.equal(seen.length,2);
  assert(seen.every(r=>!r.refs?.length&&!r.brief.includes('调料')&&!r.brief.includes('少量补入')));
  assert(w.board.shots[3].keyframe.visualReview.textOnly);
  assert(w.board.shots[7].audit.windowReview.textOnly);
  assert(!w.board.shots[7].audit.visualReview);
  await restart();
  assert.equal(state().board.shots[3].keyframe.textStatus,'clear');
  assert.equal(renders.length,0);
});

test('visual workflow: switching projects or models while reading discards the response',async t=>{
  for(const mode of ['model','project']){
    const started=Promise.withResolvers(),pending=Promise.withResolvers();
    const config=reviewScenario(async()=>{started.resolve();await pending.promise;return visionPass;});
    const {state,body,call,wait,create,ops}=await mapo94(t,config);
    await call('short-video-action',body('visualReview',{targets:[reviewFrame(state(),8)],allowAnalysis:true}));
    await started.promise;
    if(mode==='model')config.visualContext.models.activeRef=()=>({...visionModel(),endpointKey:'another'});
    else await create();
    pending.resolve();
    const w=await wait('failed');
    assert(!w.board.shots[8].keyframe.visualReview);
    assert(!ops.list('short_video')[0].visualCache);
    assert.match(w.error,/changed/);
  }
});

test('visual workflow: a cloud reference requires separate approval and generation after a hold',async t=>{
  const {act,board,hooks,renders,restart}=await fixture(t,{...reviewScenario(async()=>visionPass),plain:true});
  const w=await board();
  await act('looks',{shots:w.board.shots,allowGeneration:true});await act('confirm');
  const shots=w.board.shots.map((s,i)=>({...s,method:i===0?'happywan':'still'}));
  let submitted=0;
  hooks.generate=async input=>{
    assert.equal(input.references.length,1);
    await input.checkFrame(input.references[0]);submitted++;
  };
  const stopped=await act('render',{shots,allowGeneration:true,allowCloud:true},'failed');
  assert.equal(stopped.error,'short_video_frame_unknown');
  const {image}=stopped.job.frameHold;
  assert.equal(submitted,0);
  await assert.rejects(act('releaseFrame',{image:'wrong',confirmed:true}),/changed/);
  await assert.rejects(act('releaseFrame',{image}),/confirmation/);
  const before=renders.length;
  await act('releaseFrame',{image,confirmed:true},'paused');
  await restart();
  assert.equal(renders.length,before);
  await assert.rejects(act('resume',{allowGeneration:true}),/cloud_confirmation/);
  await act('resume',{allowCloud:true,allowGeneration:true});
  assert.equal(submitted,1);
});

test('visual workflow: generated implicit frame survives a stop and cannot rewrite a pending video signature',async t=>{
  const {act,board,state,hooks,restart,renders,ops}=await fixture(t,reviewScenario(async()=>visionPass));
  const w=await board();await act('looks',{shots:w.board.shots,allowGeneration:true});await act('confirm');
  const shots=w.board.shots.map((s,i)=>({...s,method:i===0?'h3':'still'}));
  const calls=[];let submitted=0;
  hooks.generate=async input=>{
    calls.push([input.references,input.prompt]);
    if(input.receipt)return;
    input.onReceipt({phase:'frame',image:{taskId:'generated-still'}});
    await input.checkFrame(input.references[0]);
    submitted++;
    input.onReceipt({phase:'video',video:{taskId:'pending-video'}});
    throw Error('short_video_media_pending');
  };
  await act('visualAuto',{enabled:true,allowAnalysis:true});
  const paused=await act('render',{shots,allowGeneration:true},'paused');
  assert(!paused.board.shots[0].keyframe);
  await restart();
  assert.equal(ops.list('short_video')[0].job.receipt.video.taskId,'pending-video');
  const count=renders.length;
  await act('resume',{allowGeneration:true});
  assert.equal(renders.length,count+1);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(submitted,1);
  assert.equal(state().board.shots[0].keyframe.visualReview.status,'passed');
});

for(const kind of ['looks','candidate','frames'])test('visual workflow: resume '+kind+' after a switch without a second generation',async t=>{
  const started=Promise.withResolvers(),pending=Promise.withResolvers();
  let first=true;
  const {board,body,call,create,act,projectId,projects,ops,restart,renders,wait}=await fixture(t,{
    ...reviewScenario(async input=>{
      if(first){first=false;started.resolve(input);await pending.promise;}
      return visionPass;
    }),plain:true});
  let w=await board();
  if(kind!=='looks')w=await act('looks',{shots:w.board.shots,allowGeneration:true});
  if(kind==='frames')w=await act('confirm');
  await act('visualAuto',{enabled:true,allowAnalysis:true});
  const before=renders.length;
  const [action,options]=kind==='looks'?['looks',{shots:w.board.shots}]:
    kind==='frames'?['frames',{indices:[0]}]:['regenerate',{key:'frame0',request:'改成柔和的晨光'}];
  await call('short-video-action',body(action,{...options,allowGeneration:true}));
  const input=await started.promise;
  assert.equal(ops.list('short_video')[0].job.reviewImage,input.asset.id);
  await create();pending.resolve();
  assert.equal((await wait('failed')).error,'project_state_changed');
  await projects.action({action:'select',actionId:randomUUID(),projectId,revision:projects.state().revision,focus:'work'});
  await restart();
  const done=await act('resume',{allowGeneration:true});
  assert.equal(renders.length-before,kind==='looks'?3:1);
  const image=kind==='candidate'?done.candidate:kind==='frames'?done.board.shots[0].keyframe:done.board.looks.frame0;
  assert.equal(image.image,input.asset.id);assert.equal(image.visualReview.status,'passed');
  if(kind==='candidate'){
    assert.equal(input.refs[0].id,w.board.looks.frame0.image);
    const adopted=await act('accept',{image:image.image});
    assert.deepEqual(adopted.board.looks.frame0.visualReview,image.visualReview);
  }
});

test('visual workflow: no unrelated look upload and no video analysis for audio-only requests',async t=>{
  const seen=[];
  let withVisual;
  const {board,act,upload}=await fixture(t,{...reviewScenario(async input=>{seen.push(input);return visionPass;}),
    audit:async({asr,reviewVisual})=>{
      if(asr)withVisual=!!reviewVisual;
      return {warnings:[],sourceDuration:4,offset:0,cues:[],missing:[]};
    }});
  const w=await board();
  await act('looks',{shots:w.board.shots,allowGeneration:true});
  await act('visualAuto',{enabled:true,allowAnalysis:true});
  const asset=(await upload('仅换场景.png',picture)).reference.id;
  const changed=await act('replace',{key:'scene',asset});
  assert.deepEqual(seen.map(r=>r.asset.id),[asset]);
  assert(!changed.board.looks.role0.visualReview);
  await act('confirm');
  await act('render',{shots:changed.board.shots,allowGeneration:true});
  await act('inspect',{asr:true,visual:false,allowAnalysis:true});
  assert.equal(withVisual,false);assert.equal(seen.length,1);
});

test('visual workflow: reuse the exact local window for repair after restart, not the next shot',async t=>{
  const seen=[];
  const {act,state,renders,restart,ops}=await mapo94(t,reviewScenario(async input=>{
    seen.push(input);
    if(input.kind==='frame')return visionPass;
    assert.equal(input.textOnly,true);
    if(input.start===0)return visionPass;
    return {...visionPass,physicalText:false,status:'failed',reason:'下方有重复行。',duplicates:true,texts:['少量补入第三份！'],
      embeddedKinds:['teaching'],embeddedText:'present',regions:[.883,.924].map(y=>({x:.098,y,w:.495,h:.041,start:2,end:2.67}))};
  }));
  const image=state().board.shots[7].media;
  const targets=[{kind:'shot',index:7,image,start:2,end:2.67,textOnly:true}];
  const row=ops.list('short_video')[0];
  row.board.shots[7].audit={offset:0,cues:[],sourceDuration:3,physicalText:true,embeddedText:'clear',visualChecked:true};
  ops.put(row);
  await act('visualReview',{targets,allowAnalysis:true});
  await act('visualReview',{targets:[{...targets[0],start:0,end:1}],allowAnalysis:true});
  await act('visualReview',{targets:[{kind:'shot',index:7,image,textOnly:true}],allowAnalysis:true});
  await restart();
  assert.equal(state().board.shots[7].audit.windowReview.status,'passed');
  assert.equal(pendingWindowReviews(state().board.shots[7])[0].review.duplicates,true);
  const plan=await act('planRepair',{request:'移除画面左下方的两层重复叠字。',index:7,from:21,to:21.67,strategy:'auto'});
  const {tasks,blocked}=plan.proposal.repair;
  assert.equal(blocked,false);
  assert.deepEqual(tasks.map(t=>[t.index,t.method,t.regions.length]),[[7,'local',2]]);
  assert.deepEqual(tasks[0].regions.map(r=>[r.start,r.end]),[[2,2.67],[2,2.67]]);
  assert.deepEqual(seen.map(r=>[r.start,r.end]),[[2,2.67],[0,1],[0,3]]);
  assert.equal(renders.length,0);
  await assert.rejects(act('compose',{repairId:plan.proposal.repair.id}),/short_video_confirmation/);
});

for(const [action,at] of [['looks',1],['frames',1],['inspect',1],['inspect',3]])
  test('visual workflow: finish the current '+action+' review before pausing at '+at+' and resume once',async t=>{
    const started=Promise.withResolvers(),release=Promise.withResolvers(),seen=[];
    const config=reviewScenario(async({asset,signal})=>{
      seen.push(asset.id);
      if(seen.length===at){started.resolve(signal);await release.promise;signal.throwIfAborted();}
      return visionPass;
    });
    const {board,act,body,call,wait,state,ops,restart,renders}=await fixture(t,{...config,
      audit:async({reviewVisual})=>{
        const visualReview=await reviewVisual?.({start:0,end:4});
        return {visualReview,visualChecked:!!visualReview?.checked,offset:0,sourceDuration:4,warnings:[],missing:[],cues:[]};
      }});
    let w=await board();
    if(action!=='looks'){
      w=await act('looks',{shots:w.board.shots,allowGeneration:true});
      await act('confirm');
    }
    if(action==='inspect')await act('render',{shots:w.board.shots,allowGeneration:true});
    else await act('visualAuto',{enabled:true,allowAnalysis:true});
    const before=renders.length;
    const fields=action==='inspect'?{allowAnalysis:true,visual:true}:action==='frames'?
      {indices:[0,1],allowGeneration:true}:{shots:w.board.shots,allowGeneration:true};
    await call('short-video-action',body(action,fields));
    const signal=await started.promise;
    await call('short-video-action',body('pause'));
    release.resolve();
    assert.equal(signal.aborted,false);
    const items=w=>action==='inspect'?w.board.shots.map(s=>[s.media,s.audit.visualReview?.status]):
      (action==='frames'?w.board.shots.slice(0,2).map(s=>s.keyframe):Object.values(w.board.looks))
        .map(v=>[v?.image,v?.visualReview?.status]);
    const paused=await wait(at===3?'ready':'paused');
    assert.deepEqual(items(paused)[at-1],[seen[at-1],'passed']);
    assert.equal(seen.length,at);
    if(at!==3)assert.equal(paused.job.position,at);
    const receipts=structuredClone(ops.list('short_video')[0].receipts);
    await restart();
    assert.deepEqual(ops.list('short_video')[0].receipts,receipts);
    assert.equal(seen.length,at);
    const final=at===3?state():await act('resume',action==='inspect'?{allowAnalysis:true}:{allowGeneration:true});
    assert.equal(final.status,'ready');
    assert.deepEqual(new Map(items(final)),new Map(seen.map(id=>[id,'passed'])));
    assert.equal(seen.length,items(final).length);
    assert.equal(renders.length-before,action==='inspect'?0:items(final).length);
    for(const [id,receipt] of Object.entries(receipts))assert.deepEqual(ops.list('short_video')[0].receipts[id],receipt);
  });

test('visual workflow: hold multiple localized risks across ASR and visual reinspection on the actual cut',async t=>{
  let offset=1;
  const reads=[];
  const config=reviewScenario(async({asset,start,end,textOnly})=>{
    reads.push([asset.id,start,end]);
    return textOnly?{...visionPass,status:'failed',duplicates:true,embeddedText:'present',texts:['重复字幕']}:
      {...visionPass,times:[start,end]};
  });
  const {board,act,state,restart}=await fixture(t,{...config,audit:async({asr,reviewVisual})=>{
    const start=asr?offset:0,end=start+4;
    const visualReview=await reviewVisual?.({start,end});
    return {offset:start,audioStart:start,audioEnd:end,audioSource:asr?'asr':'vad',sourceDuration:6,
      visualReview,visualChecked:!!visualReview,embeddedText:visualReview?.embeddedText??'unknown',cues:[],warnings:[],missing:[]};
  }});
  const w=await board();
  const looks=await act('looks',{shots:w.board.shots,allowGeneration:true});
  await act('confirm');
  await act('render',{shots:looks.board.shots,allowGeneration:true});
  const s=()=>state().board.shots[0],image=s().media;
  const analyze=visual=>act('inspect',{asr:!visual,visual,allowAnalysis:true});
  const narrow=(start,end)=>act('visualReview',{targets:[{kind:'shot',index:0,image,start,end,textOnly:true}],allowAnalysis:true});
  await analyze(false);
  await narrow(3,3.5);
  await narrow(0,.5);
  await restart();
  await analyze(false);
  assert.deepEqual(reviewedWindows(s()),[{start:3,end:3.5},{start:0,end:.5}]);
  assert.equal(reads.length,2);
  await analyze(true);
  assert.deepEqual(reads.filter(r=>r[0]===image).map(r=>r.slice(1)),[[4,4.5],[1,1.5],[1,5]]);
  assert.deepEqual(s().audit.visualReview.times,[1,5]);
  assert.equal(pendingWindowReviews(s()).length,2);
  await analyze(false);
  assert.equal(s().audit.visualChecked,true);
  assert.equal(s().audit.windowReview.status,'failed');
  offset=1.5;
  await analyze(false);
  assert.equal(s().audit.audioStart,1.5);
  assert.deepEqual(reviewedWindows(s()),[]);
  assert(!s().audit.visualChecked&&!s().audit.windowReview);
  assert.equal(reads.length,5);
});

test('visual workflow: edited advice cannot implicitly retain the previous shot and interval',async t=>{
  const {act,renders,cuts}=await mapo94(t,{inspectText:async()=>({status:'clear',regions:[]})});
  const before=cuts.length;
  const request='仅删除第9镜的重复字幕。';
  const stale=await act('planRepair',{...target8,request});
  assert.equal(stale.proposal.repair.blocked,true);
  assert.deepEqual(stale.proposal.repair.tasks,[]);
  await act('planRepair',target8);
  const next=await act('planRepair',{request});
  assert.deepEqual(next.proposal.repair.tasks.map(t=>[t.index,t.from,t.to]),[[8,22,24]]);
  assert.equal(next.proposal.request,request);
  assert.equal(renders.length,0);
  assert.equal(cuts.length,before);
});

test('visual workflow: a short take holds its last frame rather than stretching the local review clock',async t=>{
  const reads=[];
  const {act,state,ops,renders}=await mapo94(t,reviewScenario(async({start,end})=>{
    reads.push([start,end]);
    return {...visionPass,status:'failed',embeddedText:'present',duplicates:true,
      regions:[.6,.75].map(y=>({x:.1,y,w:.55,h:.08,start:1,end:1.2}))};
  }));
  const row=ops.list('short_video')[0];
  row.board.shots[7].audit={offset:0,cues:[],sourceDuration:2,embeddedText:'clear',visualReview:visionPass,visualChecked:true};
  ops.put(row);
  const s=()=>state().board.shots[7];
  const inspect=(start,end)=>act('visualReview',{allowAnalysis:true,
    targets:[{kind:'shot',index:7,image:s().media,textOnly:true,start,end}]});
  await inspect(.9,1.9);
  assert.deepEqual(reads,[[.9,1.9]]);
  assert.deepEqual(reviewedWindows(s()).map(r=>[r.start,r.end]),[[1,1.2],[1,1.2]]);
  assert.deepEqual(reviewedWindows({...s(),audit:{...s().audit,audioStart:0,audioEnd:2}}),[]);
  await inspect(1.9,2.4);
  assert.match(s().audit.windowReview.reason,/末帧停留/);
  assert.equal(s().audit.windowReview.status,'uncertain');
  assert.deepEqual(reviewedWindows(s()).at(-1),{start:1.9,end:2.4});
  assert.equal(reads.length,1);
  assert.equal(renders.length,0);
});

// Use the real provider reader and the streaming text client. Only their
// HTTP boundary is replaced, so a model-only mock cannot hide dropped pixels.
async function flashRoute(t,reply){
  const {createProviderFileReader}=await import('../../agent/provider-file-reader.mjs');
  const selected={id:'deepseek',model:'deepseek-flash',endpointKey:'fixture'},
    calls=[],models={activeRef:()=>({...selected}),resolveRef:ref=>({...ref,baseUrl:'https://fixture.invalid',apiKey:'mock'})};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body),content=body.messages.at(-1).content;
    const images=Array.isArray(content)?content.filter(p=>p.type==='image_url').map(p=>p.image_url.url):[];
    const text=Array.isArray(content)?content.find(p=>p.type==='text').text:content;
    calls.push({body,url,images,text});
    const value=await reply({body,images,text});
    const delta={content:JSON.stringify(value)};
    return new Response('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
  });
  const readNative=createProviderFileReader({getProvider:models.resolveRef,prepareDocument:()=>assert.fail('unexpected OCR')});
  return {selected,models,readNative,calls};
}
const flashReading=content=>({status:'read',content,limitation:null});
const consentFor=w=>({allowAnalysis:true,expectedVisualModel:w.visualModelKey});

const moonBrief={...linkedBrief,topic:'调研月相变化，制作一条月相科普短片。',seconds:30};
const moonResult={title:'月相变化',summary:'月球公转改变了可见的受光部分 [1]。',seconds:30,hasCharacters:false};
for(const scenario of ['local duration','automatic correction','rejected correction and restart','correct directions and shots'])
test('structured research: Flash moon phases, '+scenario,async t=>{
  const local=scenario==='local duration',manual=scenario==='rejected correction and restart';
  const downstream=scenario==='correct directions and shots';
  const counts={plan:0,search:0,page:0,observe:0,vision:0,review:0,summary:0,directions:0,storyboard:0};
  const {models,readNative,calls}=await flashRoute(t,({images,text})=>{
    if(images.length){
      counts.vision++;
      return flashReading('F01 新月、F02 上弦月、F03 满月');
    }
    const req=JSON.parse(text);
    if('topic' in req){
      counts.plan++;
      return {subject:'月相',tasks:[{kind:'video',target:'link'},
        ...['月相成因','月相周期'].map(query=>({kind:'search',query,title:query}))]};
    }
    if(req.candidates){
      counts.review++;
      return {decision:'finish',reason:'已覆盖成因和周期',selected:req.candidates.map(({id})=>({
        id,passage:1,credibility:'high',reason:'核对月相变化',
      }))};
    }
    if(req.prior){
      counts.directions++;
      if(downstream&&counts.directions===1)return {recommended:0,options:[]};
      return {recommended:0,options:[1,2,3].map(n=>({title:'月相'+n,format:'科普',synopsis:'讲解'+n,hook:'问题'+n,reason:'直观'}))};
    }
    if(req.selectedDirection){
      counts.storyboard++;
      const ref=downstream&&counts.storyboard===1?1:null;
      return {roles:[],scene:{description:'夜空',ref},shots:[3,4,4,4,4,4,4,3].map((seconds,n)=>({
        seconds,title:'月相'+n,prompt:'月相变化第'+n+'阶段',dialogue:'',
      }))};
    }
    counts.summary++;
    if(downstream)return moonResult;
    if(local)return {...moonResult,seconds:undefined};
    if(counts.summary===1)return {title:'INVALID_FIRST_OUTPUT',summary:moonResult.summary};
    if(manual&&counts.summary===2)return {...moonResult,summary:'INVALID_SOURCE [5]'};
    return moonResult;
  });
  const modelContext={models,readNative,curateWeb:true,webConfig:{enabled:true,available:true,httpAvailable:true},
    observeVideo:async()=>{counts.observe++;return {status:'captured',duration:30,count:3,images:captured().images.slice(0,1)};},
    search:async({query})=>{
      counts.search++;
      return {sources:[1,2].map(i=>({url:'https://moon'+counts.search+'.example.org/'+i,title:query+i,snippet:query}))};
    },
    fetchPage:async({url})=>{
      counts.page++;
      return {url,statusCode:200,body:{kind:'text',content:'月相变化随月球公转呈现周期性。'.repeat(12)}};
    },
  };
  const {act,call,restart,state,ops,renders,cuts,scores}=await fixture(t,{modelContext});
  const expected={plan:1,search:2,page:4,observe:1,vision:1,review:1,summary:local||downstream?1:2,directions:0,storyboard:0};
  const permission=consentFor(await call('short-video-state',{researchOnly:true}));
  let w=await act('research',{brief:moonBrief,...permission},manual?'failed':'ready');
  assert.deepEqual(counts,expected);
  assert.match(calls.at(-1).text,/F03 满月/);
  if(expected.summary===2)assert.equal(calls.at(-1).text,calls.at(-2).text);
  if(manual){
    assert.equal(w.error,'short_video_plan_response');
    const saved=ops.list('short_video')[0];
    assert.equal(saved.job.researchCheckpoint.done.sources.length,4);
    assert.doesNotMatch(JSON.stringify([saved,w]),/INVALID_FIRST_OUTPUT|INVALID_SOURCE/);
    await restart();
    assert.equal(state().status,'failed');
    assert.deepEqual(counts,expected);
    w=await act('resume',consentFor(state()));
    expected.summary++;
  }
  assert.equal(w.research.observation.status,'observed');
  assert.equal(w.research.observation.count,3);
  assert.equal(w.research.sources.length,4);
  assert.equal(w.research.seconds,30);
  assert.equal(w.research.hasCharacters,false);
  const d=await act('directions',{summary:w.research.summary,seconds:30,selected:[0,1,2,3]});
  assert.equal(d.groups[0].options.length,3);
  const {board}=await act('storyboard',{group:0,choice:d.choice,option:d.groups[0].options[d.choice]});
  assert.equal(board.shots.length,8);
  assert.equal(board.shots.reduce((sum,s)=>sum+s.seconds,0),30);
  assert.deepEqual(counts,{...expected,directions:downstream?2:1,storyboard:downstream?2:1});
  assert.equal(calls.flatMap(c=>c.images).length,1);
  assert.doesNotMatch(JSON.stringify(calls),/xsec_token|INVALID_FIRST_OUTPUT|INVALID_SOURCE/);
  assert.equal(renders.length+cuts.length+scores.length,0);
});

for(const change of ['project','model','credential change','restart','restart during correction'])
test('structured research: no corrective request after '+change,async t=>{
  const pending=Promise.withResolvers(),model={id:'deepseek',model:'deepseek-flash',endpointKey:'fixture'};
  const interruptAt=change==='restart during correction'?2:1;
  let captures=0,reads=0,requests=0,revision='first';
  const modelContext={...browserModel(),models:{activeRef:()=>({...model}),visualRevision:()=>revision},
    observeVideo:async()=>{captures++;return captured();},
    readNative:async()=>{reads++;return flashReading('F01 月相变化');},
    complete:async({signal})=>{
      if(++requests<interruptAt)return '{}';
      if(requests>interruptAt)return JSON.stringify({...moonResult,summary:'月相变化'});
      signal.addEventListener('abort',()=>pending.resolve('{}'),{once:true});
      return pending.promise;
    },
  };
  const {call,body,act,create,projects,projectId,state,wait,restart,renders}=await fixture(t,{modelContext});
  const permission=consentFor(await call('short-video-state',{researchOnly:true}));
  await call('short-video-action',body('research',{brief:moonBrief,...permission}));
  await tick();
  assert.deepEqual([captures,reads,requests],[1,1,interruptAt]);
  if(change.startsWith('restart')){
    await restart();
    assert.equal(state().status,'paused');
    assert.equal(state().error,'short_video_interrupted');
  }else{
    if(change==='project')await create();
    else if(change==='credential change')revision='second';
    else model.endpointKey='changed';
    pending.resolve('{}');
    const w=await wait('failed');
    assert.equal(w.error,change==='project'?'project_state_changed':'short_video_plan_model');
    if(change==='project')await projects.action({action:'select',actionId:randomUUID(),projectId,
      revision:projects.state().revision,focus:'work'});
    else await assert.rejects(act('resume',permission),/short_video_analysis_permission/);
  }
  assert.equal(requests,interruptAt);
  const w=await act('resume',consentFor(state()));
  assert.equal(w.research.observation.status,'observed');
  assert.deepEqual([captures,reads,requests,renders.length],[1,1,interruptAt+1,0]);
});

test('DeepSeek Flash: authorized browser sheets and uploaded pixels feed a real planning and storyboard request',async t=>{
  const directions={recommended:0,options:[1,2,3].map(n=>({title:'主题'+n,format:'演示',synopsis:'第'+n+'种处理',hook:'提问',reason:'直观'}))};
  const responses=[{title:'菜肴',summary:'逐步演示',hasCharacters:false,seconds:12},directions,
    {roles:[],scene:{description:'厨房',ref:1},shots:shots()}];
  const {models,selected,readNative,calls}=await flashRoute(t,({images})=>images.length?
    flashReading(images.length===2?'F01 油锅特写':'蓝白瓷砖'):responses.shift());
  const {complete,...browser}=browserModel();
  const {call,act,upload,state,renders}=await fixture(t,{modelContext:{...browser,models,readNative}});
  const id=(await upload('private-role.png',picture)).reference.id;
  const input={brief:{...linkedBrief,refs:[{id,number:1}]}};
  const access=()=>call('short-video-state',{researchOnly:true});
  const prior=await access();
  assert.equal(prior.visualModel,selected.model);
  await assert.rejects(act('research',input),/analysis_permission/);
  selected.thinking=true;
  await assert.rejects(act('research',{...input,...consentFor(prior)}),/analysis_permission/);
  assert.equal(calls.length,0);
  const w=await act('research',{...input,...consentFor(await access())});
  assert.equal(w.research.observation.status,'observed');
  assert.deepEqual(calls[0].images,captured().images.map(img=>'data:image/jpeg;base64,'+img.bytes.toString('base64')));
  assert.deepEqual(calls[1].images,['data:image/png;base64,'+picture.toString('base64')]);
  assert.match(calls[2].text,/F01 油锅特写/);
  assert.match(calls[2].text,/蓝白瓷砖/);
  const d=await act('directions',{summary:w.research.summary,selected:[],seconds:12});
  await act('storyboard',{group:0,choice:d.choice,option:d.groups[0].options[d.choice]});
  assert.equal(state().board.shots.length,3);
  assert.equal(calls.length,5);
  for(const {body,url} of calls){
    assert.equal(url,'https://fixture.invalid/chat/completions');
    assert.equal(body.model,selected.model);
    assert.equal(body.thinking.type,'enabled');
    assert.equal(body.tools,undefined);
    assert.doesNotMatch(JSON.stringify(body),/private-role|xsec_token/);
  }
  assert.match(calls.at(-1).text,/F01 油锅特写/);
  assert.equal(renders.length,0);
});

test('DeepSeek Flash: switching settings during capture prevents sending a sheet until explicitly retried',async t=>{
  const {models,selected,readNative,calls}=await flashRoute(t,()=>flashReading('F02 菜肴出锅'));
  selected.model='deepseek-v4-flash-vision-exp';
  const modelContext={...browserModel(),models,readNative,observeVideo:async()=>{selected.thinking=true;return captured();}};
  const {call,act,restart,state}=await fixture(t,{modelContext});
  const prior=await call('short-video-state',{researchOnly:true});
  const w=await act('research',{brief:linkedBrief,...consentFor(prior)});
  assert.equal(calls.length,0);
  assert.equal(w.research.observation.status,'failed');
  assert.equal(w.research.observation.sheets.length,2);
  await restart();
  const retry={summary:'只看画面',selected:[],seconds:12};
  await assert.rejects(act('retryVideo',{...retry,...consentFor(prior)}),/analysis_permission/);
  assert.equal(calls.length,0);
  await act('retryVideo',{...retry,...consentFor(state())});
  assert.equal(calls.length,1);
  assert.equal(calls[0].images.length,2);
  assert.equal(state().research.observation.status,'observed');
});

test('DeepSeek Flash: real locked frame, local shot and paired final-cut previews use a single explicitly bound reviewer',async t=>{
  const clean={...visionPass,embeddedKinds:[],cells:[],beforePresent:true,resolved:true,preserved:true};
  const {models,selected,readNative,calls}=await flashRoute(t,()=>flashReading(JSON.stringify(clean)));
  selected.model='deepseek-v4-flash';
  const {act,state,ops,previous,renders,projects}=await mapo94(t,{real:true,visualContext:{models,readVisual:readNative}});
  const row=ops.list('short_video')[0];
  row.board.shots[3].keyframe.locked=true;
  ops.put(row);
  const target=reviewFrame(state(),3);
  const local={kind:'shot',index:7,image:row.board.shots[7].media,start:2,end:2.67};
  const stale=consentFor(state());
  await assert.rejects(act('visualReview',{allowAnalysis:true,targets:[target]}),/permission/);
  await act('visualAuto',{enabled:true,...stale});
  selected.thinking=true;
  assert.equal(state().visualAuto,false);
  await assert.rejects(act('visualReview',{targets:[target],...stale}),/permission/);
  assert.equal(calls.length,0);
  const checked=await act('visualReview',{targets:[target,local],...consentFor(state())});
  assert.equal(checked.board.shots[3].keyframe.visualReview.model,selected.model);
  assert.equal(checked.board.shots[3].keyframe.visualReview.status,'passed');
  assert.ok(calls[1].text.includes('2.037222'));
  const lib=materialLibrary(projects,row);
  const before=lib.get(row.versions[0].video),after=lib.get(row.versions[3].video);
  const {reviewVisualMedia}=await import('../images/visual-review.mjs');
  const result=await reviewVisualMedia({kind:'repair',asset:after,refs:[before],start:21,end:21.67,
    providerRef:models.activeRef(),readNative,allowReview:true,allowVision:true,brief:'检查原片重复字幕'});
  assert.equal(result.status,'passed');
  assert.equal(calls[2].images.length,2);
  assert.equal(calls.length,3);
  for(const {body,images} of calls){
    assert.equal(body.model,selected.model);
    assert.equal(body.thinking.type,'enabled');
    assert.ok(images.length&&images.every(src=>src.startsWith('data:image/jpeg;base64,')));
  }
  for(selected.model of ['deepseek-v4-pro','unknown']){
    assert.equal(state().visualModel,null);
    await assert.rejects(act('visualReview',{targets:[target],...consentFor(state())}),/permission/);
  }
  assert.equal(calls.length,3);
  assert.deepEqual(ops.list('short_video')[0].receipts,previous.receipts);
  assert.equal(state().final,2);
  assert.equal(renders.length,0);
});

test('DeepSeek Flash: a resumed material read needs the current model binding, not an old thinking or endpoint grant',async t=>{
  let fail=true;
  const {models,selected,readNative,calls}=await flashRoute(t,()=>fail?flashReading(''):flashReading('浅色厨房'));
  const {call,act,upload,state,restart,renders}=await fixture(t,{modelContext:{...browserModel(),models,readNative}});
  const main=(await upload('厨房.png',picture)).reference.id;
  const prior=consentFor(await call('short-video-state',{researchOnly:true}));
  const stopped=await act('research',{brief:{...brief,main},...prior},'failed');
  assert.equal(stopped.error,'short_video_plan_vision');
  assert.equal(stopped.job.researchImages,true);
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.thinking.type,'disabled');
  fail=false;selected.endpointKey='updated';await restart();
  await assert.rejects(act('resume',prior),/analysis_permission/);
  await assert.rejects(act('resume',{}),/analysis_permission/);
  assert.equal(calls.length,1);
  const w=await act('resume',consentFor(state()));
  assert.equal(calls.length,2);
  assert.equal(w.research.materialNotes[0].text,'浅色厨房');
  assert.equal(renders.length,0);
});

test('DeepSeek Flash: a same-model configuration revision revokes auto and pending single-review consent across reopen',async t=>{
  const {models,readNative,calls}=await flashRoute(t,()=>flashReading(JSON.stringify(visionPass)));
  let revision=null;
  models.visualRevision=()=>revision;
  const original=models.activeRef();
  const {act,state,restart,ops,previous,renders}=await mapo94(t,{real:true,visualContext:{models,readVisual:readNative}});
  const targets=[reviewFrame(state(),3)];
  for(const next of [randomUUID(),randomUUID()]){
    const prior=consentFor(state());
    await act('visualAuto',{enabled:true,...prior});
    await restart();
    assert.equal(state().visualAuto,true);
    revision=next;
    assert.deepEqual(models.activeRef(),original);
    assert.equal(state().visualAuto,false);
    assert.notEqual(state().visualModelKey,prior.expectedVisualModel);
    await assert.rejects(act('visualReview',{targets,...prior}),/analysis_permission/);
    await assert.rejects(act('visualAuto',{enabled:true,...prior}),/analysis_permission/);
    assert.equal(calls.length,0);
  }
  await act('visualReview',{targets,...consentFor(state())});
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.model,original.model);
  assert.equal(JSON.stringify(calls[0].body).includes(revision),false);
  assert.deepEqual(ops.list('short_video')[0].receipts,previous.receipts);
  assert.equal(renders.length,0);
});

test('DeepSeek Flash: a same-model configuration revision during browser capture holds the saved sheets for fresh consent',async t=>{
  const {models,readNative,calls}=await flashRoute(t,()=>flashReading('F01 厨房'));
  let revision=randomUUID(),captures=0;
  models.visualRevision=()=>revision;
  const original=models.activeRef();
  const modelContext={...browserModel(),models,readNative,observeVideo:async()=>{
    captures++;
    await tick();
    revision=randomUUID();
    return captured();
  }};
  const {call,act,restart,state}=await fixture(t,{modelContext});
  const prior=consentFor(await call('short-video-state',{researchOnly:true}));
  const w=await act('research',{brief:linkedBrief,...prior});
  assert.deepEqual(models.activeRef(),original);
  assert.equal(calls.length,0);
  assert.equal(w.research.observation.status,'failed');
  assert.equal(w.research.observation.sheets.length,2);
  await restart();
  const retry={summary:'检查画面',selected:[],seconds:12};
  await assert.rejects(act('retryVideo',{...retry,...prior}),/analysis_permission/);
  assert.equal(calls.length,0);
  await act('retryVideo',{...retry,...consentFor(state())});
  assert.equal(calls.length,1);
  assert.equal(calls[0].images.length,2);
  assert.equal(captures,1);
});

for(const visual of [true,false])test('DeepSeek Flash: resume preserves the saved '+(visual?'visual':'ASR-only')+' inspection scope',async t=>{
  const {models,selected,readNative,calls}=await flashRoute(t,()=>assert.fail('unexpected transport'));
  const started=Promise.withResolvers(),release=Promise.withResolvers(),checks=[];
  const {board,act,body,call,wait,state,restart,renders}=await fixture(t,{visualContext:{models,readVisual:readNative},
    audit:async({asr,reviewVisual})=>{
      if(asr||reviewVisual){
        checks.push({asr,visual:!!reviewVisual});
        started.resolve();await release.promise;
      }
      return {warnings:[],sourceDuration:4,offset:0,cues:[],missing:[]};
    }});
  const w=await board();
  await act('looks',{shots:w.board.shots,allowGeneration:true});
  await act('confirm');
  await act('render',{shots:w.board.shots,allowGeneration:true});
  const before=renders.length;
  const fields={visual,asr:!visual,...(visual?consentFor(state()):{allowAnalysis:true})};
  await call('short-video-action',body('inspect',fields));
  await started.promise;
  await call('short-video-action',body('pause'));
  release.resolve();
  const {job}=await wait('paused');
  assert.equal(job.visual,visual);
  assert.equal(job.asr,!visual);
  selected.model='deepseek-v4-pro';
  await restart();
  if(visual){
    await assert.rejects(act('resume',{allowAnalysis:true,visual:false}),/analysis_permission/);
    assert.equal(checks.length,1);
    selected.model='deepseek-v4-flash';
    await assert.rejects(act('resume',fields),/analysis_permission/);
  }
  await act('resume',{visual,...(visual?consentFor(state()):{allowAnalysis:true})});
  assert.deepEqual(checks,Array(3).fill({asr:!visual,visual}));
  assert.equal(renders.length,before);
  assert.equal(calls.length,0);
});
