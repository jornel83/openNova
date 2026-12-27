import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { menus, staffViews, taskViews, workbenchRoute } from '../web/workbench-navigation.mjs';
import { FILM_SCENE_INSTRUCTIONS, FIXED_RECAST_INSTRUCTIONS, UI_CARD_INSTRUCTIONS } from '../ui-protocol.mjs';
import {
  composeBriefKickoffPrompt,
  composeProductionGoal,
  composeRecastGoal,
  composeRecastKickoffPrompt,
  composeRecastResumePrompt,
  sceneMeta,
  workflowModes,
} from '../web/workbench-workflows.mjs';

test('workbench navigation supports scenes, workflow card modes, staff roster and independent board', () => {
  assert.deepEqual(Object.keys(menus), ['work', 'staff', 'tasks']);
  assert.deepEqual(staffViews, { roster:'员工名册', board:'团队看板', skills:'技能库', watch:'总管值守' });
  assert.deepEqual(workbenchRoute('#/staff/board'), { menu:'staff', view:'board' });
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

  // Employee tools have independent routes.
  assert.deepEqual(workbenchRoute('#/staff/skills'), { menu: 'staff', view: 'skills' });
  assert.deepEqual(workbenchRoute('#/staff/watch'), { menu: 'staff', view: 'watch' });

  assert.deepEqual(workbenchRoute('#/work/project/project-123'), { menu: 'work', view: 'project', id: 'project-123' });
  assert.deepEqual(workbenchRoute('#/tasks/attention/task-9'), { menu: 'tasks', view: 'attention', id: 'task-9' });
});

test('workflow goal composers format recast and brief submissions cleanly', () => {
  assert.deepEqual(sceneMeta.film.cardKeys, ['recast','image-edit','ai-edit','beauty']);
  assert.deepEqual(workbenchRoute('#/work/new/film/image-edit'), { menu:'work',view:'new',scene:'film',mode:'image-edit' });
  assert.deepEqual(sceneMeta.film.cardKeys.filter(key => workflowModes[key].pending), []);
  assert.equal(workbenchRoute('#/work/new/film/ai-edit').mode,'ai-edit');
  const recastGoal = composeRecastGoal({
    assets: { template: 'ref.mp4', before: 'a.png', after: 'b.png' },
    source: '机构自制模板',
    brief: '只替换人物，保留模板服装',
  });
  assert.match(recastGoal, /ref\.mp4/);
  assert.match(recastGoal, /a\.png/);
  assert.match(recastGoal, /b\.png/);
  assert.match(recastGoal, /机构自制模板/);
  assert.match(recastGoal, /只替换人物，保留模板服装/);

  const shotGoal = composeProductionGoal('shot', '人物自然眨眼后轻转头', { startFrom: '已有首帧', firstFrame: 'hero.png', duration: '5 秒' });
  assert.match(shotGoal, /\[镜头生成\]/);
  assert.match(shotGoal, /已有首帧/);
  assert.match(shotGoal, /hero\.png/);

  const briefPrompt = composeBriefKickoffPrompt('live', '周五夜读', { phase: '开播准备', source: '仅使用我的描述' });
  assert.match(briefPrompt, /周五夜读/);
  assert.match(briefPrompt, /开播准备/);
  assert.match(briefPrompt, /请勿调用工具、采集数据、生成媒体或发布内容/);
  assert.match(composeBriefKickoffPrompt('shot', '人物自然眨眼'), /json-render/);
});

test('recast binds the kickoff to the project and its uploaded assets without prescribing three panels', () => {
  const recastPrompt = composeRecastKickoffPrompt({
    title: '单镜头模板',
    source: '机构模板',
    brief: '保留模板服装',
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
  assert.match(recastPrompt, /analysis\/recast-storyboard\.json/);
  assert.match(recastPrompt, /保留模板服装/);
  for (const text of [recastPrompt, FILM_SCENE_INSTRUCTIONS, UI_CARD_INSTRUCTIONS, ...sceneMeta.film.starters]) {
    assert.doesNotMatch(text, /三格分镜|分镜三格/);
  }
  const missingReceipt = composeRecastKickoffPrompt({ title: '单镜头模板', source: '自制', uploaded: {} });
  assert.doesNotMatch(missingReceipt, /inputs\//);
});

test('resumed recast analysis does not guess missing inputs or copy outside paths into the prompt', () => {
  const paths={template:'inputs/template.mp4',before:'inputs/a.png',after:'inputs/b.png'};
  for(const before of [undefined,'/private/a.png','inputs/../a.png','inputs/..','inputs/one\ntwo.png','inputs/dir\\a.png']){
    assert.throws(()=>composeRecastResumePrompt({title:'旧项目',inputPaths:{...paths,before}}),/recast_input_unavailable/);
  }
});

test('custom recasts choose a portrait and edit purpose per shot across the kickoff, host and skill', () => {
  const kickoff = composeRecastKickoffPrompt({title:'不同镜序', source:'机构模板', uploaded:{}});
  const guides = ['SKILL.md', 'references/opennova.md'].map(file =>
    readFileSync(new URL('../../../skills/aesthetic-video-workflow/' + file, import.meta.url), 'utf8'));
  for (const text of [kickoff, FIXED_RECAST_INSTRUCTIONS, ...guides]) {
    assert.match(text, /recast_first_frame\(\{shotId, frameIndex, portrait, purpose\}\)/);
    for (const word of ['before', 'after', 'wardrobe', 'state', 'MiniMax H3 Image']) {
      assert.ok(text.includes(word), word);
    }
    assert.doesNotMatch(text, /每镜独立以同一张前状态图|以本项目前状态图为唯一图片参考/);
  }
  assert.doesNotMatch(kickoff, /S0\d/);
  assert.match(FIXED_RECAST_INSTRUCTIONS, /S02 用前状态原照、S06 用后状态原照/);
});

test('both film prompts distinguish resuming a paused recast from changing its scope', () => {
  for (const prompt of [FIXED_RECAST_INSTRUCTIONS, FILM_SCENE_INSTRUCTIONS]) {
    assert.match(prompt, /film_production_status[^\n]+controls\.canResume 为 true[^。]+background_agent_continue，仅传 id（取自 taskId）和最新 runId/);
  }
  assert.match(FILM_SCENE_INSTRUCTIONS, /没有 controls[^。]+background_agent_continue[^。]+filmRevision 和 filmScope/);
});

test('medical storyboards carry the edition used to authorize the film', () => {
  assert.match(FILM_SCENE_INSTRUCTIONS, /minimax-h3-veda/);
  assert.match(FILM_SCENE_INSTRUCTIONS, /compose_first_frame\.py/);
  for (const key of ['filmEdition', 'generateShots', 'timelineSha256']) {
    assert.ok(FILM_SCENE_INSTRUCTIONS.includes(key));
  }
  assert.match(UI_CARD_INSTRUCTIONS, /storyboardRevisionOptions/);
});

test('the film guide provides an executable timeline for generation and local sources', () => {
  const guide=readFileSync(new URL('../../../skills/aesthetic-video-workflow/references/opennova.md',import.meta.url),'utf8');
  const recipe=JSON.parse(guide.split('### 保存当前版本的可执行时间线')[1].split('```json')[1].split('```')[0]);
  assert.equal(recipe.kind,'film_edit_v1');
  assert.deepEqual(recipe.segments.map(s=>[s.shot,s.inFrame,s.outFrame]),[['A',0,24],['B',24,48],['C',48,72]]);
  assert.equal(recipe.segments[1].source.shotId,'B');
  assert.equal(recipe.segments[2].bottom.startFrame,24);
});

test('shot feedback stays at the proposal until the user requests a fresh take', () => {
  assert.match(FILM_SCENE_INSTRUCTIONS, /先给修改方案[^。]+停在方案/);
  assert.match(FILM_SCENE_INSTRUCTIONS, /明确要求重新生成所指镜头后[^。]+film_production_status/);
  assert.match(FILM_SCENE_INSTRUCTIONS, /通用的“要求返工”[^。]+不授权再次生成/);
  assert.match(FILM_SCENE_INSTRUCTIONS, /background_agent_continue 的 text[^。]+filmScope\.retries/);
  const guide = readFileSync(new URL('../../../skills/aesthetic-video-workflow/references/opennova.md', import.meta.url), 'utf8');
  const example = JSON.parse(guide.split('#### 单镜修改')[1].split('```json')[1].split('```')[0]);
  assert.equal(example.filmScope.allowEdit, false);
  assert.deepEqual(example.filmScope.generateShots, ['S05']);
  assert.deepEqual(example.filmScope.retries, [{shotId:'S05',outputDir:'exports/S05/take-02'}]);
  assert.match(example.text, /转头更慢/);
});

test('social has six direct creation routes and preserves the legacy cover shortcut', () => {
  const modes = ['write','live','short-video','short-video-recast','music','mv'];
  assert.deepEqual(sceneMeta.social.cardKeys,modes);
  assert.deepEqual(modes.map(key=>workflowModes[key].title),
    ['图片创作','直播小助手','短视频创作','短视频换角色','音乐生成','MV 制作']);
  for (const mode of [...modes,'cover']) {
    assert.deepEqual(workbenchRoute('#/work/new/social/'+mode),{menu:'work',view:'new',scene:'social',mode});
    assert.equal(workbenchRoute('#/work/new/film/'+mode).mode,null);
  }
  for (const mode of ['plan','analytics','live-clips','schedule','recast','unknown']) {
    assert.deepEqual(workbenchRoute('#/work/new/social/'+mode),{menu:'work',view:'new',scene:'social',mode:null});
    assert.deepEqual(workbenchRoute('#/work/project/'+mode),{menu:'work',view:'project',id:mode});
  }
  assert.equal(sceneMeta.social.placeholder,'也可以直接描述你想创作的内容…');
});
