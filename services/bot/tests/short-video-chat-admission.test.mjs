import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,lstatSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {createControls} from '../controls.mjs';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {ProjectService} from '../projects/service.mjs';
import {PROJECT_CONTINUATION_TEXT} from '../projects/continuation.mjs';
import {digest} from '../projects/short-video-model.mjs';
import {signature} from '../tasks/artifact-hash.mjs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64');
const ref={revision:7,version:1,video:'clip',time:1.25,shotIndex:0,imageIndex:0};

function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'nova-video-chat-'));
  const updates=[],calls=[],turns=[];
  const events={publish:(name,value)=>{if(name==='request.updated')updates.push(value);},snapshot:fn=>({state:fn(),cursor:1})};
  const ops=new Operations({home,workspace:home,events});
  const project={id:'social',status:'active',sceneId:'social',workspace:home,revision:1};
  const state={projectId:project.id,focus:'work',revision:3};
  const projects=new ProjectService({ops,store:{state:()=>({...state}),list:()=>[project],get:()=>project,context:()=>({project})},
    sessions:{capture:()=>({...state,sessionId:'s',cwd:home})},context:{capture:()=>({kind:'browser',selection:'unrelated desktop selection'})},
    router:{classify:()=>assert.fail('scoped discussion cannot switch projects')}});
  const requests=new Requests(ops,async(record,current)=>{
    await projects.bind(record,current);
    turns.push(!!current.videoDiscussion);
    return {text:'已分析',sessionId:'s'};
  },{events,admit:entry=>projects.admit(entry)});
  const shortVideo={feedback:entry=>{
    calls.push(entry);
    if(entry.ref.revision!==7)throw Error('short_video_changed');
    return {ref:entry.ref,context:{goal:'internal-review-only'}};
  }};
  const handle=createControls({ops,requests,projects,shortVideo,events,health:()=>({})});
  const send=(body,interactive=true)=>handle('/ask',{id:'review',text:'看这里',source:'web',webClient:true,projectScoped:true,
    expectedProject:{projectId:'social',revision:3},shortVideoRef:ref,...body},interactive);
  const upload=()=>handle('/project-chat-image-upload',{projectId:'social',filename:'frame.png',stream:Readable.from([png])});
  t.after(async()=>{await requests.close();ops.close();rmSync(home,{recursive:true,force:true});});
  return {home,ops,requests,state,calls,turns,updates,send,upload,handle};
}

test('only an interactive scoped workbench turn may attach a verified video reference',async t=>{
  const {send,calls,ops}=fixture(t);
  await assert.rejects(send({},false),/short_video_feedback_invalid/);
  for(const patch of [{projectScoped:undefined},{source:'voice'},{deliveryRef:{}},{filmShot:{}},{continuationOf:'prior'},{assetIds:['a']}])
    await assert.rejects(send(patch),/short_video_feedback_invalid/);
  await assert.rejects(send({shortVideoContext:{}}),/invalid_request/);
  await assert.rejects(send({expectedProject:{projectId:'other',revision:3}}),/project_state_changed/);
  await assert.rejects(send({imageIds:['img-'+'a'.repeat(64)]}),/chat_image_not_found|invalid_chat_image/);
  assert.equal(calls.length,0);
  await assert.rejects(send({shortVideoRef:{revision:6,version:null}}),/short_video_changed/);
  assert.equal(ops.list('request').length,0);
});

test('feedback replays the immutable discussion, and exposes only its pointer on every chat surface',async t=>{
  const {home,ops,requests,calls,turns,updates,send,upload,handle}=fixture(t);
  const image=await upload(),message={imageIds:[image.id]};
  const receipt=await send(message);
  await requests.active?.work;
  assert.deepEqual(calls,[{ref,projectId:'social',images:[image]}]);
  const {messages}=await handle('/snapshot',{projectId:'social'});
  const replay=await send(message);
  assert.equal(replay.duplicate,true);
  assert.equal(calls.length,1);
  assert.ok(updates.length>0);
  for(const item of [receipt,replay,messages[0],await handle('/result',{id:'review'}),
    (await handle('/stream-snapshot',{id:'review'})).result,...updates]){
    assert.equal(item.id,'review');
    assert.deepEqual(item.shortVideoRef,ref);
    assert.doesNotMatch(JSON.stringify(item),/shortVideoContext|internal-review-only/);
  }
  for(const patch of [{shortVideoRef:undefined},{shortVideoRef:{...ref,time:2}},{imageIds:undefined},{text:'其他内容'}])
    await assert.rejects(send({...message,...patch}),/request_conflict/);
  assert.equal(calls.length,1);
  const reopened=new Operations({home,workspace:home});
  try{
    const stored=reopened.request('review');
    assert.deepEqual(stored.shortVideoRef,ref);
    assert.equal(stored.shortVideoContext.goal,'internal-review-only');
    assert.equal(stored.status,'completed');
    assert.deepEqual(stored.context,{kind:'none'});
  }finally{reopened.close();}
  ops.finish('review',{status:'failed',error:'model_connection_interrupted'});
  await send({id:'retry',continuationOf:'review',text:PROJECT_CONTINUATION_TEXT,shortVideoRef:undefined});
  await requests.active?.work;
  const retry=ops.request('retry');
  assert.deepEqual(retry.shortVideoRef,ref);
  assert.deepEqual(retry.shortVideoContext,ops.request('review').shortVideoContext);
  assert.equal(retry.images,undefined);
  await send({id:'ordinary',shortVideoRef:undefined});
  await requests.active?.work;
  assert.deepEqual(turns,[true,true,false]);
  assert.equal(ops.request('ordinary').shortVideoRef,undefined);
  assert.equal(ops.request('ordinary').context.kind,'browser');
});

test('ordinary chat sends real frame pixels and edition context to a tool-free offline model', {timeout:60000},async t=>{
  const calls=[];
  const provider=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: {"choices":[{"index":0,"delta":{"content":"请确认修改方案"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const host=await lifecycleHost(t,{foregroundProvider:null,canonicalHome:true});
  const {webUrl}=await host.start();
  await host.api('/model-provider-save',{id:'compatible',model:'offline-vision',active:true,apiKey:'offline',
    baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1'});
  const {result:project}=await host.api('/project-action',{action:'create',actionId:'create-video',name:'反馈测试',sceneId:'social'});
  const {state}=await host.api('/project-action',{action:'select',projectId:project.id,actionId:'select-video'});

  // Place a saved pre-chat workflow directly in this temporary host's database.
  const {workspace}=project;
  const {ino,dev,birthtimeMs}=lstatSync(workspace);
  const dir=join(workspace,'short-video','media'),path=join(dir,'clip.mp4');
  mkdirSync(dir,{recursive:true});writeFileSync(path,'offline fixture');
  const stat=lstatSync(path);
  const edition={branch:'v1',brief:{topic:'合成样片',ratio:'9:16',quality:720},captions:true,music:false,
    board:{looks:{},shots:[{title:'样片里的红色镜头',dialogue:'测试对白',prompt:'红色画面',media:'clip',seconds:4}]}};
  const row={id:'short-video-'+digest(project.id),kind:'short_video',projectId:project.id,workspace,ino,dev,birthtimeMs,
    status:'ready',stage:'chat',revision:7,currentVersion:1,...edition,versions:[{number:1,video:'clip',seconds:4,...edition}],
    assets:{clip:{id:'clip',path,type:'video/mp4',signature:signature(stat),size:stat.size}}};
  const db=new DatabaseSync(join(host.home,'bridge.sqlite'));
  try{db.prepare('INSERT INTO records VALUES(?,?,?)').run(row.id,row.kind,JSON.stringify(row));}finally{db.close();}

  const origin=new URL(webUrl).origin;
  const browser={Origin:origin,'X-OpenNova-Web':'1','Content-Type':'application/json'};
  const session=await fetch(origin+'/web/session',{method:'POST',headers:browser,body:'{}'});
  const headers={...browser,Cookie:session.headers.get('set-cookie').split(';')[0],'X-OpenNova-CSRF':(await session.json()).csrf};
  const upload=await fetch(origin+'/web/upload/project-chat-image',{method:'POST',headers:{...headers,
    'Content-Type':'image/png','X-OpenNova-Project-Id':project.id,'X-OpenNova-Filename':'frame.png'},body:png});
  const image=await upload.json();
  assert.equal(upload.status,200,JSON.stringify(image));
  const expectedProject={projectId:project.id,revision:state.revision};
  const response=await fetch(origin+'/web/api/ask',{method:'POST',headers,body:JSON.stringify({id:'feedback',text:'这帧怎么修改？',
    expectedProject,projectScoped:true,imageIds:[image.id],shortVideoRef:ref})});
  assert.equal(response.status,200,await response.text());
  const result=await host.until(async()=>{
    const value=await host.api('/result',{id:'feedback'});
    return ['failed','completed','cancelled'].includes(value.status)&&value;
  });
  assert.equal(result.status,'completed',JSON.stringify(result));
  assert.equal(result.text,'请确认修改方案');
  assert.equal(calls.length,1);
  const parts=calls[0].messages.find(m=>m.role==='user'&&Array.isArray(m.content))?.content;
  assert.ok(parts?.some(p=>p.type==='image_url'&&p.image_url.url.startsWith('data:image/')));
  assert.match(JSON.stringify(parts),/short_video_feedback_reference/);
  assert.match(JSON.stringify(parts),/样片里的红色镜头/);
  assert.equal(calls[0].tools?.length??0,0);
  const {messages}=await host.api('/snapshot',{projectId:project.id});
  assert.deepEqual(messages.find(m=>m.id==='feedback').shortVideoRef,ref);
  assert.doesNotMatch(JSON.stringify(messages),/shortVideoContext|样片里的红色镜头/);
  // The scope belongs to one turn only. An ordinary follow-up has its own tools.
  await host.api('/ask',{id:'ordinary',source:'web',text:'其他项目提问',projectScoped:true,expectedProject,imageIds:[image.id]});
  await host.until(async()=>['failed','completed'].includes((await host.api('/result',{id:'ordinary'})).status));
  assert.ok(calls[1]?.tools?.length>0);
  assert.equal((await host.api('/result',{id:'ordinary'})).status,'completed');
});
