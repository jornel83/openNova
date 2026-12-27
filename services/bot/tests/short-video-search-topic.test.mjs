import test from 'node:test';
import assert from 'node:assert/strict';
import {researchQuery,relevantSource} from '../projects/short-video-search-topic.mjs';

test('searches the subject without character directions, reference platform or output settings',()=>{
  assert.equal(researchQuery('用图1和图2里的两个角色介绍麻婆豆腐，参考网上的烹饪资料。'),'麻婆豆腐');
  assert.equal(researchQuery('帮我用图1和图2里的2个角色，参考某站链接里的视频，生成一个以“雪花的形成”为主题的30秒双角色科普短视频。'),'雪花的形成');
  assert.equal(researchQuery('图1是主角，图2是厨房。制作一条关于煎蛋粘锅的30秒科普视频，竖屏9:16，720p'),'煎蛋粘锅');
  assert.equal(researchQuery('参考这条视频制作一条同款视频，横屏，1080p'),'');
});

test('never searches a pasted URL or detached sharing parameters',()=>{
  const url='https://alice:pwd@example.org/watch?xsec_token=private=&src=1#detail';
  assert.equal(researchQuery(url),'');
  assert.equal(researchQuery('参考链接 '+url+'，介绍雨从哪里来\n&source=shared xsec_token=private'), '雨从哪里来');
  assert.equal(researchQuery('参考 '+url+'，主题：月食；https://example.org/other?auth=secret'),'月食');
  assert.equal(researchQuery('讲一讲 '+url),'');
  assert.equal(researchQuery(undefined),'');
});

test('keeps short subjects, meaningful durations and genuine technical topics',()=>{
  for(const title of ['原创短片','房间里的橘猫','雨从哪里来','30秒心肺复苏步骤','参考视频生成 API 的使用方法','如何用AI生成视频','生成式人工智能']){
    assert.equal(researchQuery(title),title);
  }
  assert.equal(researchQuery('雨'.repeat(230)).length,180);
});

test('drops unrelated generation API documentation, not the same hit for a technical topic',()=>{
  const hit={title:'参考视频生成 - 跳转到主要内容',url:'https://example.org/docs/model',excerpt:
    '某平台 [跳转到主要内容](#main-content) [home page](/) 文档 工作台 搜索文档 模型列表 API'};
  assert.equal(relevantSource('炒饭的做法',hit),false);
  assert.equal(relevantSource('任何其他生活选题',{title:'图生视频',excerpt:'请求参数与调用示例'}),false);
  assert.equal(relevantSource(researchQuery('参考视频生成 API 的使用方法'),hit),true);
  assert.equal(relevantSource('图生视频模型比较',hit),true);
});

test('drops navigation-only or blocked pages without requiring literal keyword overlap',()=>{
  assert.equal(relevantSource('降水',{excerpt:'[跳转到主要内容](#main-content) [首页](/) · 登录 · 注册'}),false);
  assert.equal(relevantSource('降水',{excerpt:'搜索摘要 · 请登录后查看'}),false);
  assert.equal(relevantSource('降水',{excerpt:'[首页](/) [登录](/account) 低温时水蒸气凝结成小水滴。'}),true);
  assert.equal(relevantSource('降水',{title:'资料',excerpt:'搜索摘要 · 佐证'}),true);
  assert.equal(relevantSource('降水',{title:'气象观测',url:'https://example.org/docs/rain',excerpt:'每日气象数据 API'}),true);
});
