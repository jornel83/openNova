// Only private, hash-verified input copies are handed to FFmpeg. The approved
// material can be replaced while the editor is open without changing this run.
import {constants,createReadStream} from 'node:fs';
import {copyFile,lstat,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {extname,join,resolve,sep} from 'node:path';

export async function stageFilmEditFiles(root,directory,plan,signal){
  const staged=new Map();
  for(const input of plan.inputs){
    signal?.throwIfAborted();
    const prior=staged.get(input.path);
    if(prior){
      if(prior.sha256!==input.sha256)throw Error('film_edit_input_changed:'+input.shotId);
      continue;
    }
    const source=resolve(root,input.path);
    const path=join(directory,staged.size+extname(source));
    try{
      if(!source.startsWith(root+sep)||await realpath(source)!==source)throw Error();
      const stat=await lstat(source);
      if(!stat.isFile()||stat.size!==input.size)throw Error();
      await copyFile(source,path,constants.COPYFILE_FICLONE|constants.COPYFILE_EXCL);
      const hash=createHash('sha256');
      for await(const chunk of createReadStream(path,{signal}))hash.update(chunk);
      if(hash.digest('hex')!==input.sha256)throw Error();
    }catch(error){
      signal?.throwIfAborted();
      throw Error((error.code==='ENOENT'?'film_edit_input_missing:':'film_edit_input_changed:')+input.shotId);
    }
    staged.set(input.path,{path,sha256:input.sha256});
  }
  function stagedPath(path){
    const source=staged.get(path);
    if(!source)throw Error('film_edit_timeline_invalid');
    return source.path;
  }
  const clips=plan.config.clips.map(clip=>({...clip,path:stagedPath(clip.path),
    ...(clip.overlay?{overlay:{path:stagedPath(clip.overlay.path)}}:{}),
    ...(clip.right?{right:{...clip.right,path:stagedPath(clip.right.path)}}:{}),
    ...(clip.bottom?{bottom:{...clip.bottom,path:stagedPath(clip.bottom.path)}}:{})}));
  return {...plan.config,clips,...(plan.config.soundtrack?{soundtrack:stagedPath(plan.config.soundtrack)}:{})};
}
