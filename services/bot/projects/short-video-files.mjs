import {constants,copyFileSync,lstatSync,realpathSync,mkdirSync,writeFileSync} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {verifyShortVideoUpload} from './assets.mjs';
import {identifier,ensure} from './short-video-model.mjs';
import {displayShortVideoUrl,stripShortVideoLinkSecrets} from './short-video-plan-sources.mjs';
import {fileHash,signature} from '../tasks/artifact-hash.mjs';

export function currentVideoDirectory(projects,id,prior){
  const project=projects.store.active(identifier(id));
  ensure(project.sceneId==='social','invalid_project_scene');
  const {workspace}=project;
  const stat=lstatSync(workspace,{throwIfNoEntry:false});
  ensure(stat?.isDirectory()&&realpathSync(workspace)===workspace&&(!prior||
    (workspace===prior.workspace&&stat.ino===prior.ino&&stat.birthtimeMs===prior.birthtimeMs)),'project_directory_unavailable');
  return {workspace,ino:stat.ino,dev:stat.dev,birthtimeMs:stat.birthtimeMs};
}

// In-flight work must keep the original device, including across awaits.
export function projectBinding(projects,id,prior){
  const binding=currentVideoDirectory(projects,id,prior);
  ensure(!prior||binding.dev===prior.dev,'project_directory_unavailable');
  return binding;
}

function directory(parent,name){
  const path=join(parent,name);
  mkdirSync(path,{recursive:true,mode:0o700});
  ensure(realpathSync(path)===path&&lstatSync(path).isDirectory(),'invalid_project_path');
  return path;
}
function describe(path,type,id,sha256){
  const stat=lstatSync(path,{throwIfNoEntry:false});
  ensure(stat?.isFile()&&realpathSync(path)===path,'project_asset_changed');
  const hash=sha256??fileHash(path);
  ensure(signature(stat)===signature(lstatSync(path)),'project_asset_changed');
  return {id,path,type,name:basename(path),size:stat.size,sha256:hash,signature:signature(stat)};
}

export function materialLibrary(projects,w){
  const check=()=>projectBinding(projects,w.projectId,w);
  function register(id,image){
    check();
    const data=verifyShortVideoUpload(projects,projects.store.active(w.projectId),identifier(id));
    ensure(!image||data.type.startsWith('image/'));
    w.assets[id]={...describe(data.path,data.type,id,data.sha256),upload:true,name:data.name};
    return {id,name:data.name,type:data.type};
  }
  function get(id){
    check();
    ensure(Object.hasOwn(w.assets,identifier(id)),'project_asset_changed');
    const asset=w.assets[id];
    const stat=lstatSync(asset.path,{throwIfNoEntry:false});
    ensure(stat?.isFile()&&signature(stat)===asset.signature&&realpathSync(asset.path)===asset.path,'project_asset_changed');
    if(asset.upload){
      const ref=projects.store.reference(id);
      ensure(ref.status==='active'&&ref.projectId===w.projectId&&ref.path===asset.path&&ref.source?.sha256===asset.sha256,'project_asset_changed');
    }
    return asset;
  }
  function record(path,type,id=randomUUID()){
    check();
    ensure(dirname(path).startsWith(join(w.workspace,'short-video')+'/')&&realpathSync(path)===path,'invalid_project_path');
    w.assets[id]=describe(path,type,id);
    return id;
  }
  function newFile(id,ext){
    check();
    return join(directory(directory(w.workspace,'short-video'),'media'),identifier(id)+ext);
  }
  function media(id){
    const {size,type:contentType,path,signature:expected}=get(id);
    ensure(/^(image|video)\//.test(contentType)||['application/x-subrip','application/json','text/csv'].includes(contentType));
    const stat=lstatSync(path,{throwIfNoEntry:false});
    ensure(stat?.isFile()&&signature(stat)===expected&&realpathSync(path)===path,'project_asset_changed');
    const {dev,ino,mtimeMs,ctimeMs}=stat;
    return {path,size,contentType,version:{dev,ino,size,mtimeMs,ctimeMs}};
  }
  function publish(version){
    if(version.saved)return;
    const video=get(version.video),sub=get(version.subtitles);
    const folder=directory(directory(w.workspace,'short-video'),'export-v'+version.number+'-'+randomUUID().slice(0,8));
    const copy=(asset,name)=>{
      const path=join(folder,name);
      copyFileSync(asset.path,path,constants.COPYFILE_EXCL);
      ensure(fileHash(path)===asset.sha256,'project_asset_changed');
      return record(path,asset.type);
    };
    const mp4=copy(video,'成片.mp4'),srt=copy(sub,'字幕.srt'),cover=copy(get(version.cover),'封面.jpg');
    const plan=join(folder,'制作单.json');
    const {number,brief,research,direction,board,captions,music,request,width,height}=version;
    const ids=new Set([...brief.files.map(f=>f.id),...board.shots.flatMap(s=>[s.media,s.raw,s.keyframe?.image,s.insert?.media,s.insert?.raw,s.insert?.anchor].filter(Boolean)),
      ...Object.values(board.looks).flatMap(l=>[l.image,...l.history.map(h=>h.image)])]);
    const sources=[...ids].map(id=>{
      const {name,upload,sha256}=w.assets[id];
      return {id,name,origin:upload?'用户上传':'AI 生成',sha256};
    });
    const safeBrief={...brief,url:displayShortVideoUrl(brief.url)};
    const redact=(_,value)=>typeof value==='string'?stripShortVideoLinkSecrets(value):value;
    const {fps,timings=[],composeMs,coverAt}=version;
    const extra={};
    if(version.clean)extra.clean=copy(get(version.clean),'无新增字幕版.mp4');
    if(version.decisions||version.clean||timings.some(t=>t.inference||t.kind==='pickups'||t.kind==='frames')){
      const path=join(folder,'逐镜生成耗时.csv');
      const rows=[['任务','镜号','模型','请求秒数','开始时间','完成时间','耗时秒','首帧耗时秒','排队下限秒','排队上限秒','推理秒','母片取回秒','本版采用']];
      const labels={frames:'分镜首帧',shots:'主镜',pickups:'补拍',compose:'重做',looks:'定妆',candidate:'改图'};
      for(const t of timings)rows.push([labels[t.kind]??'其他',Number.isInteger(t.index)?t.index+1:'',t.method,t.requested,
        new Date(t.startedAt).toISOString(),new Date(t.endedAt).toISOString(),t.elapsed,t.firstFrame,t.queueMin,t.queueMax,
        t.inference,t.masterTransfer,ids.has(t.media)?'是':'否']);
      rows.push(['本地合成','','','','','',composeMs/1000]);
      writeFileSync(path,'\ufeff'+rows.map(row=>row.join(',')).join('\r\n')+'\r\n',{flag:'wx',mode:0o600});
      extra.csv=record(path,'text/csv');
    }
    writeFileSync(plan,JSON.stringify({number,brief:safeBrief,research,direction,board,sources,captions,music,request,width,height,
      fps,timings,composeMs,coverAt,decisions:version.decisions,aiGenerated:timings.some(t=>ids.has(t.media)),hasCleanVersion:!!version.clean},redact,2),
      {flag:'wx',mode:0o600});
    version.saved={folder,mp4,srt,cover,...extra,plan:record(plan,'application/json')};
  }
  return {check,register,get,record,newFile,media,publish};
}

