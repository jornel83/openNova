import test from 'node:test';
import assert from 'node:assert/strict';
import { menus, staffViews, taskViews, workbenchRoute } from '../web/workbench-navigation.mjs';
import { FILM_SCENE_INSTRUCTIONS, UI_CARD_INSTRUCTIONS } from '../ui-protocol.mjs';
import {
  composeBriefKickoffPrompt,
  composeProductionGoal,
  composeRecastGoal,
  composeRecastKickoffPrompt,
  sceneMeta,
  workflowModes,
} from '../web/workbench-workflows.mjs';

test('workbench navigation supports scenes, workflow card modes, and v1 concise staff roster', () => {
  assert.deepEqual(Object.keys(menus), ['work', 'staff', 'tasks']);
  assert.deepEqual(Object.keys(staffViews), ['roster']);
  assert.deepEqual(Object.keys(taskViews), ['all', 'active', 'attention', 'closed']);

  assert.deepEqual(workbenchRoute(''), { menu: 'work', view: 'home' });
  assert.deepEqual(workbenchRoute('#/work/new'), { menu: 'work', view: 'new', scene: null, mode: null });
  assert.deepEqual(workbenchRoute('#/work/new/film'), { menu: 'work', view: 'new', scene: 'film', mode: null });
  assert.deepEqual(workbenchRoute('#/work/new/social'), { menu: 'work', view: 'new', scene: 'social', mode: null });
  assert.deepEqual(workbenchRoute('#/work/new/general'), { menu: 'work', view: 'new', scene: 'general', mode: null });
  assert.deepEqual(workbenchRoute('#/work/new/film/recast'), { menu: 'work', view: 'new', scene: 'film', mode: 'recast' });
  assert.deepEqual(workbenchRoute('#/work/new/social/cover'), { menu: 'work', view: 'new', scene: 'social', mode: 'cover' });

  // Mismatched scene/mode or invalid scene falls back cleanly.
  assert.deepEqual(workbenchRoute('#/work/new/social/recast'), { menu: 'work', view: 'new', scene: 'social', mode: null });
  assert.deepEqual(workbenchRoute('#/work/new/unknown/recast'), { menu: 'work', view: 'new', scene: null, mode: null });

  // Removed staff tabs redirect cleanly to roster.
  assert.deepEqual(workbenchRoute('#/staff/skills'), { menu: 'staff', view: 'roster' });
  assert.deepEqual(workbenchRoute('#/staff/watch'), { menu: 'staff', view: 'roster' });

  assert.deepEqual(workbenchRoute('#/work/project/project-123'), { menu: 'work', view: 'project', id: 'project-123' });
  assert.deepEqual(workbenchRoute('#/tasks/attention/task-9'), { menu: 'tasks', view: 'attention', id: 'task-9' });
});

test('workflow goal composers format recast and brief submissions cleanly', () => {
  assert.equal(Object.keys(workflowModes).length, 8);
  const recastGoal = composeRecastGoal({
    assets: { template: 'ref.mp4', before: 'a.png', after: 'b.png' },
    source: '机构自制模板',
  });
  assert.match(recastGoal, /ref\.mp4/);
  assert.match(recastGoal, /a\.png/);
  assert.match(recastGoal, /b\.png/);
  assert.match(recastGoal, /机构自制模板/);

  const shotGoal = composeProductionGoal('shot', '人物自然眨眼后轻转头', { startFrom: '已有首帧', firstFrame: 'hero.png', duration: '5 秒' });
  assert.match(shotGoal, /\[镜头生成\]/);
  assert.match(shotGoal, /已有首帧/);
  assert.match(shotGoal, /hero\.png/);

  const briefPrompt = composeBriefKickoffPrompt('plan', '策划三篇护肤科普选题', { platform: '小红书', quantity: '3 个' });
  assert.match(briefPrompt, /小红书/);
  assert.match(briefPrompt, /json-render/);
});

test('recast binds the kickoff to the project and its uploaded assets without prescribing three panels', () => {
  const recastPrompt = composeRecastKickoffPrompt({
    title: '单镜头模板',
    source: '机构模板',
    uploaded: {
      template: { relativePath: 'inputs/template-long-take.mp4', originalName: 'long-take.mp4' },
      before: { relativePath: 'inputs/before-a.png', originalName: 'a.png' },
      after: { relativePath: 'inputs/after-b.png', originalName: 'b.png' },
    },
  });
  assert.match(recastPrompt, /^围绕当前项目「单镜头模板」/);
  assert.match(recastPrompt, /inputs\/template-long-take\.mp4/);
  assert.match(recastPrompt, /inputs\/before-a\.png/);
  assert.match(recastPrompt, /inputs\/after-b\.png/);
  assert.match(recastPrompt, /json-render/);
  for (const text of [recastPrompt, FILM_SCENE_INSTRUCTIONS, UI_CARD_INSTRUCTIONS, ...sceneMeta.film.starters]) {
    assert.doesNotMatch(text, /三格分镜|分镜三格/);
  }
  const missingReceipt = composeRecastKickoffPrompt({ title: '单镜头模板', source: '自制', uploaded: {} });
  assert.doesNotMatch(missingReceipt, /inputs\//);
});
