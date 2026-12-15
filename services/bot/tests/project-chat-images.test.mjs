import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {ProjectService} from '../projects/service.mjs';
import {CHAT_IMAGE_MAX_BYTES} from '../chat-image-spec.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYebcDAAQRAf+GrCQkAAAAAElFTkSuQmCC','base64');

function fixture(t,extra={}){
  const home=mkdtempSync(join(tmpdir(),'nova-chat-images-')),ops=new Operations({home,workspace:home});
  const state={focus:'work',projectId:'film',revision:1};
  const projects=new ProjectService({ops,store:{state:()=>({...state}),get:id=>({id,workspace:home,revision:1}),context:id=>({project:{id}})},
    sessions:{capture:()=>({cwd:home,sessionId:'s'})},context:{capture:()=>({kind:'none'})},
    router:{classify:()=>assert.fail('current-chat images must stay bound to this project')}});
  const requests=new Requests(ops,async(record,current)=>{
    await projects.bind(record,current);
    return {text:'received'};
  },{admit:entry=>projects.admit(entry)});
  const handle=createControls({ops,projects,requests,...extra});
  const send=body=>handle('/ask',{source:'web',webClient:true,id:'one',text:'比较构图',expectedProject:{projectId:'film',revision:1},...body});
  const upload=(name,value=png)=>handle('/project-chat-image-upload',{projectId:state.projectId,filename:name,stream:Readable.from([value])});
  t.after(async()=>{await requests.close();ops.close();rmSync(home,{recursive:true,force:true});});
  return {home,ops,requests,state,handle,send,upload};
}

test('chat images stay immutable, project-scoped and ordered through admission, replay and restart',async t=>{
  const {home,state,requests,ops,send,handle,upload}=fixture(t);
  const one=await upload('镜头 01.png'),two=await upload('镜头 02.png');
  assert.equal((await upload('镜头 01.png')).id,one.id);
  assert.equal(ops.db.prepare('SELECT count(*) AS n FROM project_chat_image').get().n,2);
  const imageIds=[two.id,one.id];
  const submitted=await send({imageIds,text:''});await requests.active?.work;
  const stored=ops.request(submitted.id);
  assert.equal(stored.status,'completed');
  assert.equal(stored.input,'请分析这些参考图片。');
  assert.equal(stored.projectId,'film');
  assert.deepEqual(stored.images,[two,one]);
  assert.ok(!JSON.stringify(stored).includes(png.toString('base64')));
  assert.equal((await send({imageIds,text:''})).duplicate,true);
  await assert.rejects(send({imageIds:[one.id,two.id],text:''}),/request_conflict/);
  await assert.rejects(send({text:stored.input}),/request_conflict/);
  const reopened=new Operations({home,workspace:home});
  try{
    const preview=await createControls({ops:reopened,projects:{store:{get:()=>({})}}})('/project-chat-image-preview',{projectId:'film',id:one.id});
    assert.deepEqual(preview.bytes,png);assert.equal(preview.contentType,'image/png');
  }finally{reopened.close();}
  state.projectId='other';
  await assert.rejects(handle('/project-chat-image-preview',{projectId:'other',id:one.id}),/chat_image_not_found/);
  await assert.rejects(send({id:'other-request',expectedProject:{projectId:'other',revision:1},imageIds}),/chat_image_not_found/);
  await assert.rejects(send({imageIds,text:''}),/project_state_changed/);
  assert.notEqual((await upload('镜头 01.png')).id,one.id);
});

test('invalid format, traversal, image count and byte limits fail before any model work',async t=>{
  const {ops,requests,state,upload,send,handle}=fixture(t);
  await assert.rejects(upload('note.png',Buffer.from('not an image')),/invalid_chat_image/);
  await assert.rejects(upload('file.webp'),/invalid_chat_image/);
  await assert.rejects(upload('../outside.png'),/invalid_chat_image_name/);
  await assert.rejects(upload('large.png',Buffer.alloc(CHAT_IMAGE_MAX_BYTES+1)),/chat_image_too_large/);
  const file=await upload('valid.png');
  await assert.rejects(send({imageIds:Array(5).fill(file.id)}),/invalid_chat_image_selection/);
  await assert.rejects(send({imageIds:[file.id,file.id]}),/invalid_chat_image_selection/);
  const large=Buffer.alloc(7*1024*1024);png.copy(large);
  const a=await upload('a.png',large),b=await upload('b.png',large);
  await assert.rejects(send({imageIds:[a.id,b.id]}),/chat_images_too_large/);
  assert.equal(ops.list('request').length,0);
  assert.equal(requests.active,undefined);
  ops.db.prepare('UPDATE project_chat_image SET data=? WHERE id=?').run(Buffer.from('corrupt'),file.id);
  await assert.rejects(handle('/project-chat-image-preview',{projectId:'film',id:file.id}),/chat_image_changed/);
  state.focus='daily';
  await assert.rejects(upload('other.png'),/project_state_changed/);
});

test('decode failures and unsupported text models leave the message available for a fresh send',async t=>{
  let provider='deepseek',valid=false;
  const {ops,requests,upload,send}=fixture(t,{
    activeModelProvider:()=>({id:provider}),
    validateChatImage:async input=>{
      assert.deepEqual(input.data,png);assert.equal(input.mediaType,'image/png');
      if(!valid)throw Error('decode failure from image backend');
    }
  });
  await assert.rejects(upload('template.png'),/invalid_chat_image/);
  assert.equal(ops.db.prepare('SELECT count(*) AS n FROM project_chat_image').get().n,0);
  valid=true;
  const image=await upload('template.png'),body={imageIds:[image.id]};
  await assert.rejects(send(body),/chat_image_model_unsupported/);
  assert.equal(ops.list('request').length,0);
  provider='google';
  await send(body);await requests.active?.work;
  provider='deepseek';
  assert.equal((await send(body)).duplicate,true);
  assert.equal(ops.list('request').length,1);
});

test('the browser upload and preview carry exact bytes through the authenticated binary endpoints',async t=>{
  const {home,handle}=fixture(t);
  const server=createBridge({token:'unused',web:{assets:home},handle});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const browser={Origin:origin,'X-OpenNova-Web':'1','Content-Type':'application/json'};
  const session=await fetch(origin+'/web/session',{method:'POST',headers:browser,body:'{}'});
  const headers={...browser,Cookie:session.headers.get('set-cookie').split(';')[0],'X-OpenNova-CSRF':(await session.json()).csrf};
  const upload=extra=>fetch(origin+'/web/upload/project-chat-image',{method:'POST',headers:{...headers,'Content-Type':'image/png',
    'X-OpenNova-Project-Id':'film','X-OpenNova-Filename':encodeURIComponent('参考.png'),...extra},body:png});
  assert.equal((await upload({'X-OpenNova-CSRF':'invalid'})).status,403);
  const uploaded=await upload();
  assert.equal(uploaded.status,200);
  const meta=await uploaded.json();
  assert.equal(meta.name,'参考.png');
  const preview=await fetch(origin+'/web/api/project-chat-image-preview',{method:'POST',headers,body:JSON.stringify({projectId:'film',id:meta.id})});
  assert.equal(preview.status,200);assert.equal(preview.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),png);
});
