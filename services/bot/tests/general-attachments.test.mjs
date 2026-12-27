import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync,truncateSync,symlinkSync,realpathSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {createControls} from '../controls.mjs';
import {requestContent} from '../desktop/tools.mjs';
import {captureTaskInputs,prepareDocuments,validateGeneralInputs} from '../tasks/documents.mjs';
import {stageTaskInputs} from '../tasks/inputs.mjs';

const wav = Buffer.from('RIFF0000WAVEfmt test payload');
async function fixture(t) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-general-attachments-')));
  const workspace=join(home,'base'),ops=new Operations({home,workspace});
  const store=new ProjectStore({ops,home,workspace});
  const sessions={capture:()=>({sessionId:'s'}),activate:async()=>({sessionId:'s'})};
  const context={capture:()=>({kind:'none'}),restore:()=>{}};
  const projects=new ProjectService({ops,store,sessions,context,router:{classify:()=>assert.fail('attachments are scoped')}});
  const requests=new Requests(ops,async(record,current)=>{
    await projects.bind(record,current);
    return {text:'ok'};
  },{admit:entry=>projects.admit(entry)});
  const handle=createControls({ops,requests,projects,context});
  t.after(async()=>{await requests.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const create=async(actionId,sceneId='general')=>(await handle('/project-action',{action:'create',actionId,name:'临时测试',sceneId})).result;
  const project=await create('general');
  const {state}=await handle('/project-action',{action:'select',actionId:'select',projectId:project.id});
  const upload=(params={},bytes=wav)=>handle('/project-asset-upload',{
    filename:'音乐 节拍.WAV',actionId:'music',projectId:project.id,...params,stream:Readable.from([bytes.subarray(0,3),bytes.subarray(3)]),
  });
  const ask=(ids,changes={})=>handle('/ask',{id:'music-turn',text:'制作一段灯光效果。',source:'web',projectScoped:true,
    expectedProject:{projectId:project.id,revision:state.revision},assetIds:ids,...changes});
  return {home,ops,requests,store,project,upload,ask,handle,create};
}

test('general attachment receipt binds a single immutable input to a turn without modifying user instructions',async t=>{
  const {project,upload,store,ask,requests,ops,handle}=await fixture(t);
  const music=await upload(),doc=await upload({filename:'说明.txt',actionId:'text'},Buffer.from('请看这段文字'));
  assert.equal(music.relativePath,'inputs/音乐_节拍.wav');
  assert.equal((await upload()).reference.id,music.reference.id);
  assert.equal(store.references(project.id).length,2);
  assert.deepEqual(readFileSync(music.path),wav);
  const preview=await handle('/project-media-preview',{projectId:project.id,path:music.relativePath});
  assert.equal(preview.contentType,'audio/wav');
  await assert.rejects(handle('/project-media-preview',{projectId:project.id,path:doc.relativePath}),/unsupported_project_media/);
  const ids=[music.reference.id,doc.reference.id];
  const submitted=await ask(ids);await requests.active?.work;
  const turn=ops.request(submitted.id);
  assert.equal(turn.status,'completed',turn.error);
  assert.equal(turn.projectId,project.id);
  assert.equal(turn.input,'制作一段灯光效果。');
  const [text,reference]=requestContent(turn);
  assert.equal(text.text,turn.input);
  assert.deepEqual(JSON.parse(reference.text).files.map(f=>f.path),[music.relativePath,doc.relativePath]);
  assert.ok(!reference.text.includes(project.workspace));
  assert.equal((await ask(ids)).duplicate,true);
  await assert.rejects(ask([...ids].reverse()),/request_conflict/);
  await assert.rejects(ask(undefined),/request_conflict/);
  await assert.rejects(upload({},Buffer.concat([wav,Buffer.from('changed')])),/project_action_conflict/);
  writeFileSync(music.path,'changed');
  await assert.rejects(upload(),/project_asset_changed/);
  await assert.rejects(ask(ids,{id:'changed'}),/project_asset_changed/);
  assert.equal(readdirSync(join(project.workspace,'inputs')).length,2);
});

test('general attachments reject bad signatures, forged receipts and cross-project selections',async t=>{
  const {create,project,upload,ask,handle}=await fixture(t);
  for(const filename of ['bad.wav','bad.mp3','bad.m4a','bad.aac','bad.ogg','bad.flac','bad.docx','bad.pdf'])
    await assert.rejects(upload({filename},Buffer.from('not-a-media-file')),/invalid_project_asset_content/);
  await assert.rejects(upload({filename:'../bad.wav'}),/invalid_project_asset_name/);
  await assert.rejects(upload({filename:'bad.sh'}),/unsupported_project_asset_type/);
  await assert.rejects(upload({slot:'template'}),/unsupported_project_asset_type/);
  await assert.rejects(upload({projectId:(await create('film','film')).id}),/unsupported_project_asset_type/);
  await assert.rejects(handle('/project-reference',{source:{kind:'chat_upload'}}),/invalid_project_reference_source/);
  const second=await create('another'),file=await upload({projectId:second.id});
  await assert.rejects(ask([file.reference.id]),/project_asset_changed/);
  await assert.rejects(ask([file.reference.id,file.reference.id]),/invalid_project_attachments/);
  assert.deepEqual(readdirSync(join(project.workspace,'inputs')),[]);
});

test('larger project media can be staged and handed off, but ordinary input limits and version checks remain',async t=>{
  const {project,home}=await fixture(t);
  const source=project.workspace,file='inputs/large.wav',inputFiles=[file],workspaceMode='general';
  mkdirSync(join(source,'inputs'));
  const path=join(source,file);
  writeFileSync(path,wav);truncateSync(path,21*1024*1024);
  const inputSnapshot=captureTaskInputs(source,inputFiles);
  const worker=await prepareDocuments({source,home:join(home,'worker'),mode:'edit',inputSnapshot,inputFiles,workspaceMode});
  assert.equal(worker.inputBaseline[file].sha256,inputSnapshot.files[0].sha256);
  const video=join(source,'inputs/large.mp4');
  writeFileSync(video,Buffer.from('0000ftypisom0000'));truncateSync(video,21*1024*1024);
  const item={reportId:'r',artifactId:'a',name:'previous/large.mp4',path:video,sha256:captureTaskInputs(source,['inputs/large.mp4']).files[0].sha256};
  assert.throws(()=>stageTaskInputs({workspace:worker,inputs:[item]}),/task_dependency_artifact_changed/);
  stageTaskInputs({workspace:worker,inputs:[{...item,primaryVideo:true}]});
  assert.equal(worker.inputBaseline[item.name].sha256,item.sha256);
  writeFileSync(path,'new bytes');
  await assert.rejects(prepareDocuments({source,home:join(home,'other-worker'),mode:'edit',inputSnapshot,inputFiles,workspaceMode}),/task_inputs_changed/);
  for(const name of ['inputs/spoof.mp4','inputs/notes.txt','outside.wav']){
    const target=join(source,name);writeFileSync(target,name==='outside.wav'?wav:Buffer.from('invalid'));truncateSync(target,21*1024*1024);
    assert.throws(()=>validateGeneralInputs(source,[name]),/invalid_document_inputs/);
  }
  symlinkSync(video,join(source,'inputs/link.mp4'));
  assert.throws(()=>validateGeneralInputs(source,['inputs/link.mp4']),/invalid_document_inputs/);
});
