// No process spawning or media service. The Host still owns the input paths,
// active-project checks, shot validation, review and final atomic publication.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
export {recastPortraits, recastPurposes, savedFrameConstraints, validateRecastShot} from '../../tasks/recast-frames.mjs';

const version = 'adaptive-' + '2'.repeat(24);
const dir = 'analysis/' + version;
const first = dir + '/S01.png';
const trace = event => appendFileSync(process.env.OPENNOVA_TEST_RECAST_TRACE, event + '\n');

export function createRecastFrames() {
  trace('mock-installed');
  return async ({root, args}, shot, {check}) => {
    check();
    assert.equal(shot.portrait, 'after');
    const bytes = readFileSync(join(root, args.after));
    mkdirSync(join(root, dir), {recursive:true});
    const path = dir + '/' + shot.shotId + '.png';
    writeFileSync(join(root, path), bytes);
    trace('frame:' + shot.shotId);
    return {stage:'ready', ...shot, path, sha256:createHash('sha256').update(bytes).digest('hex')};
  };
}

export async function runRecastScript({root, args}, extra = [], script = 'prepare_fixed_storyboard.py') {
  for (const slot of ['template','before','after']) assert.ok(readFileSync(join(root, args[slot])).length);
  if (script === 'prepare_fixed_storyboard.py') {
    trace('identify');
    return {stage:'unsupported_template'};
  }
  assert.equal(script, 'plan_storyboard.py');
  if (!extra.length) {
    trace('inspect');
    return {stage:'observed', totalFrames:48};
  }
  const [shot] = JSON.parse(extra[1]);
  assert.equal(shot.endFrame, 48);
  if (!extra.includes('--images-json')) {
    trace('prepare');
    return {stage:'needs_images', shots:[{shotId:shot.id, portrait:shot.portrait, frameIndex:shot.frameIndex, purpose:shot.type}]};
  }
  const [{path,sha256}] = JSON.parse(extra[3]);
  assert.equal(path, first);
  const firstFrame = {path,sha256};
  const timelinePath = dir + '/timeline.json';
  const shots = [{id:shot.id, kind:'generate', firstFrame, model:'minimax-h3-veda',
    outputDir:'exports/' + version + '/shots/' + shot.id, prompt:'微笑', duration:4}];
  const previews = [{id:shot.id, path}];
  writeFileSync(join(root,timelinePath), JSON.stringify({kind:'film_edit_v1', version, audio:'mute',
    firstFrames:{[shot.id]:firstFrame}, segments:[{shot:shot.id, inFrame:0, outFrame:48, source:{shotId:shot.id}}]}));
  writeFileSync(join(root,dir,'storyboard.json'), JSON.stringify({kind:'recast_storyboard_v1', version, timelinePath,
    exportPath:'exports/' + version + '/final.mp4', target:{duration:2,width:90,height:160,fps:24}, shots, previews}));
  trace('draft');
  return {stage:'review',version,previews};
}
