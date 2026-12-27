import {sparkImageModel} from './images/providers.mjs';

/** Video models offered for character shots in the built-in aesthetic workflow. */
export const seedanceFast = { id: 'doubao-seedance-2-0-fast-260128', label: 'Seedance 2.0 Fast' };
export const sparkVeda = { id: 'minimax-h3-veda', label: 'MiniMax H3 Veda（本地 Spark）' };
export const happywan = { id: 'happywan', label: 'HappyWan 标准版（阿里云百炼）' };
export const happywanPrime = { id: 'happywan-prime', label: 'HappyWan 优速版（阿里云百炼）' };
export const recastVideoModels = Object.freeze([sparkVeda, happywan, happywanPrime]);
export const isHappyWanModel = id => id === happywan.id || id === happywanPrime.id;
export const isRecastVideoModel = id => recastVideoModels.some(model => model.id === id);
export const recastVideoModelLabel = id => recastVideoModels.find(model => model.id === id)?.label ?? id;

// Native medical jobs use a strict subset of each tool's public catalog.
// Snapshot the policy on confirmation; the executor still validates its own catalog.
export const recastMedia=Object.freeze({
  image:Object.freeze({provider:'spark',model:sparkImageModel,referenceCount:1,
    portraitSize:'864x1536',squareSize:'2048x2048'}),
  motion:Object.freeze({model:sparkVeda.id,ratio:'9:16',minSeconds:4,maxSeconds:15,
    width:576,height:1024,fps:24,seed:1101,audio:false,promptVersion:'i2va-v2'}),
});
const cloudProfiles = new Map([happywan, happywanPrime].map(({id}) => [id, Object.freeze({
  image: recastMedia.image,
  motion: Object.freeze({model:id,ratio:'9:16',minSeconds:4,maxSeconds:15,
    resolution:'720p',audio:false,watermark:false,promptVersion:'happywan-i2v-v1'}),
})]));

export function recastMediaFor(id){
  if(id === sparkVeda.id)return recastMedia;
  const result = cloudProfiles.get(id);
  if(!result)throw Error('recast_video_model_conflict');
  return result;
}

// A project manifest describes a template, never consent to send a frame to a cloud provider.
// A saved native confirmation owns the model for the entire edition, including retakes.
export function recastTaskModel(task){
  const model=task.recastStoryboard?.mediaProfile?.motion?.model??sparkVeda.id;
  if(!isRecastVideoModel(model)||
    (task.aestheticVideoModel!=null&&task.aestheticVideoModel!==model)||
    task.filmProduction?.shots?.some(shot=>shot.kind==='generate'&&shot.model!==model))
    throw Error('recast_video_model_conflict');
  return model;
}

// Legacy chat cards do not authorize cloud video. The native storyboard owns the selection.
export const aestheticVideoModelLabels = [sparkVeda.label];

export function resolveAestheticVideoModelField(field, { settled = false } = {}) {
  const catalog = field?.optionsSource === 'aestheticVideoModels';
  const legacy = ['model', 'characterModel', 'videoModel'].includes(field?.key) && field.label === '人物镜头生成模型';
  if (!catalog && !legacy) return field;
  // Historical cards retain the value shown when the user made the decision.
  if (settled && !catalog) return field;
  let defaultValue = sparkVeda.label;
  if (settled) {
    const selected = field.defaultValue?.trim() || field.options?.[0] || '未记录';
    defaultValue = [seedanceFast, ...recastVideoModels].find(model => model.id === selected)?.label || selected;
  }
  return { ...field, kind: 'select', options: [defaultValue], defaultValue, affectsStoryboard: false, storyboardRevisionOptions: [] };
}
