/** Capture a worktree patch without modifying the project's index or objects. */
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function withPrivateIndex(workspace,read,candidate=true){
  if(!workspace?.path||!(/^[a-f\d]{40}$|^[a-f\d]{64}$/i.test(workspace.base)))throw Error(candidate?'candidate_base_unavailable':'report_git_unavailable');
  const directory=mkdtempSync(join(tmpdir(),'opennova-candidate-index-'));
  const env={...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'};
  const config=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.splitIndex=false'];
  if(candidate){env.LC_ALL='C';config.push('-c','core.fileMode=true');}
  for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_EXTERNAL_DIFF'])delete env[key];
  const git=args=>{
    const result=spawnSync('git',[...config,...args],{cwd:workspace.path,env,timeout:candidate?15000:5000,maxBuffer:(candidate?20:8)*1024*1024});
    if(result.error||result.status!==0)throw Error(candidate?'candidate_patch_unavailable':'report_git_unavailable');
    return result.stdout;
  };
  try{
    const index=join(directory,'index');
    if(!candidate){
      // Start from the same tracked set as workspaceDiff, including explicitly staged ignored files.
      const original=git(['rev-parse','--path-format=absolute','--git-path','index']).toString('utf8').trimEnd();
      if(existsSync(original))copyFileSync(original,index);
    }
    env.GIT_INDEX_FILE=index;
    return read({directory,env,git});
  }finally{rmSync(directory,{recursive:true,force:true});}
}

export function reportPatch(workspace,{candidate=false,keepIndex=false}={}){
  return withPrivateIndex(workspace,({directory,env,git})=>{
    const objects=git(['rev-parse','--path-format=absolute','--git-path','objects']).toString('utf8').trimEnd();
    env.GIT_OBJECT_DIRECTORY=join(directory,'objects');
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES=JSON.stringify(objects);
    mkdirSync(env.GIT_OBJECT_DIRECTORY);
    if(candidate)git(['read-tree',workspace.base]);
    git(['add','-A','--','.']);
    const diff=['diff','--cached','--no-renames','--no-ext-diff','--no-textconv'];
    const rawNames=git([...diff,'--name-only','-z',workspace.base,'--','.']);
    const names=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(rawNames).split('\0').filter(Boolean);
    if(!candidate){
      // Preserve the ordinary diff's object ID format and keep file evidence even if the patch exceeds 8 MiB.
      try{return {names,bytes:git([...diff,'--binary',workspace.base,'--','.'])};}
      catch(error){return {names,error:error.message};}
    }
    const bytes=git([...diff,'--binary','--full-index',workspace.base,'--','.']);
    return {bytes,names,sha256:createHash('sha256').update(bytes).digest('hex'),...(keepIndex?{index:readFileSync(env.GIT_INDEX_FILE)}:{})};
  },candidate);
}

export const candidatePatch=(workspace,options)=>reportPatch(workspace,{...options,candidate:true});
export const candidatePatchDigest=workspace=>candidatePatch(workspace).sha256;

// The report view can cheaply disprove changes against a private index from the last full capture.
// A possibly dirty stat entry simply requests another full capture. Signing always recomputes the digest.
export function candidateIndexClean(workspace,index){
  return withPrivateIndex(workspace,({env,git})=>{
    writeFileSync(env.GIT_INDEX_FILE,index,{mode:0o600});
    return git(['ls-files','--modified','--deleted','--others','--exclude-standard','-z','--','.']).length===0;
  });
}
