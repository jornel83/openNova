import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAestheticVideoModelField } from '../aesthetic-video-models.mjs';
import { workflowModes } from '../web/workbench-workflows.mjs';

const seedance = 'Seedance 2.0 Fast';
const h3 = 'MiniMax H3 Veda（本地 Spark）';
const field = { key: 'videoModel', label: '人物镜头生成模型', optionsSource: 'aestheticVideoModels' };

test('new aesthetic forms only offer Veda, including old field shapes that can still be submitted', () => {
  assert.deepEqual(workflowModes.shot.fields.find(item => item.key === 'model').values, [h3]);
  for (const original of [field, { ...field, defaultValue: seedance }, { ...field, defaultValue: 'custom-model' },
    { kind: 'select', key: 'model', label: '人物镜头生成模型', options: [seedance, '另行指定'] },
    { kind: 'text', key: 'characterModel', label: '人物镜头生成模型' }]) {
    const parsed = resolveAestheticVideoModelField(original);
    assert.equal(parsed.defaultValue, h3);
    assert.deepEqual(parsed.options, [h3]);
    assert.equal(parsed.affectsStoryboard, false);
  }
});

test('settled cards retain the previous model and unrelated fields pass through', () => {
  for (const [id, label] of [['doubao-seedance-2-0-fast-260128', seedance], ['minimax-h3-veda', h3],
    ['MiniMax H3（本地 Spark）', 'MiniMax H3（本地 Spark）'], ['historical-endpoint', 'historical-endpoint']]) {
    const saved = resolveAestheticVideoModelField({ ...field, defaultValue: id }, { settled: true });
    assert.equal(saved.defaultValue, label);
    assert.ok(saved.options.includes(label));
  }
  const old = { kind: 'select', key: 'model', label: '人物镜头生成模型', options: ['另行指定'], defaultValue: '另行指定' };
  assert.equal(resolveAestheticVideoModelField(old, { settled: true }), old);
  const unrelated = { ...old, label: '图片模型' };
  assert.equal(resolveAestheticVideoModelField(unrelated), unrelated);
});
