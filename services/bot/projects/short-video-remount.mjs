/** Verify an idle short video after macOS renumbers the volume. Never migrate on a read. */
import {constants,lstatSync,realpathSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {basename,dirname,join} from 'node:path';
import {signature} from '../tasks/artifact-hash.mjs';
import {shortVideoUploadIdentity} from './assets.mjs';
import {currentVideoDirectory} from './short-video-files.mjs';
import {digest,ensure,identifier} from './short-video-model.mjs';

const changed='project_asset_changed';
const unavailable='project_directory_unavailable';

// Run on every use, including cache hits. In particular, an upload may have
// been removed or moved to another project without changing any file bytes.
function inspect(projects,w,binding){
  const project=projects.store.active(w.projectId);
  const base=join(binding.workspace,'short-video');
  const media=join(base,'media');
  const files=[];
  try{
    for(const [id,asset] of Object.entries(w.assets)){
      const {path,type,size,sha256}=asset;
      ensure(identifier(id)===asset.id&&typeof sha256==='string'&&/^[a-f0-9]{64}$/.test(sha256),changed);
      if(asset.upload){
        ensure(asset.upload===true&&dirname(path)===join(binding.workspace,'inputs'),changed);
        const source=shortVideoUploadIdentity(projects,project,id);
        ensure(source.path===path&&source.sha256===sha256&&source.type===type&&source.version.size===size&&
          (source.version.dev===undefined||source.version.dev===w.dev),changed);
      }else{
        const folder=dirname(path);
        ensure(folder===media||(dirname(folder)===base&&/^export-v[1-9]\d*-[a-f0-9]{8}$/.test(basename(folder))),changed);
      }
      ensure(realpathSync(path)===path,changed);
      const s=lstatSync(path);
      ensure(s.isFile()&&s.dev===binding.dev&&s.size===size&&asset.signature===signature({...s,dev:w.dev}),changed);
      files.push({id,path,sha256,stamp:signature(s),birth:s.birthtimeMs});
    }
  }catch{throw Error(changed);}
  // No file proof means no automatic reassignment of a saved project.
  ensure(files.length>0,unavailable);
  return files;
}

async function verifyContents(files,signal){
  const buffer=Buffer.allocUnsafe(1024*1024);
  try{
    for(const {path,sha256,stamp,birth} of files){
      signal.throwIfAborted();
      const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const before=await file.stat();
        ensure(before.isFile()&&signature(before)===stamp&&before.birthtimeMs===birth,changed);
        const hash=createHash('sha256');
        let remaining=before.size;
        while(remaining){
          signal.throwIfAborted();
          const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,remaining));
          ensure(bytesRead>0,changed);
          hash.update(buffer.subarray(0,bytesRead));
          remaining-=bytesRead;
        }
        ensure(hash.digest('hex')===sha256&&signature(await file.stat())===stamp,changed);
      }finally{await file.close();}
    }
  }catch{signal.throwIfAborted();throw Error(changed);}
}

// A cache entry attests only to the content hashes for one exact set of
// observed identities. Never keep a workflow or file handle in this cache.
export function createVideoRemountCheck({projects,workers,signal}){
  const verified=new Map(),pending=new Map();
  function restore(w){
    signal.throwIfAborted();
    const id=w.projectId,binding=currentVideoDirectory(projects,id,w);
    if(binding.dev===w.dev)return;
    ensure(Number.isSafeInteger(w.dev)&&w.dev>=0&&w.birthtimeMs>0&&w.ino>0&&
      w.status==='ready'&&!w.job&&!workers.has(id),unavailable);
    const files=inspect(projects,w,binding);
    const key=digest([id,w.revision,w.dev,binding,files]);
    if(verified.get(id)===key){
      // Only a freshly loaded in-memory copy is updated. The normal action
      // transaction is the first point at which these fields can be saved.
      for(const f of files)w.assets[f.id].signature=f.stamp;
      w.dev=binding.dev;
      return;
    }
    const scan=pending.get(id);
    if(scan){
      ensure(scan.key===key,changed);
      return scan.promise;
    }
    const promise=verifyContents(files,signal).then(()=>{
      signal.throwIfAborted();
      if(verified.size>=8)verified.delete(verified.keys().next().value);
      verified.set(id,key);
    }).finally(()=>pending.delete(id));
    pending.set(id,{key,promise});
    return promise;
  }
  async function close(){
    await Promise.allSettled([...pending.values()].map(x=>x.promise));
    verified.clear();
  }
  return {restore,close};
}
