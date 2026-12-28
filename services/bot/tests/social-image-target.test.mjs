import test from 'node:test';
import assert from 'node:assert/strict';
import {socialMentions} from '../images/social-image-spec.mjs';
import {ambiguousSocialSources,excludedSocialSource,missingSocialSlot,socialEditRequest,suggestSocialTarget} from '../images/social-image-target.mjs';

const file=id=>({id,name:id+'.png',width:960,height:1280,path:'not-public',sha256:'not-public'});
const group=(...ids)=>({selected:null,refs:[],order:[],
  candidates:ids.map((id,index)=>({index,status:'ready',file:file(id)}))});

test('unambiguous follow-ups reuse only the selected or sole successful image',()=>{
  const two=group('a','b');
  for(const text of ['更高级','让产品更突出','只改衣服颜色','帮我改一下背景','去掉文字','帮我加一句广告语']){
    assert.equal(socialEditRequest(text),true,text);
    assert.equal(suggestSocialTarget(text,[two]).target,undefined,text);
    assert.equal(suggestSocialTarget(text,[{...two,selected:1}]).target.file.id,'b',text);
    assert.equal(suggestSocialTarget(text,[group('a'),group()]).target.file.id,'a',text);
  }
  for(const text of ['画一张更高级的海报','生成一张海报，画面要让产品突出','旅行风景，构图一致',
    '海报标题「图2的风格改图1」','画两张国风女子，第一张正脸，第二张背影']){
    assert.equal(suggestSocialTarget(text,[group('a')]),null,text);
  }
  const ad=suggestSocialTarget('帮我在图1里加一句广告语，类似心情气爽的意思',[{...two,selected:1}]);
  assert.equal(ad.target.file.id,'a');
  assert.doesNotMatch(JSON.stringify(ad),/not-public/);
});

test('上一版 follows a real edit input rather than current selection, failed plans or neighboring groups',()=>{
  const first={...group('a','b'),selected:0};
  const latest={...group('c'),refs:[file('a'),file('b')],order:[1],prompt:'使用 @图2'};
  const rounds=[first,group('unrelated'),latest,group()];
  for(const prompt of ['上一版','将前一版的标题拿掉','回到上一版再改衣服']){
    const {target}=suggestSocialTarget(prompt,rounds);
    assert.deepEqual([target.group,target.index,target.file.id],[1,2,'b']);
  }
  assert.equal(suggestSocialTarget('上一版',[first,group('c')]).target.file.id,'a');
  assert.equal(suggestSocialTarget('上一版',[group('a','b'),group('c')]).target,undefined);
  assert.equal(suggestSocialTarget('上一版',[first]).target,undefined);
  assert.equal(suggestSocialTarget('上一版',[first,{...latest,order:[0,3]}]).target,undefined);
  assert.equal(suggestSocialTarget('不要用上一版，重新创作',[first,latest]),null);
  const uploaded={...latest,refs:[file('upload-a'),file('upload-b')]};
  const fromUpload=suggestSocialTarget('上一版去字',[uploaded]);
  assert.equal(fromUpload.target.uploaded,true);
  assert.equal(fromUpload.target.file.id,'upload-b');
  assert.doesNotMatch(JSON.stringify(fromUpload),/upload-a|not-public/);
  const multiple=suggestSocialTarget('上一版',[first,{...latest,order:[1,0]}]);
  assert.equal(multiple.target,undefined);
  assert.deepEqual(multiple.choices.map(x=>x.file.id),['b','a']);
});

test('one composition may target both named history slots even when the second image was mentioned first',()=>{
  const first={...group('a','b'),selected:1};
  for(const text of ['图2的风格改图1','用图1人物和图2的背景','图1的衣服换成图2的颜色',
    '图1去文字，图2作为背景','把图二的衣服换给图一','参考图1和图2创作一张插画']){
    const {targets,target}=suggestSocialTarget(text,[first]);
    assert.equal(target,undefined);
    assert.deepEqual(targets?.map(t=>t.file.id),['a','b'],text);
    const resolved=socialMentions(text,targets.map(t=>t.file.id),[first]);
    assert.deepEqual(resolved.order,[0,1]);
    assert.equal(ambiguousSocialSources(resolved.text,2),false,text);
  }
  for(const text of ['图1和图2都去字','把第一组图1和第二组图1合成','不要把这两张图拼成一张，分别去掉字幕',
    '第一张不动，第二张提亮','图1的风格改图3','图1的风格改图2或图3','图1和图2','只参考图1，不参考图2']){
    const result=suggestSocialTarget(text,[first,first]);
    assert.equal(result.target,undefined,text);
    assert.equal(result.targets,undefined,text);
    assert.ok(result.choices.length);
  }
});

test('transport numbering is stable across sparse, reversed, repeated and mixed mentions',()=>{
  const refs=['a','b','c','d'];
  for(const [prompt,text,order] of [
    ['图4的风格改图2','图2的风格改图1',[1,3]],
    ['@图4 的风格改 @图2，保留 @图4','图1 的风格改 图2，保留 图1',[3,1]],
    ['让图4靠近 @图2，保留图２','让图2靠近 图1，保留图1',[1,3]],
    ['图2去字','图1去字',[1]],
    ['使用图3，写「图2 和 @图4」','使用图1，写「图2 和 @图4」',[2]],
    ['请融合这几张图片','请融合这几张图片',[0,1,2,3]],
  ])assert.deepEqual(socialMentions(prompt,refs),{text,order},prompt);
  assert.throws(()=>socialMentions('@图3',['a','b']),/social_image_missing_ref/);
});

test('mixed ordinal and slot addresses bind both sources while candidate framing remains verbatim',()=>{
  const refs=['a','b'];
  for(const [prompt,text,order] of [
    ['用图2的风格修改第一张','用图2的风格修改图1',[0,1]],
    ['用@图2的风格修改第一张','用图1的风格修改图2',[1,0]],
    ['把图2的人物放到第1张里','把图2的人物放到图1里',[0,1]],
    ['把@图2的人物放到第１张里','把图1的人物放到图2里',[1,0]],
    ['让第二张的风格与图1一致','让图2的风格与图1一致',[0,1]],
    ['用@图2生成两张，第一张正面，第二张侧脸','用图1生成两张，第一张正面，第二张侧脸',[1]],
    ['画两张，第一张近景，第二张全身','画两张，第一张近景，第二张全身',[0,1]],
  ]){
    assert.deepEqual(socialMentions(prompt,refs),{text,order},prompt);
    assert.equal(ambiguousSocialSources(text,order.length),false,prompt);
  }
  assert.equal(ambiguousSocialSources('图2和第一张分别去字',2),true);
  assert.deepEqual(suggestSocialTarget('用图2的风格修改第一张',[group(...refs)]).targets.map(item=>item.file.id),refs);
});

test('single historical rebasing is proven by the original slot, not inferred for a missing upload',()=>{
  const history=[group('a','b')];
  for(const item of ['b',file('b')]){
    for(const prompt of ['图2去字','第2张去字','第二张去字']){
      const result=socialMentions(prompt,[item],history);
      assert.deepEqual(result,{text:'图1去字',order:[0]});
      assert.equal(ambiguousSocialSources(result.text,1),false);
    }
  }
  for(const item of ['a','upload','other-project']){
    const {text}=socialMentions('请改图2',[item],history);
    assert.equal(missingSocialSlot(text,1),true);
    assert.equal(ambiguousSocialSources(text,1),true);
  }
  assert.equal(missingSocialSlot('写「图2」',1),false);
  assert.equal(missingSocialSlot('第一张正脸，第二张侧脸',1),false);
  assert.equal(missingSocialSlot('把第一张的背景换成第三张里的天空',2),true);
});

test('bound references reject missing, excluded and explicitly batched sources',()=>{
  for(const text of ['图1和图2都换背景','上面两张都去字','图1和图2各去一次文字',
    '请改图3','从零开始，参考图3','参考图1，不要用图2','排除图2','忽略第二张',
    '分别改图1和图2','两张图分别去字','请批量修改','所有图片都去掉标题',
    '参考第一组图1和第二组图2','不要把这两张图拼成一张，分别去掉字幕']){
    assert.equal(ambiguousSocialSources(text,2),true,text);
  }
  assert.equal(ambiguousSocialSources('上面两张都去字',1),true);
  assert.equal(ambiguousSocialSources('参考这两张图片',1),true);
  assert.equal(suggestSocialTarget('不要用图2',[group('a','b')]).target,undefined);
  assert.equal(ambiguousSocialSources('不要用图1',1),true);
});

test('explicitly denied transfer or reference blocks both input orders, including renumbered @ slots',()=>{
  for(const prompt of [
    '不要把图2发给模型，只修改图1','不要将图2上传，只修改图1','只改图1，图2不要上传',
    '仅使用图1，图2不参与发送','请修改图1，第二张不参与上传','图2不参与引用，只改图1',
    '不要把图2作为参考，给图1加字','只修改图2，请勿把图1发给模型','别将第一张上传，修改第二张',
    '请勿引用 @图2，只改 @图1','只改 @图2，@图1 请勿上传','别把 @图2 作为参考，给 @图1 加字',
    '不要将 @图1 发给模型，参考 @图2','只改图2，图1不作为参考','只改图2，别发送图1',
    '只改图1，图2不用上传','图2不要发，改图1','只改图1，图2不用','请勿用图2，参考图1',
  ]){
    const {text,order}=socialMentions(prompt,['a','b']);
    assert.equal(order.length,2,prompt);
    for(const brief of [prompt,text]){
      assert.equal(excludedSocialSource(brief),true,brief);
      assert.equal(ambiguousSocialSources(brief,order.length),true,brief);
    }
  }
  for(const prompt of [
    '图2保持原样，参照图2修改图1','图2不要改，用图2的风格修改图1','请勿把 @图2 的文字去掉，参考 @图1',
    '图2提供参考，给图1写上「不要把图2发给模型」','图2不要发光，图1的背景不变',
    '图2不用改，参照图2调整图1','图1不用修改，用图1做图2的背景',
  ]){
    const {text,order}=socialMentions(prompt,['a','b']);
    assert.equal(excludedSocialSource(text),false,prompt);
    assert.equal(ambiguousSocialSources(text,order.length),false,prompt);
  }
});

test('the model determines creative roles once all sources are bound',()=>{
  for(const text of ['帮我改一下背景','去掉文字','只改衣服颜色','帮我加上广告语，类似清爽怡人的意思',
    '人物和背景都要改得自然一点','仅添加这一句广告语，字都加粗','用图2的颜色改图1，所有文字都加粗',
    '图1改头发，图2改衣服颜色','图1不动，图2参考图1的风格','不要把图1的文字去掉，参考图2',
    '参考这两张图片，创作一张高级感海报','图1和图2融合为一张海报','图2的风格改图1',
    '把图1的人物放到图2的场景里','用图1人物和图2的背景，保留图1的衣服','用图1制作封面，标题「图3」',
    '生成两张国风人像，第一张正脸近景，第二张背影全身']){
    assert.equal(ambiguousSocialSources(text,2),false,text);
  }
  assert.equal(ambiguousSocialSources('参考这两张图做一张海报，加一句广告语',2),false);
  assert.equal(ambiguousSocialSources('不要把图1的文字去掉',1),false);
});
