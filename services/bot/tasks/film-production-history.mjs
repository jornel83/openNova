/** Reconstruct an existing film plan from an explicitly identified project timeline and settled host receipts. */
import {lstatSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {inside} from './workspace.mjs';
import {videoConfigHash} from '../skills/video.mjs';
import {filmProjectPath, normalizeFilmPlan, filmArtifactFileStatus} from './film-production.mjs';

function projectPath(root, base, value) {
  if (typeof value !== 'string' || !value.trim()) throw Error('film_history_path_required');
  const target = resolve(base, value);
  const actual = realpathSync(target);
  if (!inside(root, actual)) throw Error('film_history_outside_project');
  return actual;
}

function jsonFile(path) {
  const info = statSync(path);
  if (!info.isFile() || info.size > 1024 * 1024) throw Error('film_history_invalid_json_file');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function shotConfig(root, path) {
  const config = jsonFile(path);
  if (config.first_frame_path) config.first_frame_path = projectPath(root, dirname(path), config.first_frame_path);
  for (const key of ['reference_images', 'reference_videos']) {
    if (config[key]) config[key] = config[key].map(value => projectPath(root, dirname(path), value));
  }
  return config;
}

export function projectDecision(db, projectId, id) {
  const row = db.prepare('SELECT body FROM opennova_project_record WHERE id=?').get(id);
  const d = row && JSON.parse(row.body);
  if (d?.projectId !== projectId || d.status !== 'active' || d.type !== 'decision' ||
      d.source?.kind !== 'user' || !d.source.quote?.trim()) throw Error('film_history_decision_mismatch');
  const request = db.prepare("SELECT body FROM records WHERE id=? AND kind='request'").get(d.sourceRequestId);
  const source = request && JSON.parse(request.body);
  if (source?.projectId !== projectId || !source.input?.includes(d.source.quote)) throw Error('film_history_user_quote_mismatch');
  return d;
}

function confirmReceipt(db, root, projectId, binding, configPath) {
  const match = db.prepare(`SELECT v.body AS receipt, a.body AS action FROM task_video_remote v
    JOIN background_task t ON t.id=json_extract(v.body,'$.taskId')
    JOIN background_run r ON r.id=json_extract(v.body,'$.runId') AND json_extract(r.body,'$.taskId')=t.id
    JOIN task_video_action a ON a.id=json_extract(v.body,'$.generationActionId')
    WHERE v.id=? AND t.id=? AND json_extract(t.body,'$.projectId')=?
      AND json_extract(r.body,'$.projectId')=?`).get(binding.recordId, binding.taskId, projectId, projectId);
  if (!match) throw Error('film_history_unowned_receipt');
  const receipt = JSON.parse(match.receipt), action = JSON.parse(match.action), result = action.result;
  if (action.taskId !== binding.taskId || action.runId !== receipt.runId || action.name !== 'video_generate' ||
      action.status !== 'settled' || result?.status !== 'succeeded' || receipt.remoteStatus !== 'succeeded' ||
      !receipt.remoteTaskId || result.task_id !== receipt.remoteTaskId || result.videoRecordId !== binding.recordId ||
      !receipt.artifact || result.path !== receipt.artifact.path || result.sha256 !== receipt.artifact.sha256 ||
      result.size_bytes !== receipt.artifact.size) throw Error('film_history_unverified_receipt');
  const dir = projectPath(root, root, receipt.outputDir);
  const sourceConfig = shotConfig(root, configPath);
  const submittedPath = projectPath(root, dir, 'config.json');
  if (sourceConfig.model !== receipt.model || !isDeepStrictEqual(sourceConfig, shotConfig(root, submittedPath))) {
    throw Error('film_history_shot_config_mismatch');
  }
  // The host recorded the digest of the normalized, key-sorted submission before contacting the provider.
  if (videoConfigHash(jsonFile(submittedPath)) !== receipt.configHash) {
    throw Error('film_history_submission_changed');
  }
  const file = projectPath(root, root, result.path);
  if (file !== join(dir, basename(result.path)) || !file.toLowerCase().endsWith('.mp4') ||
      filmArtifactFileStatus(receipt.artifact) !== 'available') throw Error('film_history_artifact_mismatch');
  return {shotId:binding.shotId, taskId:binding.taskId, recordId:binding.recordId, remoteTaskId:receipt.remoteTaskId,
    model:receipt.model, outputDir:relative(root, dir), path:relative(root, file), sha256:result.sha256, size:result.size_bytes,
    deliveredAt:receipt.deliveredAt, metadata:result.metadata};
}

/** No side effects. Inputs are explicit so identical prompts, task names or filenames never silently select a receipt. */
export function prepareFilmHistory(db, {id, projectId, version, timelinePath, exportPath, history, reviews = []}) {
  const scope = db.prepare(`SELECT p.body AS project,t.body AS task FROM opennova_project p
    JOIN background_task t ON json_extract(t.body,'$.projectId')=p.id WHERE p.id=? AND t.id=?`).get(projectId, id);
  if (!scope) throw Error('film_history_task_mismatch');
  const project = JSON.parse(scope.project), task = JSON.parse(scope.task);
  if (task.kind !== 'agent' || task.managementReview || !['completed','failed','cancelled'].includes(task.status)) {
    throw Error('film_history_requires_finished_task');
  }
  if (typeof version !== 'string' || !version.trim() || !Array.isArray(history) || !history.length || !Array.isArray(reviews)) {
    throw Error('film_history_manifest_invalid');
  }
  const root = realpathSync(project.workspace), timelineFile = projectPath(root, root, timelinePath);
  const timeline = jsonFile(timelineFile), target = timeline.outputTarget;
  if (!Array.isArray(timeline.segments) || !timeline.segments.length ||
      ![target?.fps,target?.width,target?.height,target?.durationSeconds].every(v => Number.isFinite(v) && v > 0)) {
    throw Error('film_history_invalid_timeline');
  }
  const byShot = new Map(history.map(link => [link.shotId, link]));
  if (byShot.size !== history.length || new Set(history.map(link => link.recordId)).size !== history.length) {
    throw Error('film_history_duplicate_link');
  }
  const shots = [], artifacts = [], seenShots = new Set();
  for (const segment of timeline.segments) {
    if (!segment.shot || seenShots.has(segment.shot) || !Number.isSafeInteger(segment.inFrame) ||
        !Number.isSafeInteger(segment.outFrame) || segment.inFrame < 0 || segment.outFrame <= segment.inFrame) {
      throw Error('film_history_invalid_segment');
    }
    seenShots.add(segment.shot);
    const shot = {id:segment.shot, kind:'local', start:segment.inFrame / target.fps, end:segment.outFrame / target.fps};
    if (segment.plan) shot.label = segment.plan;
    if (segment.request) {
      const bind = byShot.get(shot.id);
      if (!bind) throw Error('film_history_missing_shot_receipt');
      const configPath = projectPath(root, dirname(timelineFile), segment.request);
      const artifact = confirmReceipt(db, root, projectId, bind, configPath);
      Object.assign(shot, {kind:'generate', model:artifact.model, outputDir:artifact.outputDir});
      artifacts.push(artifact);
      byShot.delete(shot.id);
    }
    shots.push(shot);
  }
  if (byShot.size) throw Error('film_history_unknown_shot');
  const confirmedReviews = reviews.map(({shotId, sourceId, quote}) => {
    const artifact = artifacts.find(item => item.shotId === shotId);
    const decision = projectDecision(db, projectId, sourceId);
    if (!artifact || !decision.text.includes(artifact.path) || decision.source.quote !== quote ||
        !Number.isFinite(artifact.deliveredAt) || decision.createdAt < artifact.deliveredAt) {
      throw Error('film_history_review_mismatch');
    }
    return {taskId:id, shotId, sha256:artifact.sha256, quote, sourceId, at:decision.createdAt};
  });
  const output = exportPath ?? join(relative(root,dirname(timelineFile)),'review.mp4');
  const destination = filmProjectPath({...task, sourceWorkspace:root}, output);
  if (task.filmProduction?.exportPath !== output && lstatSync(destination,{throwIfNoEntry:false})) {
    throw Error('film_history_export_path_in_use');
  }
  const filmProduction = normalizeFilmPlan({version, shots, scope:{generateShots:[],allowEdit:false},
    target:{duration:target.durationSeconds,width:target.width,height:target.height,fps:target.fps},
    timelinePath:relative(root,timelineFile), exportPath:output});
  return {id, projectId, filmProduction, history:history.map(({shotId,taskId,recordId}) => ({shotId,taskId,recordId})),
    artifacts, reviews:confirmedReviews};
}
