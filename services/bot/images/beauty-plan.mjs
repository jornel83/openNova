// Shared by the suggestion card and host. A draft can be empty or temporarily
// conflict with a keep instruction, but cannot be generated in either state.
import {validSparkSource} from './ai-edit-spec.mjs';

// The analysis preview decoder accepts at most 32 million source pixels.
export function validBeautySource(image) {
  return validSparkSource(image) && image.width * image.height <= 32_000_000;
}

function validText(value, limit, required = false) {
  return typeof value === 'string' && value.length <= limit &&
    (!required || value.trim().length > 0) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value);
}

function shapeError(plan) {
  if (!Array.isArray(plan?.items) || plan.items.length > 20) return '美化项目最多 20 项。';
  if (!Number.isInteger(plan.count) || plan.count < 1 || plan.count > 4) return '请选择生成 1～4 张。';
  if (!validText(plan.keep, 500)) return '「保持不变」最多 500 字。';
  if (!validText(plan.note, 1000)) return '「补充要求」最多 1000 字。';
  for (const item of plan.items) {
    if (!validText(item?.area, 20, true)) return '请填写美化项目名称，最多 20 字。';
    if (!validText(item.description, 200, true)) return '请填写希望呈现的变化，最多 200 字。';
    if (typeof item.on !== 'boolean' || ![0, 1, 2].includes(item.level)) return '请核对美化项目的勾选状态和程度。';
    const {point} = item;
    if (point !== undefined && (!Array.isArray(point) || point.length !== 2 ||
        ![point[0], point[1]].every(n => Number.isFinite(n) && n >= 0 && n <= 100)))
      return '美化项目定位有误，请删除并重新添加该项。';
  }
  return '';
}

export function validationError(plan) {
  const issue = shapeError(plan);
  if (issue) return issue;
  const enabled = plan.items.filter(item => item.on);
  if (!enabled.length) return '请勾选或添加至少一个美化项目。';
  const conflicts = enabled.map(item => item.area.trim()).filter(area => plan.keep.includes(area));
  return conflicts.length ? conflicts.map(area => '「' + area + '」').join('、') +
    '也写在了「保持不变」中，请取消该项或修改保留要求。' : '';
}

export function normalizeBeautyPlan(plan, {forGeneration = false} = {}) {
  if (forGeneration ? validationError(plan) : shapeError(plan)) throw Error('beauty_invalid_plan');
  return {
    items:plan.items.map(({area, description, level, on, point}) => ({
      area:area.trim(), description:description.trim(), level, on, ...(point && {point:[...point]}),
    })),
    keep:plan.keep.trim(), note:plan.note.trim(), count:plan.count,
  };
}
