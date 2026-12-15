// Only the native confirmation copies this structural hint into the durable task.
// Do not retain paths, portraits, prompts, captions, free text or clip references.
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {readJson,saveJson} from './agent-files.mjs';

const pending=new WeakMap();
function layoutFile(tasks,projectId){
  const key=createHash('sha256').update(projectId).digest('hex');
  return tasks.home&&join(tasks.home,'recast-planning','layout-'+key+'.json');
}
const fingerprint=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const types=['portrait','wardrobe','state','animation','operation','source','compare'];

export function layoutHint(shots) {
  if(!Array.isArray(shots)||shots.length>50)return;
  const hints=[];
  for(const shot of shots){
    if(!types.includes(shot?.type)||!Number.isSafeInteger(shot.endFrame))return;
    const type=['portrait','wardrobe'].includes(shot.type)?'portrait':shot.type;
    const item={type,endFrame:shot.endFrame};
    for(const k of ['frameIndex','transitionFrames','divider','templateBelow']){
      if(Number.isSafeInteger(shot[k]))item[k]=shot[k];
    }
    if(['stack','side'].includes(shot.layout))item.layout=shot.layout;
    if(shot.still===true)item.still=true;
    if(shot.independent===true)item.independent=true;
    hints.push(item);
  }
  return hints;
}

export function stageLayout(tasks,projectId,manifestSha256,signature,shots){
  if(!fingerprint(signature))return;
  const layout=layoutHint(shots);
  if(!layout?.length)return;
  if(!pending.has(tasks))pending.set(tasks,new Map());
  const staged={manifestSha256,signature,layout};
  const file=layoutFile(tasks,projectId);
  if(file)saveJson(file,staged);
  pending.get(tasks).set(projectId,staged);
}

export function confirmedLayout(tasks,projectId,manifestSha256){
  const file=layoutFile(tasks,projectId);
  let staged=pending.get(tasks)?.get(projectId);
  if(!staged&&file){
    try{staged=readJson(file);}catch{return {};}
  }
  if(!staged||staged.manifestSha256!==manifestSha256||!fingerprint(staged.signature))return {};
  const shots=layoutHint(staged.layout);
  return shots?.length?{templateLayout:{signature:staged.signature,shots}}:{};
}

export function previousLayout(tasks,signature){
  if(!fingerprint(signature))return;
  const prior=tasks.db.prepare(`SELECT json_extract(body,'$.recastStoryboard.templateLayout.shots') AS shots
    FROM background_task WHERE json_extract(body,'$.recastStoryboard.templateLayout.signature')=?
    ORDER BY rowid DESC LIMIT 1`).get(signature);
  if(prior?.shots)return layoutHint(JSON.parse(prior.shots));
}
