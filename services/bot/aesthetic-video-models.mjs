import {sparkImageModel} from './images/providers.mjs';

/** Video models offered for character shots in the built-in aesthetic workflow. */
export const seedanceFast = { id: 'doubao-seedance-2-0-fast-260128', label: 'Seedance 2.0 Fast' };
export const sparkVeda = { id: 'minimax-h3-veda', label: 'MiniMax H3 Veda（本地 Spark）' };
// Native medical jobs use a strict subset of each tool's public catalog.
// Snapshot the policy on confirmation; the executor still validates its own catalog.
export const recastMedia=Object.freeze({
  image:Object.freeze({provider:'spark',model:sparkImageModel,referenceCount:1,
    portraitSize:'864x1536',squareSize:'2048x2048'}),
  motion:Object.freeze({model:sparkVeda.id,ratio:'9:16',minSeconds:4,maxSeconds:15,
    width:576,height:1024,fps:24,seed:1101,audio:false,promptVersion:'i2va-v2'}),
});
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
    defaultValue = [seedanceFast, sparkVeda].find(model => model.id === selected)?.label || selected;
  }
  return { ...field, kind: 'select', options: [defaultValue], defaultValue, affectsStoryboard: false, storyboardRevisionOptions: [] };
}
