import test from 'node:test';
import assert from 'node:assert/strict';
import {matchDevelopmentExperience as match} from '../tasks/experience-match.mjs';

const changes={name:'conversation-change-card',description:'对话中的代码交付汇总卡。适用于同一开发任务的一轮执行同时交付 Git 补丁、源码附件和验证日志的前端。按需审阅差异。'};
const save={name:'credential-save-only-ui',description:'将多供应商设置页中的目标凭据卡简化为单一保存入口。适用于现有保存接口已支持首次写入和覆盖、托管凭据必须只读的场景。'};
const styles={name:'extract-feature-css',description:'独立工作树中的组件样式拆分与回归复核。前端功能已完成、主工程共享样式表又有变化，需要保留既有实现，仅将任务新增样式迁出共享文件并核对待审补丁。'};
const examples=[changes,save,styles];

test('matches Chinese and English variants without confusing different cards',()=>{
  assert.deepEqual(match('把会话里的代码变更折叠成摘要卡片，点击才展开 diff',examples),[changes]);
  assert.deepEqual(match('开发任务的 Git 补丁在消息里合并展示',examples),[changes]);
  assert.deepEqual(match('优化媒体生成配置，API Key 只保留一个保存按钮',examples),[save]);
  assert.deepEqual(match('Save the accessToken in settings',examples),[save]);
  assert.deepEqual(match('团队看板卡片改窄，避免和共享样式冲突',examples),[styles]);
  assert.deepEqual(match('拆分看板的样式，避免冲突',examples),[styles]);
  assert.deepEqual(match('给员工卡片加边框。补充要求\n拆到独立 CSS，避免改 workbench.css',examples),[styles]);
});

test('unrelated or repeated generic terms do not pull in background guidance',()=>{
  for(const query of ['','OpenNova 自主开发任务，新增前端功能，完成回归验证','工作事项卡片，卡片，卡片','给团队看板增加按截止日期筛选的功能','在设置里保存本地主题','排查看板与原型差异','Update the UI for this task']){
    assert.deepEqual(match(query,examples),[],query);
  }
});

test('matches open-ended topics and prioritizes exact file names without relying on skill names',()=>{
  const byFile={name:'first',description:'',topics:'src/toolbar.mjs'};
  const byTopic={name:'second',description:'看板排序和过滤'};
  const byIdentifier={name:'third',description:'',topics:'boardFilter'};
  assert.deepEqual(match('调整 toolbar.mjs 中的看板筛选',[byTopic,byIdentifier,byFile]),[byFile,byTopic,byIdentifier]);
  assert.deepEqual(match('BoardFilter',[byTopic]),[byTopic]);
  assert.deepEqual(match('优化图片裁剪比例',[{name:'crop',description:'图片裁剪'}]).map(item=>item.name),['crop']);
});

test('returns original objects, best duplicate first, ties stable and capped at three',()=>{
  const entries=['a','b','c','d','d'].map((name,index)=>Object.freeze({name,description:'凭据',topics:index===4?'凭据保存设置':''}));
  const before=entries.slice();
  Object.freeze(entries);
  const query='设置中保存密钥';
  assert.deepEqual(match(query,entries,20),[entries[4],entries[0],entries[1]]);
  assert.equal(match(query,entries,1)[0],entries[4]);
  assert.deepEqual(match(query,entries,0),[]);
  assert.deepEqual(entries,before);
});
