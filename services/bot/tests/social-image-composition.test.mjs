import assert from 'node:assert/strict';
import test from 'node:test';
import {compositionFor} from '../projects/social-image-composition.mjs';

const text='画一组国风人像。长发女子身穿月白色衣衫，侧身低头，窗外的阳光洒进书房，安静自然。';
// Reproduce the framing clause from the sanitized portrait trace without requiring project data.
const before='清雅含蓄的国风人像写真，长发女子身穿月白色交领汉服，侧身低头。窗外温暖的阳光穿过木格窗洒进书房。竖幅构图，';
const after='，适当留白，浅景深，低饱和月白与暖木色调，细腻真实的肌肤质感，柔和胶片光感。';
const visual=before+'交替呈现侧颜近景、半身与环境人像'+after;
const each=options=>[0,1].map(index=>compositionFor({count:2,index,...options}));

test('split the reported three framings across candidates without dropping subject, action, light or style',()=>{
  assert.deepEqual(each({text,visual,scene:0}),['侧颜近景','半身'].map(size=>before+size+after+'单幅完整画面。'));
  assert.equal(compositionFor({text,visual}),before+'侧颜近景'+after+'单幅完整画面。');
});

test('local portrait fallback supplies one distinct view per image without asking for a group',()=>{
  for(const plan of [null,undefined,'','   ',text]){
    assert.deepEqual(each({text,visual:plan}),['近景','半身'].map(size=>text.slice(3)+size+'，单幅完整画面。'));
  }
  assert.equal(compositionFor({text:'旅行封面，樱花花瓣随风落下',scene:2,count:2}),'旅行封面，樱花花瓣随风落下。单幅完整画面。');
});

test('split explicit views in author order, even when a planner suggests a different list',()=>{
  for(const text of ['画两张国风人像，第一张特写，第二张半身。','国风人像，分别采用特写和半身','国风人像，特写、半身各一张']){
    assert.deepEqual(each({text}),['特写','半身'].map(size=>'国风人像，'+size+'。单幅完整画面。'));
    assert.deepEqual(each({text,visual}),['特写','半身'].map(size=>before+size+after+'单幅完整画面。'));
  }
});

test('one explicit framing wins for both candidates and a fixed camera is appended only by the host',()=>{
  for(const text of ['国风人像，半身','国风人像，不要全身，要半身']){
    assert.deepEqual(each({text,visual}),Array(2).fill(before+'半身'+after+'单幅完整画面。'));
  }
  for(const camera of [1,2,3]){
    for(const prompt of each({text,visual,camera})){
      assert.doesNotMatch(prompt,/近景|半身|环境人像|交替|远景|全身|特写/);
      assert.match(prompt,/月白色交领汉服.*侧身低头.*木格窗.*竖幅构图，适当留白，浅景深/);
    }
  }
});

test('only an explicit authored panel layout allows several views together',()=>{
  for(const layout of ['四宫格','三联画','拼图','左右分屏','多格漫画','split-screen']){
    const text='国风人像，'+layout+'，包括近景、半身与环境人像，题字「回眸」。';
    assert.deepEqual(each({text,visual}),[text,text]);
  }
  for(const text of ['国风人像，不要拼图和分屏','国风人像，禁止四宫格','国风人像']){
    const plan='国风人像，三宫格拼图，依次呈现特写、半身、全身。';
    assert.deepEqual(each({text,visual:plan}),['近景','半身'].map(size=>'国风人像。'+size+'，单幅完整画面。'));
  }
});

test('multi-reference assignments, literal copy and physical inscriptions survive framing cleanup',()=>{
  const refs='用 @图2 的人物和 @图1 的书房，保留 @图2 衣服上的「四宫格」绣字，右下角题字“近景、半身与环境人像”';
  assert.deepEqual(each({text:refs+'，交替呈现特写、全身照',refCount:2}),['特写','全身照'].map(size=>refs+'，'+size+'。单幅完整画面。'));
  const copy='茶具海报，茶罐上写着「春日，。！」，标题写上 OpenNova';
  assert.equal(compositionFor({text:copy}),copy+'。单幅完整画面。');
});

test('wardrobe, multiple objects, landscape depth and historical image references keep their own wording',()=>{
  for(const text of [
    '穿半身裙的国风女子，侧身低头',
    '国风女子身穿一套汉服，前景是花、远景是山',
    '一套汉服，搭配半身裙',
    '一组茶具的产品照片',
    '保留第一组图1的衣服，使用第二组图1的背景',
  ]){
    for(const camera of [0,1]){
      for(const prompt of each({text,camera}))assert.ok(prompt.includes(text),prompt);
    }
  }
});

test('per-image labels and reverse-ordered framing lists leave no instructions for several pictures',()=>{
  for(const visual of [
    '一组国风女子肖像，第一张侧颜近景，第二张半身，第三张环境人像。',
    '国风人像，侧颜近景、半身与环境人像交替呈现。',
    '国风人像，分别展示侧颜近景、半身、全身三个角度。',
  ]){
    for(const [i,description] of each({text,visual}).entries()){
      assert.match(description,i===0?/侧颜近景/:/半身/);
      assert.doesNotMatch(description,/一组|第|交替|三个角度|分别|环境人像|全身/);
    }
  }
  for(const visual of ['女子，交替呈现人物侧脸、背影和正面。','国风女子，采用从特写到半身再到远景的不同拍摄角度。']){
    assert.deepEqual(each({text,visual}),each({text}));
  }
});
