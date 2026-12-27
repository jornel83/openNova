import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,readFileSync,writeFileSync,rmSync,existsSync,realpathSync,lstatSync} from 'node:fs';
import {join,resolve,relative,isAbsolute,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {readJson,saveJson} from './agent-files.mjs';
import {withoutInheritedGit} from '../../runtime/git-environment.mjs';
const exec=promisify(execFile);
export const digest=value=>createHash('sha256').update(value).digest('hex');
// Keep the original task directory and branch for the first assignment.
export const assignmentWorkspaceId=(taskId,version=1)=>digest(taskId+(version>1?'\0assignment:'+version:''));
export async function git(cwd,args,extra={}){
  const env={...withoutInheritedGit(),GIT_TERMINAL_PROMPT:'0',...extra.env};
  const {stdout}=await exec('git',['-c','core.hooksPath=/dev/null',...args],{cwd,maxBuffer:16*1024*1024,timeout:120000,...extra,env});
  return stdout;
}
export function inside(root,path){const rel=relative(root,path);return rel!== '..'&&!rel.startsWith('../')&&!isAbsolute(rel);}
/** Snapshot tracked and nonignored work without changing the user's index. */
export async function prepareWorkspace({source,home,taskId,mode,assignmentVersion=1}){
  const saved=readJson(join(home,'workspace.json'));
  if(saved){
    if(saved.assignmentVersion!=null&&saved.assignmentVersion!==assignmentVersion)throw Error('task_assignment_changed');
    if(saved.source!==realpathSync(source)||!existsSync(saved.path))throw Error('task_workspace_missing');
    return saved;
  }
  mkdirSync(home,{recursive:true,mode:0o700});home=realpathSync(home);
  source=realpathSync(source);
  const root=(await git(source,['rev-parse','--show-toplevel'])).trim();
  if(realpathSync(root)!==source)throw Error('agent_workspace_requires_repository_root');
  const path=join(home,'workspace'),branch='codex/task-'+assignmentWorkspaceId(taskId,assignmentVersion).slice(0,20);
  const intentPath=join(home,'workspace-intent.json'),intent=readJson(intentPath);
  if(intent){
    const legacy=intent.assignmentVersion==null&&intent.branch==='codex/task-'+assignmentWorkspaceId(taskId).slice(0,20);
    if(intent.source!==source||intent.path!==path||(!legacy&&(intent.assignmentVersion!==assignmentVersion||intent.branch!==branch)))throw Error('workspace_preparation_interrupted');
    // An old reassignment could fail before checkout because the first employee still owns its branch.
    // Retry only the recorded snapshot, never replace a branch or reset an existing checkout.
    if(!existsSync(path)&&assignmentVersion>1){
      if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(intent.base)||
         (await git(source,['show','-s','--format=%T %P',intent.base])).trim()!==intent.snapshotTree+' '+intent.sourceHead)throw Error('workspace_preparation_interrupted');
      Object.assign(intent,{branch,assignmentVersion});saveJson(intentPath,intent);
      await git(source,['worktree','add','-b',branch,path,intent.base]);
    }
    if(!existsSync(path)||realpathSync(path)!==path||(await git(path,['rev-parse','HEAD'])).trim()!==intent.base||(await git(path,['symbolic-ref','--short','HEAD'])).trim()!==intent.branch||(await git(path,['status','--porcelain'])).trim())throw Error('workspace_preparation_interrupted');
    saveJson(join(home,'workspace.json'),intent);return intent;
  }
  const head=(await git(source,['rev-parse','HEAD'])).trim(),index=join(home,'snapshot-index');
  const env={GIT_INDEX_FILE:index,GIT_AUTHOR_NAME:'OpenNova',GIT_AUTHOR_EMAIL:'opennova@localhost',GIT_COMMITTER_NAME:'OpenNova',GIT_COMMITTER_EMAIL:'opennova@localhost'};
  let tree;
  try{
    await git(source,['read-tree',head],{env});await git(source,['add','-A','--','.'],{env});
    tree=(await git(source,['write-tree'],{env})).trim();
    await git(source,['add','-A','--','.'],{env});
    if(tree!==(await git(source,['write-tree'],{env})).trim()||head!==(await git(source,['rev-parse','HEAD'])).trim())throw Error('workspace_changed_during_snapshot');
    const base=(await git(source,['commit-tree',tree,'-p',head,'-m','OpenNova task starting snapshot'],{env})).trim();
    // Save launch intent so interrupted worktree creation is inspected, never replaced.
    if(readJson(intentPath))throw Error('workspace_preparation_interrupted');
    const result={source,path,branch,assignmentVersion,base,sourceHead:head,snapshotTree:tree,mode,createdAt:Date.now()};
    saveJson(intentPath,result);
    await git(source,['worktree','add','-b',branch,path,base]);
    saveJson(join(home,'workspace.json'),result);return result;
  }finally{rmSync(index,{force:true});}
}
export function workspaceBase(home,workspace){
  const applied=Object.values(readJson(join(home,'applications.json'),{})).filter(r=>r.status==='applied');
  return applied.at(-1)?.tree??workspace.base;
}
async function workspacePatch(home,{candidate=false}={}){
  const workspace=readJson(join(home,'workspace.json'));if(!workspace)throw Error('task_workspace_not_ready');
  await git(workspace.path,['add','-A','--','.']);
  const base=workspaceBase(home,workspace);
  const tree=(await git(workspace.path,['write-tree'])).trim();
  const diff=['--no-renames','--no-ext-diff','--no-textconv',base,tree,'--','.'];
  // The candidate report uses full object IDs. Preserve existing revisions for
  // ordinary workspaces and use identical Git formatting for reviewed features.
  const bytes=await git(workspace.path,['diff','--binary',...candidate?['--full-index']:[],...diff],{encoding:'buffer'});
  const names=await git(workspace.path,['diff','--name-only','-z',...diff],{encoding:'buffer'});
  const files=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(names).split('\0').filter(Boolean);
  const revision=createHash('sha256').update(base+'\0'+tree+'\0').update(bytes).digest('hex');
  return {workspace,base,tree,bytes,revision,patchSha256:digest(bytes),files,empty:bytes.length===0};
}
export async function workspaceDiff(home,options){
  const {bytes,...diff}=await workspacePatch(home,options);
  // The UI preview can be lossy. Never use it to identify or reconstruct a patch.
  return {...diff,patch:bytes.toString('utf8')};
}
function workspaceFile(root,name){
  const target=resolve(root,name);if(!inside(root,target))throw Error('task_apply_conflict');
  let ancestor=dirname(target);while(!existsSync(ancestor))ancestor=dirname(ancestor);
  if(!inside(root,realpathSync(ancestor)))throw Error('task_apply_conflict');
  try{
    const stat=lstatSync(target);if(!stat.isFile())throw Error('task_apply_unsupported_file');
    return {mode:stat.mode&0o111?'100755':'100644',sha256:digest(readFileSync(target))};
  }catch(error){if(error.code!=='ENOENT')throw error;return null;}
}
/** Apply exactly the reviewed patch; keep a receipt for interrupted dispatches. */
export async function applyWorkspace(home,{revision,actionId},expectedPatch){
  const path=join(home,'applications.json'),applications=readJson(path,{}),old=applications[actionId];
  if(old){if(old.revision!==revision)throw Error('task_id_conflict');return old;}
  const diff=await workspacePatch(home,{candidate:!!expectedPatch});
  if(diff.revision!==revision)throw Error('task_diff_changed');
  if(diff.empty)throw Error('task_diff_empty');
  if(expectedPatch&&diff.patchSha256!==expectedPatch)throw Error('task_diff_changed');
  if(Object.values(applications).some(r=>r.status==='applying'||r.status==='unknown'))throw Error('task_apply_unknown');
  if(Object.values(applications).some(r=>r.status==='applied'&&r.revision===revision))return Object.values(applications).find(r=>r.status==='applied'&&r.revision===revision);
  const patchPath=join(home,'apply-'+randomUUID()+'.patch');
  const record={actionId,revision,tree:diff.tree,patchSha256:diff.patchSha256,status:'applying',createdAt:Date.now()};
  try{
    writeFileSync(patchPath,diff.bytes,{mode:0o600});
    const expected=new Map();
    // Reject changed base files, even when git could apply using nearby context.
    for(const name of diff.files){
      const mode=(await git(diff.workspace.path,['--literal-pathspecs','ls-tree','-z',diff.base,'--',name])).split(' ')[0];
      if(mode&&mode!=='100644'&&mode!=='100755')throw Error('task_apply_unsupported_file');
      const base=mode?await git(diff.workspace.path,['cat-file','blob',diff.base+':'+name],{encoding:'buffer'}):null;
      const current=workspaceFile(diff.workspace.source,name);
      if(!mode?current:current?.mode!==mode||current.sha256!==digest(base))throw Error('task_apply_conflict');
      const nextMode=(await git(diff.workspace.path,['--literal-pathspecs','ls-tree','-z',diff.tree,'--',name])).split(' ')[0];
      if(nextMode&&!['100644','100755'].includes(nextMode))throw Error('task_apply_unsupported_file');
      const next=workspaceFile(diff.workspace.path,name);
      if(!!nextMode!==!!next)throw Error('task_diff_changed');
      expected.set(name,next&&{mode:nextMode,sha256:next.sha256});
    }
    await git(diff.workspace.source,['apply','--check','--binary',patchPath]);
    applications[actionId]=record;saveJson(path,applications);
    await git(diff.workspace.source,['apply','--binary',patchPath]);
    // Git may convert content on checkout. Confirm the actual task bytes before advancing the baseline.
    for(const [name,next] of expected){
      const current=workspaceFile(diff.workspace.source,name);
      if(current?.mode!==next?.mode||current?.sha256!==next?.sha256)throw Error('task_apply_unknown');
    }
    // Keep the exact applied file digests. An application receipt by itself
    // never proves that the running workbench contains those files.
    if(expectedPatch)record.files=[...expected].map(([path,file])=>({path,sha256:file?.sha256??null}));
    applications[actionId]={...record,status:'applied',finishedAt:Date.now()};saveJson(path,applications);return applications[actionId];
  }catch(error){
    if(applications[actionId]){applications[actionId]={...record,status:'unknown'};saveJson(path,applications);}
    throw error;
  }finally{rmSync(patchPath,{force:true});}
}
