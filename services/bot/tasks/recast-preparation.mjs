// The workbench binds three registered uploads. Only a separate confirmation may submit video.
import {createHash,randomUUID} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {readJson} from './agent-files.mjs';
import {filmProjectPath} from './film-production.mjs';
import {recastPortraits, recastPurposes, runRecastScript, savedFrameConstraints, validateRecastShot} from './recast-frames.mjs';

const active = new WeakMap();
const revisions = new WeakMap();

export function revisionFlights(projects) {
  if (!revisions.has(projects)) revisions.set(projects,new Map());
  return revisions.get(projects);
}

// Both the original planner and a revision use the same source portrait and
// template frame. The browser can select a shot, never its inputs or model.
export function revisionShots(project, version) {
  const map = new Map();
  if (project.recastPreparation?.stage === 'ready' && /^fixed06-[0-9a-f]{16}$/.test(version)) {
    const frames = JSON.parse(readFileSync(join(ROOT,'skills/aesthetic-video-workflow/assets/fixed06/image-frames.json')));
    for (const [shotId, spec] of Object.entries(frames)) map.set(shotId,{shot:{shotId,...spec}});
  } else if (project.recastPreparation?.stage === 'unsupported_template' && /^adaptive-[0-9a-f]{24}$/.test(version)) {
    const file = filmProjectPath({sourceWorkspace:project.workspace},'analysis/'+version+'/plan.json');
    const stat = lstatSync(file,{throwIfNoEntry:false});
    if (!stat?.isFile() || stat.size > 256*1024) return map;
    let plan;
    try { plan = JSON.parse(readFileSync(file)); } catch { return map; }
    if (!Array.isArray(plan?.shots) || plan.shots.length > 50) return map;
    for (const row of plan.shots) {
      if (!recastPurposes.includes(row?.type) || row.reuse) continue;
      const shot = {shotId:row.id,portrait:row.portrait,purpose:row.type,frameIndex:row.frameIndex};
      try { validateRecastShot(shot); } catch { continue; }
      map.set(row.id,{shot,geometry:row.still?'still':'video'});
    }
  }
  return map;
}

// Carry only published same-shot constraints into video planning. Never take
// edit instructions from files in the customer workspace or pending revisions.
export function frameConstraints(tasks,project,version,feedback) {
  const home=tasks.projects?.store?.home;
  const saved=project.recastPreparation;
  const receipt=saved?.nextEdition?.version===version ? saved.nextEdition : saved;
  const byShot=new Map();
  if (!home || !receipt?.inputKey || (receipt.version && receipt.version!==version)) return byShot;
  const selection={projectId:project.id,key:receipt.inputKey};
  const specs=receipt.edition?(receipt.framePromptKeys??[]).filter(item=>item.shot)
    .map(({shot})=>[shot.shotId,{shot,geometry:'video'}]):revisionShots(project,version);
  for (const [id,{shot,geometry}] of specs) {
    const key=receipt.framePromptKeys?.find(row=>row.shotId===id)?.key;
    const constraints=savedFrameConstraints(home,selection,shot,geometry,key,feedback);
    if (constraints.length) byShot.set(id,constraints);
  }
  return byShot;
}
const slots = {
  template:'模板视频（分镜与音轨参考）',
  before:'前状态图（角色前状态参考）',
  after:'后状态图（角色后状态参考）',
};
const canonical = 'analysis/recast-storyboard.json';
const digest = value => createHash('sha256').update(value).digest('hex');
// Keep the unsubmitted/retry text out of project metadata, layout hints and model context.
export const revisionFile = (projects,id) => join(projects.store.home,'recast-images','revision-'+digest(id)+'.json');

export function retryDetails(projects,id,manifestSha256,shotId) {
  try {
    const retry = readJson(revisionFile(projects,id));
    if (retry?.manifestSha256 === manifestSha256 && retry.shotId === shotId)
      return {feedback:retry.feedback,...(retry.referenceId ? {referenceId:retry.referenceId} : {})};
  } catch { /* An unreadable retry note must not hide a valid board. */ }
  return {};
}

const recipeRevision = 3;
const matchRevision = 2;

export function uploads(projects, project) {
  const root = realpathSync(project.workspace), references = projects.store.references(project.id);
  const args = {}, identity = [];
  for (const [slot, purpose] of Object.entries(slots)) {
    // Older workbenches registered the same three slots using just their purpose.
    const ref = references.find(r => r.kind === 'file' &&
      (r.source?.kind === 'recast_upload' ? r.source.slot === slot : r.purpose === purpose));
    if (!ref || ref.availability !== 'available' || dirname(ref.path) !== join(root,'inputs') ||
        realpathSync(ref.path) !== ref.path || !ref.version?.fingerprint) throw Error('recast_input_unavailable');
    args[slot] = relative(root,ref.path);
    identity.push([slot,ref.id,args[slot],ref.version.fingerprint]);
  }
  return {root,args,projectId:project.id,key:digest(JSON.stringify([root,identity]))};
}

export function savePreparation(projects, projectId, preparation) {
  const current = projects.store.active(projectId);
  projects.store.put('opennova_project',{...current,recastMode:'fixed-template',recastPreparation:preparation,
    revision:current.revision+1,updatedAt:Date.now()});
  projects.events?.publish('project.updated',projects.view());
}

export function productionStarted(tasks, id) {
  return tasks.db.prepare("SELECT id FROM background_task WHERE json_extract(body,'$.projectId')=? AND json_extract(body,'$.filmProduction.version') IS NOT NULL LIMIT 1").get(id);
}

export function checkUploads(projects, selected) {
  selected.signal?.throwIfAborted();
  selected.followSignal?.throwIfAborted();
  const live = projects.store.active(selected.projectId);
  if (live.sceneId !== 'film' || uploads(projects,live).key !== selected.key) throw Error('recast_inputs_changed');
  if (selected.controlId && !ownsPreparation(live.recastPreparation,selected)) throw Error('recast_control_stale');
}

function ownsPreparation(receipt,selected) {
  return receipt?.stage==='preparing' && (receipt.controlId??receipt.commitId)===selected.controlId;
}

export function preparedInputStatus(projects, project) {
  const receipt = project.recastPreparation;
  if (!receipt) return 'unprepared';
  try { if (uploads(projects,project).key !== receipt.inputKey) return 'unprepared'; }
  catch { return 'unprepared'; }
  if (receipt.stage === 'preparing' && !active.get(projects)?.has(project.id)) return receipt.controlId?'paused':'unprepared';
  return receipt.stage;
}

export function customTemplateContext({projects,tasks,getRequest},exec) {
  const request = getRequest(), binding = request?.binding;
  if (binding?.focus !== 'work' || request.execution?.detached) throw Error('invalid_recast_frame');
  const check = () => {
    projects.validateExpected(binding);
    const project = projects.store.active(binding.projectId);
    if (request !== getRequest() || request.cancelled || request.projectChanged || project.recastMode !== 'fixed-template' ||
        project.sceneId !== 'film' || preparedInputStatus(projects,project) !== 'unsupported_template' ||
        revisionFlights(projects).has(project.id) || project.recastPreparation?.revisionRequest?.stage==='paused' ||
        productionStarted(tasks,project.id)) throw Error('invalid_recast_frame');
  };
  check();
  const selected = uploads(projects,projects.store.active(binding.projectId));
  selected.providerRef = request.modelProviderRef;
  const signal = AbortSignal.any([request.signal,exec?.signal,tasks.recastSignal].filter(Boolean));
  selected.signal = signal;
  return {selected,signal,binding,check:() => {
    check();
    checkUploads(projects,selected);
  }};
}

// For other templates, the assistant selects a shot, source slot and edit intent.
// Input paths, visual prompting and the Spark model remain host-owned.
export function createRecastFrameTool({projects,tasks,getRequest}) {
  return ['recast_first_frame','为当前模板中需换背景、换装或重建人物状态的镜头制作唯一首帧。按原参数跟进 pending，完成后使用 path、sha256、label 和 motionPrompt。',{
    shotId:{type:'string',required:true,description:'分镜清单的镜号，比如 S04'},
    frameIndex:{type:'number',required:true,description:'当前模板视频中的代表帧序号，从 0 起算'},
    portrait:{type:'string',required:true,enum:recastPortraits,description:'按人物状态选择唯一参考原照，before 为前状态，after 为后状态。'},
    purpose:{type:'string',required:true,enum:recastPurposes,description:'仅更换背景或服装选 wardrobe。需要重建人物特殊造型选 state。'},
  },async (shot,exec) => {
    validateRecastShot(shot);
    const {selected,signal,check} = customTemplateContext({projects,tasks,getRequest},exec);
    return tasks.recastFrame(selected,shot,{signal,waitMs:90000,check});
  }];
}

function publish(projects, selected, result) {
  checkUploads(projects,selected);
  const {root,projectId,key} = selected;
  const preparation = {stage:result.stage,inputKey:key,recipeRevision};
  const file = filmProjectPath({sourceWorkspace:root},canonical);
  if (result.stage === 'unsupported_template') {
    preparation.matchRevision = matchRevision;
    // An old edition in the same directory must not authorize the new uploads.
    if (existsSync(file)) preparation.previousManifestSha256 = digest(readFileSync(file));
  } else {
    if (result.stage !== 'ready' || !/^fixed06-[0-9a-f]{16}$/.test(result.version) ||
        (result.manifestPath && result.manifestPath !== canonical)) throw Error('recast_preparation_failed');
    const bytes = readFileSync(file);
    if (bytes.length > 256*1024) throw Error('recast_preparation_failed');
    const manifest = JSON.parse(bytes);
    if (manifest.version !== result.version) throw Error('recast_preparation_failed');
    preparation.manifestSha256 = digest(bytes);
    preparation.version = result.version;
    preparation.timelineSha256 = digest(readFileSync(filmProjectPath({sourceWorkspace:root},manifest.timelinePath)));
  }
  savePreparation(projects,projectId,preparation);
}

// After submission starts, a resumed observer may only recover the original
// attempt. 'planning' is the only phase before the submission boundary.
export const needsFrameRecovery = phase => Boolean(phase && phase!=='planning');
export const recoverableImageFailure = code => ['recast_image_pending','recast_image_disconnected',
  'recast_image_status_unknown','recast_image_delivery_failed','recast_image_download_failed'].includes(code);

async function prepareImages(tasks, projects, selected, shots, prepare, resumed) {
  const check = () => checkUploads(projects,selected);
  const {projectId,controlId}=selected;
  const shotIds=shots.map(shot=>shot.shotId);
  if (resumed?.shotIds && JSON.stringify(resumed.shotIds)!==JSON.stringify(shotIds))
    throw Error('recast_inputs_changed');
  const completed=resumed?.completed??0;
  const images = [];
  let current;
  const progress = imagePhase => {
    check();
    if (imagePhase===current?.imagePhase) return;
    current={...current,imagePhase};
    savePreparation(projects,projectId,current);
  };
  for (const shot of shots) {
    check();
    const replay=images.length<completed;
    const recoverOnly=replay || (shot.shotId===resumed?.shotId && needsFrameRecovery(resumed.imagePhase));
    if (!replay) {
      current={stage:'preparing',inputKey:selected.key,controlId,shotIds,completed:images.length,shotId:shot.shotId};
      progress(recoverOnly?'checking':'planning');
    }
    // Completed shots are verified against their immutable local receipts.
    // Keep the visible counter at the last completed checkpoint during replay.
    const {stage,...frame} = await tasks.recastFrame(selected,shot,{check,signal:selected.signal,
      recoverOnly,onProgress:replay?undefined:progress});
    check();
    if (stage !== 'ready') throw Error('recast_image_pending');
    images.push(frame);
  }
  check();
  // The final fixed-template script atomically replaces the manifest. Do not
  // allow a pause/cancel once that non-interruptible local commit has begun.
  savePreparation(projects,projectId,{stage:'preparing',inputKey:selected.key,shotIds,completed:images.length,
    imagePhase:'composing',commitId:controlId});
  return prepare(selected,['--images-json',JSON.stringify(images)]);
}

export async function prepareRecastStoryboard(tasks,projects,input,readBoard,prepare=runRecastScript) {
  return beginPreparation(tasks,projects,input,readBoard,prepare);
}

// On resume there is no upload form. Send just the three project-relative
// paths selected by uploads(), including when reusing an older match receipt.
function analysisInputs({projectId,args:{template,before,after}}) {
  return {stage:'unsupported_template',projectId,inputPaths:{template,before,after}};
}

async function beginPreparation(tasks,projects,input,readBoard,prepare,resumed) {
  if (!input?.expectedProject || Object.keys(input).some(key => key !== 'expectedProject')) throw Error('project_state_changed');
  const state = projects.validateExpected(input.expectedProject);
  const project = projects.store.active(state.projectId);
  if (state.focus !== 'work' || project.sceneId !== 'film') throw Error('project_task_mismatch');
  if (revisionFlights(projects).has(project.id)) throw Error('recast_revision_busy');
  if (productionStarted(tasks,project.id)) {
    const board = await readBoard(tasks,projects,input);
    if (board.stage === 'started') return board;
    throw Error('recast_film_already_started');
  }
  const selected = uploads(projects,project);
  let flights = active.get(projects);
  if (!flights) { flights = new Map(); active.set(projects,flights); }
  const prior = flights.get(project.id);
  if (prior && prior.key !== selected.key) throw Error('recast_inputs_changed');
  if (!prior) {
    const receipt = project.recastPreparation;
    if (receipt?.inputKey === selected.key) {
      if (!resumed && ['paused','cancelled'].includes(preparedInputStatus(projects,project))) return readBoard(tasks,projects,input);
      if (receipt.stage === 'ready' && receipt.recipeRevision === recipeRevision) return readBoard(tasks,projects,input);
      if (receipt.stage === 'unsupported_template' && receipt.matchRevision === matchRevision) return analysisInputs(selected);
      if (receipt.stage==='failed' && recoverableImageFailure(receipt.reason) && receipt.shotIds) {
        const {shotId,shotIds,completed,imagePhase}=receipt;
        resumed={shotId,shotIds,completed,imagePhase};
      } else if (receipt.stage==='preparing' && receipt.commitId) {
        // A host interruption during the final atomic assembly leaves a
        // complete frame set. Re-verify those files without a new submission.
        resumed={shotIds:receipt.shotIds,completed:receipt.completed,imagePhase:'checking'};
      }
    }
    selected.providerRef = tasks.modelProviderRef?.();
    selected.signal = tasks.recastSignal;
    const flight={key:selected.key,stop:new AbortController()};
    selected.followSignal=flight.stop.signal;
    selected.controlId=randomUUID();
    function finish() {
      if (flights.get(project.id)===flight) flights.delete(project.id);
    }
    function fail(error) {
      if (selected.signal?.aborted || tasks.closed || selected.followSignal.aborted || flights.get(project.id)!==flight) return;
      const current = projects.store.get(project.id);
      if (current.status === 'active' && current.recastPreparation?.inputKey === selected.key &&
          ownsPreparation(current.recastPreparation,selected)) {
        const reason = /^[a-z_]{2,100}$/.test(error.message) ? error.message : 'recast_preparation_failed';
        const {controlId,commitId,...progress}=current.recastPreparation;
        savePreparation(projects,project.id,{...progress,stage:'failed',reason});
      }
    }
    // Return as soon as the template is identified. The open project polls the
    // persisted stage while Spark runs, independent of the upload HTTP connection.
    flight.probe = Promise.resolve().then(() => {
      checkUploads(projects,selected);
      return prepare(selected);
    }).then(result => {
      checkUploads(projects,selected);
      if (result.stage === 'needs_images') {
        void prepareImages(tasks,projects,selected,result.shots,prepare,resumed)
          .then(ready => publish(projects,selected,ready)).catch(fail).finally(finish);
      } else {
        publish(projects,selected,result);
        finish();
      }
    }).catch(error => {
      fail(error);
      finish();
      if (!selected.followSignal.aborted) throw error;
    });
    flights.set(project.id,flight);
    try {
      savePreparation(projects,project.id,{...resumed,inputKey:selected.key,stage:'preparing',controlId:selected.controlId});
    } catch (error) {
      flight.stop.abort(error);
      finish();
      throw error;
    }
  }
  await (prior ?? flights.get(project.id)).probe;
  tasks.recastSignal?.throwIfAborted();
  projects.validateExpected(input.expectedProject);
  const prepared = projects.store.active(project.id).recastPreparation;
  if (prepared.stage === 'unsupported_template') return analysisInputs(selected);
  return readBoard(tasks,projects,input);
}

const stale=()=>{throw Error('recast_control_stale');};

// A fresh opaque control ID on every transition protects a restarted or
// superseding operation from a delayed action in an old browser tab.
export async function controlRecastPreparation(tasks,projects,input,readBoard,run=runRecastScript) {
  const {expectedProject,action,controlId}=input??{};
  if (!expectedProject || !['pause','cancel','resume'].includes(action) ||
      typeof controlId!=='string' || !/^[0-9a-f-]{36}$/.test(controlId) ||
      Object.keys(input).some(k=>!['expectedProject','action','controlId'].includes(k))) stale();
  const state=projects.validateExpected(expectedProject);
  const project=projects.store.active(state.projectId);
  const {id,recastPreparation:receipt}=project;
  if (state.focus!=='work' || project.sceneId!=='film' || project.recastMode!=='fixed-template') throw Error('project_task_mismatch');
  if (productionStarted(tasks,id)) throw Error('recast_film_already_started');
  if (!receipt || receipt.inputKey!==uploads(projects,project).key) stale();
  const revision=receipt.revisionRequest?.controlId===controlId;
  const current=revision?receipt.revisionRequest:receipt;
  if (current.controlId!==controlId) stale();
  const flights=revision?revisionFlights(projects):active.get(projects);
  const flight=flights?.get(id);
  const running=current.stage===(revision?'revising':'preparing');
  const paused=current.stage==='paused' || (running&&!flight);
  const read=()=>readBoard(tasks,projects,{expectedProject});
  if (action==='resume') {
    if (flight || (!paused && (revision || current.stage!=='cancelled'))) stale();
    if (!revision) return beginPreparation(tasks,projects,{expectedProject},readBoard,run,current);
    // Only host-owned revision data can be used to resume this exact edit.
    const {reviseRecastStoryboard}=await import('./recast-revision.mjs');
    let retry;
    try { retry=readJson(revisionFile(projects,id)); } catch { stale(); }
    if (!retry || retry.shotId!==current.shotId) stale();
    await reviseRecastStoryboard(tasks,projects,{...retry,expectedProject},run,controlId);
    return read();
  }
  if ((!running && !paused) || (action==='pause' && paused)) stale();
  const updated={...current,stage:action==='pause'?'paused':'cancelled',controlId:randomUUID()};
  if (revision && action==='cancel') delete updated.controlId;
  savePreparation(projects,id,revision?{...receipt,revisionRequest:updated}:updated);
  // Stop local polling and future scheduling only. Never signal the actual
  // runner, delete files, or assume a submitted remote process has stopped.
  if (flight) {
    flight.stop.abort(Error('recast_control_stale'));
    flights.delete(id);
  }
  return read();
}
