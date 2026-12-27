/** A beauty project has exactly one immutable original, even across branches. */
import {randomUUID} from 'node:crypto';
import {inputOf} from '../images/ai-edit-files.mjs';
import {analyzeBeauty,beautyPrompt} from '../images/beauty-vision.mjs';
import {normalizeBeautyPlan} from '../images/beauty-plan.mjs';
import {bindImageFiles} from '../images/image-directory.mjs';
import {createSplitExporter} from '../images/split-export.mjs';

export const beautyActions={
  analyze:['base','brief','allowVision'],reanalyze:['allowVision'],
  generate:['plan','provider','fromVersion','allowGeneration'],
};

function original(projects,projectId,base){
  const group=bindImageFiles(projects,projectId,[base]).groups[0];
  if(projects.store.reference(group.referenceId).source.slot!=='beauty-base')throw Error('image_edit_source_changed');
  return group;
}

export function startReading(deps,w,body){
  if(body.allowVision!==true)throw Error('beauty_consent');
  const brief=body.action==='analyze'?body.brief??'':w.beauty.brief;
  if(w.rounds.length||typeof brief!=='string'||brief.length>1000)throw Error('ai_edit_invalid');
  const group=original(deps.projects,w.projectId,w.beauty?.base??body.base);
  const providerRef=deps.providerRef?.();
  w.beauty={base:inputOf(group),brief:brief.trim(),analysis:'reading'};
  w.status='running';
  w.batch={kind:'analyze',requestId:'beauty-'+randomUUID(),skillVersion:deps.getRuntime?.()?.version};
  // Only the in-memory dispatch carries consent to make this one vision request.
  return {group,providerRef};
}

export async function readPortrait(deps,w,params,signal){
  if(!params){
    Object.assign(w.beauty,{analysis:'failed',reason:'上次分析已中断，请重新分析原照。'});
    return;
  }
  const {group,providerRef}=params;
  const exporter=createSplitExporter({...deps,runner:deps.previewRunner});
  const bytes=await exporter.preview({...w,...w.batch},group,signal);
  const base=inputOf(group);
  original(deps.projects,w.projectId,base);
  const result=await analyzeBeauty({readNative:deps.readNative,providerRef,signal,bytes,
    mime:'image/jpeg',filename:'portrait.jpg',brief:w.beauty.brief});
  original(deps.projects,w.projectId,base);
  const {status,reason,plan,title}=result;
  Object.assign(w.beauty,{base,analysis:status,reason,plan,title});
}

export function beautyRound(w,{plan:input,fromVersion,provider='spark'}){
  const {analysis,base}=w.beauty;
  if(analysis!=='ready'||!['spark','cloud'].includes(provider))throw Error('ai_edit_invalid');
  if(w.rounds.length||fromVersion!==undefined){
    if(!Number.isSafeInteger(fromVersion)||!w.rounds[fromVersion-1])throw Error('ai_edit_changed');
  }
  const plan=normalizeBeautyPlan(input,{forGeneration:true});
  return {version:w.rounds.length+1,provider,plan,fromVersion,count:plan.count,brief:plan.note,
    base:{...base},original:{...base},refs:[],prompt:beautyPrompt(plan),createdAt:Date.now(),receipts:[],candidates:[]};
}
