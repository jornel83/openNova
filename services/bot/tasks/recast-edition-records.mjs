import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readJson} from './agent-files.mjs';

export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export function privateFile(projects,id,key){
  return join(projects.store.home,'recast-editions',digest(id),digest(key)+'.json');
}

// A failed retake stays failed for auditing even after the user selects
// the previous verified take. It is eligible only for that exact restore.
export function editionCandidate(task){
  if(!task.recastStoryboard||task.closure?.status||task.managementReview||task.parentTaskId||
    task.stopIntent||task.permission!=='full'||task.kind!=='agent'||task.automationPaused)return false;
  if(task.status==='completed')return true;
  const last=task.filmActions?.at(-1);
  return task.status==='failed'&&last?.kind==='recastRestore'&&last.runId===task.runId&&last.revision===task.filmRevision;
}
export function editionAvailable(task,production){
  if(!editionCandidate(task)||production.outputStatus!=='available')return false;
  if(task.status==='completed')return true;
  const last=task.filmActions.at(-1);
  return Boolean(production.output?.takeSignature&&production.restoredShot===last.shotId&&
    production.retakes?.some(shot=>shot.shotId===last.shotId&&shot.recordId===last.recordId&&shot.sha256===last.sha256));
}

// Only the host may supply the motion feedback for this exact reviewed cut.
export function editionConstraints(projects,id,manifestSha256,version,constraints,feedback){
  const record=readJson(privateFile(projects,id,manifestSha256));
  if(record?.base?.version!==version||!record.origins)throw Error('recast_storyboard_changed');
  for(const [shot,origin] of Object.entries(record.origins)){
    if(origin.exclude)constraints.set(shot,origin.exclude);
    if(record.motionFeedback?.[shot])feedback.set(shot,record.motionFeedback[shot]);
  }
}
