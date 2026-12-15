// Single-shot edits are initiated from a displayed board. They cannot authorize video.
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,rmSync} from 'node:fs';
import {readChatImage} from '../projects/chat-images.mjs';
import {saveJson} from './agent-files.mjs';
import {filmProjectPath} from './film-production.mjs';
import {runRecastScript} from './recast-frames.mjs';
import {confirmedLayout,stageLayout} from './recast-layouts.mjs';
import {publishRecastDraft} from './recast-planner.mjs';
import {checkUploads,needsFrameRecovery,productionStarted,recoverableImageFailure,revisionFile,
  revisionFlights,revisionShots,savePreparation,uploads} from './recast-preparation.mjs';
import {recastStoryboard} from './recast-storyboard.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const changed = () => { throw Error('recast_storyboard_changed'); };

export async function reviseRecastStoryboard(tasks,projects,input,run=runRecastScript,resumeId) {
  const {expectedProject,manifestSha256,shotId,referenceId,recoverOnly=false} = input ?? {};
  const feedback = typeof input?.feedback === 'string' ? input.feedback.trim() : '';
  if (!expectedProject || typeof shotId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(shotId) ||
      typeof manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifestSha256) ||
      !feedback || feedback.length > 1000 || feedback.includes('\0') ||
      typeof recoverOnly !== 'boolean' ||
      Object.keys(input).some(k=>!['expectedProject','manifestSha256','shotId','feedback','referenceId','recoverOnly'].includes(k)))
    throw Error('invalid_recast_revision');
  const board = await recastStoryboard(tasks,projects,{expectedProject});
  const {projectId,version} = board;
  projects.validateExpected(expectedProject);
  if (board.stage === 'started' || productionStarted(tasks,projectId)) throw Error('recast_film_already_started');
  if (board.stage !== 'ready' || board.manifestSha256 !== manifestSha256) changed();
  // The host attaches the private retry note only to its original manifest
  // and shot. Reject changes before looking up a reference or starting work.
  if (recoverOnly) {
    const last = board.revisionRequest;
    if (last?.stage !== 'failed' || !recoverableImageFailure(last.reason) || last.shotId !== shotId ||
        last.feedback !== input.feedback || last.referenceId !== referenceId)
      throw Error('recast_image_status_unknown');
  }
  if (!board.previews.some(s=>s.id===shotId && s.canRevise)) throw Error('recast_revision_unavailable');
  const project = projects.store.active(projectId);
  const spec = revisionShots(project,version).get(shotId);
  if (!spec || project.recastMode !== 'fixed-template') throw Error('recast_revision_unavailable');
  const selected = uploads(projects,project);
  const source = name => filmProjectPath({sourceWorkspace:selected.root},name);
  const rawDigest = () => hash(readFileSync(source('analysis/recast-storyboard.json')));
  const previous = rawDigest();
  if (hash(readFileSync(source('analysis/'+version+'/storyboard.json'))) !== previous) changed();
  const reference = referenceId === undefined ? undefined : readChatImage(tasks.ops,projectId,referenceId);
  const key = hash(JSON.stringify([manifestSha256,shotId,feedback,reference && hash(reference.bytes)]));
  const flights = revisionFlights(projects);
  const accepted = {stage:'revising',shotId};
  if (flights.has(projectId)) {
    if (resumeId) throw Error('recast_control_stale');
    if (flights.get(projectId).key === key) return accepted;
    throw Error('recast_revision_busy');
  }
  const {nextEdition,...current} = project.recastPreparation;
  const base = nextEdition?.manifestSha256 === previous ? nextEdition : current;
  if (base.inputKey !== selected.key || (base.stage === 'ready' && base.manifestSha256 !== previous)) changed();
  const prior=base.revisionRequest;
  const paused=prior?.stage==='paused' || (prior?.stage==='revising' && prior.controlId);
  if (resumeId) {
    if (!paused || prior.controlId!==resumeId || prior.key!==key || prior.shotId!==shotId ||
        prior.version!==version) throw Error('recast_control_stale');
  } else if (paused) throw Error('recast_revision_busy');
  const retrying=prior?.stage==='failed' && prior.key===key && recoverableImageFailure(prior.reason);
  const recoverFrame=recoverOnly || Boolean((resumeId || retrying) && needsFrameRecovery(prior.imagePhase));
  // Only carry forward the journal keys for edits published on this board.
  // Raw feedback, prompts and reference bytes stay out of project metadata.
  const promptKeys = base.version===version && base.manifestSha256===previous ? base.framePromptKeys??[] : [];
  const previousKey = promptKeys.find(item=>item.shotId===shotId)?.key;
  selected.signal = tasks.recastSignal;
  selected.providerRef = tasks.modelProviderRef?.();
  const flight={key,stop:new AbortController()};
  selected.followSignal=flight.stop.signal;
  let request = {...accepted,version,key,controlId:randomUUID(),imagePhase:recoverFrame?'checking':'planning'};
  const retry = revisionFile(projects,projectId);
  const save = value => savePreparation(projects,projectId,value);
  const check = () => {
    checkUploads(projects,selected);
    const live = projects.store.active(projectId);
    if (tasks.closed || live.recastMode !== 'fixed-template' || live.recastPreparation?.inputKey !== selected.key ||
        live.recastPreparation?.revisionRequest?.stage !== 'revising' ||
        live.recastPreparation.revisionRequest.controlId!==request.controlId || flights.get(projectId) !== flight ||
        rawDigest() !== previous || productionStarted(tasks,projectId)) changed();
  };
  function onProgress(imagePhase) {
    check();
    if (request.imagePhase===imagePhase) return;
    request={...request,imagePhase};
    save({...base,revisionRequest:request});
  }
  async function render() {
    check();
    const {stage,...image} = await tasks.recastFrame(selected,spec.shot,{
      signal:selected.signal,check,waitMs:8*60*1000,geometry:spec.geometry,onProgress,recoverOnly:recoverFrame,
      revision:{key,feedback,reference,previousKey},
    });
    check();
    if (stage !== 'ready') throw Error('recast_image_pending');
    // This script stages a new directory. Only the checked host below may
    // switch the active manifest, so a paused edit keeps the original board.
    onProgress('composing');
    const result = await run(selected,['--base-version',version,'--base-sha256',previous,
      '--image-json',JSON.stringify(image)],'revise_storyboard.py');
    check();
    if (result?.stage !== 'review' || !result.version || result.version === version) changed();
    const read = options => recastStoryboard(tasks,projects,{expectedProject},{revisionProjectId:projectId,...options});
    const draft = await read({draftVersion:result.version});
    if (draft.stage !== 'review' || (await read()).manifestSha256 !== manifestSha256) changed();
    check();
    const ready = {...base,version:draft.version,manifestSha256:draft.draftDigest,timelineSha256:draft.timelineSha256,
      framePromptKeys:[...promptKeys.filter(item=>item.shotId!==shotId),{shotId,key}],
      revisionRequest:{stage:'updated',shotId,version:draft.version}};
    // Record both valid receipts across the filesystem / SQLite commit boundary.
    save({...base,revisionRequest:request,nextEdition:ready});
    publishRecastDraft(selected.root,draft,previous);
    save(ready);
    rmSync(retry,{force:true});
    const {templateLayout} = confirmedLayout(tasks,projectId,manifestSha256);
    if (templateLayout) stageLayout(tasks,projectId,draft.manifestSha256,templateLayout.signature,templateLayout.shots);
  }
  saveJson(retry,{manifestSha256,shotId,feedback,referenceId});
  save({...base,revisionRequest:request});
  flights.set(projectId,flight);
  // No long-lived browser connection. Retain the prior board on all failures.
  void render().catch(error=>{
    if (tasks.closed || selected.signal?.aborted || selected.followSignal.aborted || flights.get(projectId)!==flight) return;
    const live = projects.store.get(projectId);
    if (live.status !== 'active' || live.recastPreparation?.inputKey !== selected.key ||
        live.recastPreparation?.revisionRequest?.stage !== 'revising' ||
        live.recastPreparation.revisionRequest.controlId!==request.controlId) return;
    const code = error?.code || error?.message;
    const reason = typeof code === 'string' && /^[a-z_]{2,100}$/.test(code) ? code : 'recast_revision_failed';
    save({...live.recastPreparation,revisionRequest:{version,shotId,key,stage:'failed',reason,imagePhase:request.imagePhase}});
  }).finally(()=>{if (flights.get(projectId)===flight) flights.delete(projectId);});
  return accepted;
}
