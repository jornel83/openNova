/** Project-owned music jobs. State reads and recovery never dispatch a new job. */
import {randomUUID} from 'node:crypto';
import {constants,copyFileSync,linkSync,lstatSync,realpathSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {sparkMusicModel} from '../images/spark-api.mjs';
import {filmArtifactFileStatus} from '../tasks/film-production.mjs';
import {digest,musicProfile,musicTransport} from './music-spark.mjs';

const changed=()=>{throw Error('music_changed');};
const invalid=()=>{throw Error('music_invalid');};
const identifier=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
const active=job=>job.status==='queued'||job.status==='running';
const errorCode=error=>/^(?:music_|spark_)[a-z_]{1,80}$/.test(error.message)?error.message:'music_unavailable';
const actions={
  generate:['prompt','lyrics','seconds','seed','mediaBinding'],
  resume:['id'],
  save:['id','sha256'],
};
function config({prompt,lyrics='',seconds,seed}){
  if(typeof prompt!=='string'||typeof lyrics!=='string'||!prompt.isWellFormed()||!lyrics.isWellFormed()||
      !Number.isSafeInteger(seconds)||seconds<10||seconds>600||!Number.isSafeInteger(seed)||seed<0||seed>2147483647)invalid();
  prompt=prompt.trim();lyrics=lyrics.trim();
  if(!prompt||[...prompt,...lyrics].length>4096||(prompt+lyrics).includes('\0'))invalid();
  return {prompt,lyrics,seconds,seed};
}
function binding(projects,projectId,job){
  try{
    const project=projects.store.active(projectId),workspace=project.workspace;
    if(project.sceneId!=='social'||workspace!==realpathSync(workspace))throw Error();
    const stat=lstatSync(workspace);
    if(!stat.isDirectory()||job&&(workspace!==job.workspace||stat.ino!==job.ino||stat.birthtimeMs!==job.birthtimeMs))throw Error();
    return {projectId,workspace,ino:stat.ino,birthtimeMs:stat.birthtimeMs};
  }catch{throw Error('music_project_unavailable');}
}
function version({id,version,prompt,lyrics,seconds,seed,status,phase,error,createdAt,updatedAt,artifact}){
  return {id,version,prompt,lyrics,seconds,seed,status,phase,error,createdAt,updatedAt,
    ...(artifact?{name:artifact.name,size:artifact.size,sha256:artifact.sha256,frames:artifact.frames}:{})};
}
function verified(file){
  const stat=lstatSync(file.path,{throwIfNoEntry:false});
  if(!stat?.isFile()||filmArtifactFileStatus(file)!=='available')throw Error('music_file_changed');
  const {dev,ino,size,mtimeMs,ctimeMs}=stat;
  return {dev,ino,size,mtimeMs,ctimeMs};
}
// Stage on the destination volume and publish without replacing another file.
// Only an interrupted project delivery can adopt an existing, matching WAV.
function publish(source,path,{bytes,sha256},recover){
  const file={path,size:bytes,sha256};
  if(recover&&lstatSync(path,{throwIfNoEntry:false})){
    verified(file);
    return file;
  }
  const temporary=path+'.'+randomUUID()+'.tmp';
  try{
    copyFileSync(source,temporary,constants.COPYFILE_EXCL);
    try{
      verified({...file,path:temporary});
      linkSync(temporary,path);
    }finally{unlinkSync(temporary);}
    verified(file);
    return file;
  }catch(error){
    if(error.message==='music_file_changed')throw error;
    throw Error('music_save_failed');
  }
}

export function createMusicService({home,ops,projects,events,request,pollMs=5000}){
  const {db}=ops,controller=new AbortController(),{signal}=controller;
  const transport=musicTransport({home,request,signal});
  const pending=new Map();
  const list=db.prepare("SELECT body FROM records WHERE kind='music_job' AND json_extract(body,'$.projectId')=? ORDER BY rowid DESC");
  const lookup=db.prepare('SELECT body FROM records WHERE id=?');
  const read=id=>JSON.parse(lookup.get(id)?.body??'null');
  const jobs=projectId=>list.all(projectId).map(row=>JSON.parse(row.body));
  function state(body){
    const projectId=body?.projectId;
    if(!identifier(projectId)||Object.keys(body).some(k=>k!=='projectId'))invalid();
    if(projects.store.get(projectId).sceneId!=='social')throw Error('music_project_unavailable');
    const rows=jobs(projectId);
    let configured=false;
    try{configured=!!musicProfile(home);}catch{/* Offline projects retain their playable versions. */}
    return {projectId,revision:rows.reduce((sum,v)=>sum+v.revision,0),configured,versions:rows.map(version)};
  }
  function update(job,fields){
    if(signal.aborted)return;
    Object.assign(job,fields,{revision:job.revision+1,updatedAt:Date.now()});
    ops.put(job);
    if(!active(job))events?.publish('delivery.updated',{projectId:job.projectId});
  }
  function check(job){
    signal.throwIfAborted();
    binding(projects,job.projectId,job);
  }
  async function follow(job,fresh){
    let failures=0;
    while(!signal.aborted){
      try{
        check(job);
        await transport.check(job);
        check(job);
        const submit=fresh;
        if(submit){
          // Persist the one-way boundary before the first PUT, including
          // crashes before the server can acknowledge the request.
          update(job,{phase:'submitting'});
          fresh=false;
        }
        const result=await transport.query(job,submit);
        check(job);
        if(result.phase!==job.phase||result.status!==job.status||job.error)update(job,{error:undefined,...result});
        if(result.status==='failed')return;
        if(result.output){
          const source=await transport.download(job);
          check(job);
          const name='音乐-v'+job.version+'-'+job.id.slice(6,14)+'.wav';
          const artifact=publish(source,join(job.workspace,name),result.output,true);
          update(job,{status:'succeeded',phase:'completed',finishedAt:Date.now(),
            artifact:{...artifact,format:'wav',name,frames:result.output.frames}});
          try{unlinkSync(source);}catch{/* The project copy is already verified and published. */}
          return;
        }
        failures=0;
      }catch(error){
        if(signal.aborted)return;
        const code=errorCode(error);
        if(fresh||code==='spark_api_expired'){
          update(job,{status:'failed',phase:'failed',error:code});
          return;
        }
        if(code!=='spark_api_unavailable'||++failures>=3){
          const unknown=code==='spark_submit_unconfirmed'||code==='spark_api_missing';
          update(job,{status:'paused',phase:unknown?'manual_check':job.phase,error:unknown?'spark_submit_unconfirmed':code});
          return;
        }
      }
      await delay(pollMs,{},{signal});
    }
  }
  function schedule(job,fresh=false){
    if(pending.has(job.id))return;
    const run=follow(job,fresh).catch(error=>{
      if(!signal.aborted)update(job,{status:'paused',error:errorCode(error)});
    }).finally(()=>pending.delete(job.id));
    pending.set(job.id,run);
  }
  function recover(){
    const rows=db.prepare("SELECT body FROM records WHERE kind='music_job' AND json_extract(body,'$.status') IN ('queued','running')").all();
    for(const {body} of rows){
      const job=JSON.parse(body);
      if(pending.has(job.id))continue;
      if(job.phase==='preparing')update(job,{status:'failed',phase:'failed',error:'spark_music_preflight_failed'});
      else schedule(job);
    }
  }
  function file(projectId,id,sha256){
    if(!identifier(projectId)||!identifier(id)||typeof sha256!=='string'||!/^[0-9a-f]{64}$/.test(sha256))invalid();
    const job=read(id),artifact=job?.artifact;
    if(job?.kind!=='music_job'||job.projectId!==projectId||job.status!=='succeeded'||
      artifact?.sha256!==sha256||artifact.path!==join(job.workspace,artifact.name))changed();
    binding(projects,projectId,job);
    return {...artifact,version:verified(artifact),contentType:'audio/wav'};
  }
  function media(body){
    if(!body||Object.keys(body).some(k=>!['projectId','id','sha256'].includes(k)))invalid();
    return file(body.projectId,body.id,body.sha256);
  }
  async function action(body,pickDirectory){
    const {expectedProject,action,actionId,revision,id,sha256}=body??{};
    if(!expectedProject||!identifier(actionId)||!Number.isSafeInteger(revision)||!Object.hasOwn(actions,action)||
      Object.keys(body).some(k=>!['action','actionId','expectedProject','revision',...actions[action]].includes(k)))invalid();
    const {projectId,focus}=projects.validateExpected(expectedProject);
    if(focus!=='work')throw Error('project_state_changed');
    const target=binding(projects,projectId);
    const input=action==='generate'?config(body):{id,sha256};
    // Bind an interactive selection to the identity shown to its user.
    // Older requests, including a saved soundtrack, have the old fingerprint.
    if(body.mediaBinding!==undefined){
      if(typeof body.mediaBinding!=='string'||!/^[a-f0-9]{64}$/.test(body.mediaBinding))invalid();
      input.mediaBinding=body.mediaBinding;
    }
    const receipt={id:'music-action-'+digest(actionId),kind:'music_action',projectId,
      fingerprint:digest(JSON.stringify([projectId,action,input]))};
    const previous=read(receipt.id);
    if(previous){
      if(previous.kind!=='music_action'||previous.fingerprint!==receipt.fingerprint)changed();
      if(action==='save'&&!previous.result)throw Error('music_busy');
      return {...state({projectId}),...previous.result};
    }
    const current=state({projectId});
    if(current.revision!==revision)changed();
    if(action==='save'){
      if(!pickDirectory)throw Error('directory_picker_unavailable');
      const source=file(projectId,id,sha256);
      ops.put(receipt);
      try{
        const picked=await pickDirectory('选择音乐另存目录');
        let result={cancelled:true};
        if(!picked?.cancelled){
          signal.throwIfAborted();
          projects.validateExpected(expectedProject);
          const latest=file(projectId,id,sha256);
          if(latest.path!==source.path)changed();
          const directory=realpathSync(picked.directory),name=source.name;
          const saved=publish(source.path,join(directory,name),{bytes:source.size,sha256},false);
          result={saved:{name,path:saved.path}};
        }
        ops.put({...receipt,result});
        return {...state({projectId}),...result};
      }catch(error){
        if(!signal.aborted)ops.put({...receipt,result:{cancelled:true}});
        if(['music_file_changed','project_state_changed','music_project_unavailable','music_changed'].includes(error.message))throw error;
        throw Error('music_save_failed');
      }
    }
    if(current.versions.some(active))throw Error('music_busy');
    const fresh=action==='generate';
    const identity=musicProfile(home);
    let job;
    if(fresh){
      if(input.mediaBinding&&input.mediaBinding!==identity)throw Error('spark_api_settings_changed');
      delete input.mediaBinding;
      const now=Date.now();
      job={...target,...input,id:'music_'+randomUUID().replaceAll('-',''),operation:'music_generate',kind:'music_job',
        model:sparkMusicModel,identity,status:'queued',phase:'preparing',version:current.versions.length+1,revision:1,createdAt:now,updatedAt:now};
    }else{
      if(!identifier(id))invalid();
      job=read(id);
      if(job?.kind!=='music_job'||job.projectId!==projectId||job.status!=='paused'||pending.has(id))changed();
      if(identity!==job.identity)throw Error('spark_api_identity_changed');
      check(job);
      Object.assign(job,{status:'queued',phase:'checking',revision:job.revision+1,updatedAt:Date.now(),error:undefined});
    }
    projects.store.transaction(()=>{
      ops.put(job);
      ops.put({...receipt,jobId:job.id});
    });
    schedule(job,fresh);
    return state({projectId});
  }
  async function close(){
    controller.abort();
    await Promise.allSettled(pending.values());
  }
  return {state,action,media,recover,close};
}
