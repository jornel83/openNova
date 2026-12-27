/** Derive reusable source only from host observations, never from a draft's text. */
import {collectPrograms,programNameValid,MAX_PROGRAM_FILES,MAX_PROGRAM_TOTAL_BYTES} from './programs.mjs';
import {editedBundle,archiveBundle} from './bundle.mjs';

// A task may have dozens of skills in its catalog. Only a loaded copy with a
// matching command input is evidence that this task builds on a prior version.
function originOf(file,report,run){
  const {steps,commands}=report.evidence;
  for(const command of commands){
    if(!file.stepIds.includes(command.stepId))continue;
    const input=command.programInputs?.find(item=>item.path===file.name&&item.sha256===file.sha256&&item.skillStepId);
    if(!input)continue;
    const load=steps.find(step=>step.id===input.skillStepId&&step.tool==='skill'&&step.status==='completed')?.skillPrograms;
    if(!load)continue;
    const skill=run.skills?.find(s=>s.name===load.name&&s.version===load.version);
    const original=load.files?.find(f=>f.path===file.name&&f.path===load.directory+'/'+f.name);
    if(!original||!skill?.programFiles?.some(f=>f.name===original.name&&f.sha256===original.sha256))continue;
    return {skill,name:original.name,change:original.sha256===file.sha256?'unchanged':'modified'};
  }
}

export function learnedPrograms(tasks,task,report){
  if(!tasks?.root||task.workspaceMode!=='general'||!report.artifacts?.length)return {programFiles:[],programs:[]};
  const run=tasks.row('run',report.runId);
  const files=collectPrograms({task,report,run,root:tasks.root});
  const names=new Set(),parents=new Map(),programs=[];
  for(const file of files){
    const origin=originOf(file,report,run);
    if(!origin&&file.name.startsWith('skill-work/'))continue;
    if(origin)parents.set(origin.skill.version,origin.skill);
    const name=origin?.name??file.name;
    if(!programNameValid(name)||names.has(name))throw Error('skill_program_conflict');
    names.add(name);
    programs.push({...file,name,change:origin?.change??'added'});
  }
  const programFiles=programs.map(({bytes,...meta})=>meta);
  // Multi-skill work can yield a new recipe but cannot silently replace one of its inputs.
  if(parents.size!==1)return {programs,programFiles};
  const [{name,version}]=parents.values();
  return {programs,programFiles,baseSkill:{name,version}};
}

export function archiveExperience(home,{name,description,content,previous,candidate,programs=[]}){
  if(candidate?.baseSkill?.name===name&&candidate.baseSkill.version!==previous?.version)throw Error('skill_program_base_changed');
  if(programs.length&&previous&&candidate.baseSkill?.name!==name)throw Error('skill_program_conflict');
  const bundle=editedBundle({name,description,content,previous});
  bundle.source=candidate?'learned':'personal';
  if(programs.length){
    const prefix='skills/'+name+'/',entries=new Map((previous?.programFiles??[]).map(file=>[file.name,{...file,change:'unchanged'}]));
    for(const {bytes,...meta} of programs){
      const path=prefix+'programs/'+meta.name;
      if(!programNameValid(meta.name)||bundle.files.has(path)&&!entries.has(meta.name))throw Error('skill_program_conflict');
      bundle.files.set(path,bytes);
      entries.set(meta.name,{...meta,reportId:candidate.source.reportId});
    }
    const programFiles=[...entries.values()];
    if(programFiles.length>MAX_PROGRAM_FILES||programFiles.reduce((sum,item)=>sum+item.size,0)>MAX_PROGRAM_TOTAL_BYTES)throw Error('skill_bundle_too_large');
    bundle.programFiles=programFiles;
    bundle.baseSkill=candidate.baseSkill;
    bundle.files.set(prefix+'program-evidence.json',Buffer.from(JSON.stringify({programFiles,baseSkill:bundle.baseSkill})));
  }
  return archiveBundle(home,bundle);
}
