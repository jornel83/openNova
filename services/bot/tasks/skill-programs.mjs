/** Per-run working copies. Selecting a skill for a run alone must never create or execute files. */
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,join,relative} from 'node:path';
import {digest,verifySkillSnapshot} from '../skills/bundle.mjs';
import {commandPrograms,programNameValid,MAX_PROGRAM_BYTES,MAX_PROGRAM_FILES,MAX_PROGRAM_TOTAL_BYTES} from '../skills/programs.mjs';
import {fileHash,signature} from './artifact-hash.mjs';
import {hasFullFilesystemAccess} from './execution.mjs';
import {inside} from './workspace.mjs';

function privateRoot(config){
  const root=config.workspace;
  if(root!==join(realpathSync(config.agentHome),'workspace')||realpathSync(root)!==root)throw Error('skill_program_workspace_changed');
  return root;
}

function measure(root,name){
  if(!programNameValid(name))return;
  try{
    const path=join(root,name),stat=lstatSync(path);
    if(!stat.isFile()||stat.nlink!==1||stat.size<=0||stat.size>MAX_PROGRAM_BYTES||realpathSync(path)!==path)return;
    const sha256=fileHash(path);
    if(signature(stat)===signature(lstatSync(path))&&realpathSync(path)===path)return {path:name,sha256,size:stat.size,signature:signature(stat)};
  }catch{ /* A missing or moving source provides no proof. */ }
}

function copyPrograms(config,skill){
  verifySkillSnapshot(skill);
  const root=privateRoot(config),base=join(root,'skill-work');
  if(!lstatSync(base,{throwIfNoEntry:false}))mkdirSync(base,{mode:0o700});
  if(!lstatSync(base).isDirectory()||realpathSync(base)!==base)throw Error('skill_program_workspace_changed');
  if(skill.programFiles.length>MAX_PROGRAM_FILES)throw Error('invalid_skill_program');
  let total=0;
  const files=skill.programFiles.map(({name,size,sha256})=>{
    if(!programNameValid(name)||!(size>0&&size<=MAX_PROGRAM_BYTES)||(total+=size)>MAX_PROGRAM_TOTAL_BYTES)throw Error('invalid_skill_program');
    const path='skills/'+skill.name+'/programs/'+name;
    if(!skill.resources.some(f=>f.path===path&&f.size===size&&f.sha256===sha256))throw Error('skill_program_not_in_snapshot');
    const bytes=readFileSync(join(skill.archiveRoot,path));
    if(bytes.length!==size||digest(bytes)!==sha256)throw Error('skill_program_changed');
    return {name,size,sha256,bytes};
  });
  // A directory from an earlier run (including symlinks) is never a trusted copy.
  let target=join(base,skill.name);
  if(lstatSync(target,{throwIfNoEntry:false}))target=mkdtempSync(target+'-');
  else mkdirSync(target,{mode:0o700});
  const directory=relative(root,target);
  const copies=files.map(({name,size,sha256,bytes})=>{
    const path=join(directory,name),file=join(root,path);
    mkdirSync(dirname(file),{recursive:true,mode:0o700});
    if(realpathSync(dirname(file))!==dirname(file))throw Error('skill_program_workspace_changed');
    writeFileSync(file,bytes,{flag:'wx',mode:0o600});
    if(measure(root,path)?.sha256!==sha256)throw Error('skill_program_copy_failed');
    return {name,path,size,sha256};
  });
  return {name:skill.name,version:skill.version,directory,files:copies};
}

export function programWorkspace(config){
  const enabled=config.workspaceMode==='general'&&hasFullFilesystemAccess(config)&&config.mode==='edit'&&
    !config.media&&!config.filmProduction&&!config.documentResearch&&!config.candidateReview&&!config.summaryRecovery;
  const loaded=new Map(),origins=new Map();
  function afterSkill(step,result){
    if(!enabled||result.isError)return result;
    const skill=config.skills?.find(s=>s.name===step.arguments?.name);
    if(!skill?.programFiles?.length)return result;
    const value=result.value;
    if(value?.name!==skill.name||value.resourceBase?.path!==skill.resourceBase.path||value.content!==skill.content)
      throw Error('skill_program_version_mismatch');
    const prior=loaded.get(skill.name);
    let note;
    if(prior){
      const root=privateRoot(config),changed=prior.receipt.files.filter(f=>measure(root,f.path)?.sha256!==f.sha256).map(f=>f.path);
      step.skillPrograms={...prior.receipt,reusedStepId:prior.id,changed};
      note=changed.length?'本轮已有改动或缺失的副本，请先核对，未覆盖原有修改。'+JSON.stringify(changed):'本轮已准备这些副本。';
    }else{
      const receipt=copyPrograms(config,skill);
      step.skillPrograms=receipt;
      loaded.set(skill.name,{id:step.id,receipt});
      for(const file of receipt.files)origins.set(file.path,step.id);
      note='已从本版技能中复制源码到任务目录，尚未执行。';
    }
    const message=note+'\n任务内可编辑的程序路径为 '+JSON.stringify(step.skillPrograms.files.map(f=>f.path))+
      '。按当前任务检查、复用或修改副本，核对输入输出和依赖，运行后验证结果。勿修改技能库中的原件。';
    // The Harness renders the canonical tool value again. Keep the persisted
    // step output and the actual model-visible skill instructions in sync.
    return {...result,value:{...value,content:value.content+'\n\n'+message},content:[...result.content,{type:'text',text:message}]};
  }

  function observeCommand(step,cwd){
    if(!enabled)return;
    // An empty list means the host observed no stable source. Older snapshots
    // without this field predate observation and are handled separately.
    step.programInputs=[];
    try{
      const root=privateRoot(config);
      if(!inside(root,cwd)||realpathSync(cwd)!==cwd)return;
      step.programWorkdir=relative(root,cwd)||'.';
      const names=commandPrograms(step.arguments.command,step.programWorkdir);
      const before=[];let total=0;
      for(const name of names.slice(0,MAX_PROGRAM_FILES)){
        const file=measure(root,name);
        if(!file||(total+=file.size)>MAX_PROGRAM_TOTAL_BYTES)continue;
        const skillStepId=origins.get(name);
        before.push({...file,...(skillStepId?{skillStepId}:{})});
      }
      return worker=>{
        if(!worker.cleanupConfirmed||worker.jobId!==step.id||worker.runId!==config.runId)return;
        const success=worker.status==='completed'&&worker.exitCode===0;
        const failed=worker.status==='failed'&&Number.isInteger(worker.exitCode)&&worker.exitCode!==0;
        if(!success&&!failed)return;
        for(const {signature:stamp,...file} of before){
          const after=measure(root,file.path);
          if(after?.signature!==stamp||after.sha256!==file.sha256)continue;
          if(success)step.programInputs.push(file);
          // A failed command can trigger an independent recheck. Never let it
          // enter the proof of successful use that feeds program extraction.
          else if(file.skillStepId)(step.failedProgramInputs??=[]).push(file);
        }
      };
    }catch{ /* Source observation must not interfere with normal commands. */ }
  }
  return {afterSkill,observeCommand};
}
