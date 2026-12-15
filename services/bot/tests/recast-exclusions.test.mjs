import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mergeConstraints,conflictsWithExclusions} from '../tasks/recast-exclusions.mjs';

const protectedTerms=['skin smoothing','deepened fine lines','skin texture','hairline changes','text','watermarks','logos'];
const previous=['artificial skin marks','graphic overlays',...protectedTerms,'eyeglasses'];

test('direct edits and references to a single feature remove only its conflicting exclusions',()=>{
  for(const feedback of [
    '模版的人物脸上会有一些白色标记线条，帮我在这一镜里也加一下，关注一下白色标记线条的动效',
    '请在面部叠加白色标记线条，保持其他细节。',
    '加白色线条，不要戴眼镜。',
    '恢复面部标记，但人物全程不戴眼镜。',
    'The template has white markings. Please add them too.',
    'Add white facial markings, but never add glasses.',
    'Do not remove the original facial markings.',
  ]){
    const retained=mergeConstraints(previous,['artificial skin marks'],feedback);
    assert.deepEqual(retained,[...protectedTerms,'eyeglasses'],feedback);
    assert.equal(conflictsWithExclusions('White facial markings gradually fade in.',retained,feedback),false);
    assert.equal(conflictsWithExclusions('She wears eyeglasses.',retained,feedback),true);
  }
});

test('descriptions, mentions and removal requests do not unlock overlays or eyewear',()=>{
  for(const feedback of [
    '模板中有标记线条，动作放慢。',
    '参考画面有白色标记线条和眼镜，也加一下。',
    '请别添加面部标记，不要让她戴眼镜。',
    '模板中有白色线条，别再加一下。',
    '去掉白色标记线条，保留原来的呼吸幅度。',
    'Do not add white markings or eyeglasses.',
    'Add a blink without glasses.',
  ]){
    const retained=mergeConstraints(previous,[],feedback);
    assert.ok(previous.every(term=>retained.includes(term)),feedback);
  }
  assert.ok(conflictsWithExclusions('White lines appear on her face.',[],'移除面部标记'));
  assert.ok(conflictsWithExclusions('She is wearing glasses.',[],'不要让她戴眼镜'));
});

test('wardrobe, jewelry and graphic edits preserve unrelated visual details and respond to the latest explicit intent',()=>{
  const prior=['necklace','accessories','earrings','eyeglasses','shirt','jacket','bandage','skin texture'];
  assert.deepEqual(mergeConstraints(prior,[],'加上耳环，换成白色衬衫，别戴眼镜'),['necklace','eyeglasses','jacket','bandage','skin texture']);
  assert.deepEqual(mergeConstraints(prior,[],'Restore the necklace, switch to a grey jacket.'),['earrings','eyeglasses','shirt','bandage','skin texture']);
  assert.deepEqual(mergeConstraints(prior,[],'加回眼镜，还是去掉眼镜。'),prior);
  assert.deepEqual(mergeConstraints(['graphic overlays','text overlays','earrings'],[],'增加动态图形叠加'),['text overlays','earrings']);
});

test('a model can release an exact previous custom term only with an explicit user request',()=>{
  const prior=['warm spotlight','eyeglasses','watermarks'];
  const feedback='Please add a warm spotlight, but remove the glasses.';
  assert.deepEqual(mergeConstraints(prior,[],feedback,['warm spotlight']),['eyeglasses','watermarks']);
  for(const [note,release] of [
    ['', ['warm spotlight']],
    ['Blink slowly.', ['warm spotlight']],
    ['Do not add a warm spotlight.', ['warm spotlight']],
    [feedback,['eyeglasses']],
    [feedback,['watermarks']],
    [feedback,['spotlight']],
    [feedback,['warm spotlight','warm spotlight']],
    [feedback,'warm spotlight'],
    [feedback,null],
  ]){
    const invalid=mergeConstraints(prior,[],note,release);
    assert.equal(conflictsWithExclusions('She blinks.',invalid,note),true);
  }
});

test('describing an outfit, negation or switching shots never lifts a previous or new exclusion',()=>{
  for(const feedback of [
    '参考图中的人物佩戴眼镜，我只要她的动作。',
    '保持原本没戴眼镜的样子',
    '不需要添加眼镜',
    '切勿添加眼镜',
    '请勿佩戴眼镜，其他不变。',
    '没有去掉眼镜，请再试一次。',
    '模板里戴着眼镜，只参照动作。',
    'S02 不要加眼镜，S04 也加一下',
    'S02 不要加眼镜，S04 要加上眼镜',
    'S02 模板里有眼镜，S04 加一下。',
    'The reference shows her wearing eyeglasses, just reproduce the movement.',
    'You do not need to add glasses.',
    'Do not add eyeglasses. Add them too.',
    'Keep her expression unchanged, without eyeglasses.',
  ]){
    const retained=mergeConstraints(['eyeglasses'],['eyewear'],feedback);
    assert.ok(retained.includes('eyeglasses')&&retained.includes('eyewear'),feedback);
    assert.ok(conflictsWithExclusions('She wears glasses.',retained,feedback),feedback);
    assert.deepEqual(mergeConstraints(['eyeglasses'],[],feedback,['eyeglasses']),[null],feedback);
  }
  assert.deepEqual(mergeConstraints(['eyeglasses'],[],'请重新戴上眼镜。'),[]);
  assert.deepEqual(mergeConstraints(['artificial skin marks'],[],
    '在模板的S12视频里人物脸上有白色标记线条，帮我在S12也加一下，关注线条动效。'),[]);
});
