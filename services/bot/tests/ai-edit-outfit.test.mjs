import test from 'node:test';
import assert from 'node:assert/strict';
import {promptFor} from '../images/ai-edit-files.mjs';

function prompt(brief,numbers=[2],provider='spark'){
  const refs=numbers.map(number=>({number}));
  return promptFor({},{provider,brief,refs}).prompt;
}

test('Spark transfers an entire outfit from the requested picture and preserves other subjects',()=>{
  for(const brief of ['换上图2的衣服','帮我将角色的服装改成图2里的角色服装','换成参考图里的衣服','穿上第二张的服饰']){
    const text=prompt(brief);
    assert.match(text,/完整替换为图 2 中人物所穿的整套服装/);
    assert.match(text,/领口、袖型、颜色、面料和装饰/);
    assert.match(text,/保留图 1 的脸、发型、其他人物和背景/);
  }
});

test('Spark assigns only the garment source after compacting user-visible picture numbers',()=>{
  const text=prompt('把图一的衣服换成图六的服装，背景用图三',[3,6]);
  assert.match(text,/把图 1的衣服换成图 3的服装，背景用图 2/);
  assert.match(text,/完整替换为图 3 中人物/);
  assert.doesNotMatch(text,/完整替换为图 2/);
  assert.throws(()=>prompt('换上图3的衣服'),/ai_edit_missing_reference/);
});

test('do not override partial edits, negations, ambiguous sources or other generation paths',()=>{
  for(const brief of ['换上图2的上衣','只把衣服颜色换成图2的','衣服不要换成图2的',
    '衣服不变，背景换成图2','用图2的服装风格','参考图1的服装，换一下服装',
    '衣服换成图2的，只参考颜色','换成图2的衣服，只换上衣','换装，参考图2的背景',
    '把图2的衣服换成图1的','保留衣服，把发型换成图2的','把背景换成图2']){
    assert.doesNotMatch(prompt(brief),/完整替换/);
  }
  assert.doesNotMatch(prompt('换上图2或图3的衣服',[2,3]),/完整替换/);
  assert.doesNotMatch(prompt('换成参考图里的衣服',[2,3]),/完整替换/);
  assert.doesNotMatch(prompt('换装',[]),/完整替换/);
  assert.doesNotMatch(prompt('换上图2的衣服',[2],'cloud'),/完整替换/);
});
