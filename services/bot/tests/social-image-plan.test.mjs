import assert from 'node:assert/strict';
import test from 'node:test';
import {planSocialImage,socialImagePrompts,socialDirectionCount} from '../projects/social-image-plan.mjs';

const portrait={text:'画一组国风人像。长发女子身穿月白色衣衫，侧身低头，窗外的阳光洒进书房，安静自然。',
  scene:0,camera:1,tone:3,style:10,frame:'3:4',refCount:0,count:2,direction:socialDirectionCount-1};
const clean={intent:'create',textMode:'none',visual:'月白色衣衫的长发女子侧身低头，柔和窗光勾勒安静的古典书房。'};
const remove={intent:'edit',textMode:'remove',visual:'移除画面中覆盖的文字，恢复衣料纹理和背景明暗。'};
const legacy=/创作用途为|成品比例为|安全区|重要细节放在|逐字保留指定文案|用户要求的画面文字|3:4|指令|提示词/;
function fake(reply){
  const calls=[],model={id:'chatgpt',model:'test-social'};
  return {calls,models:{activeRef:()=>model,resolveRef:ref=>{assert.equal(ref,model);return model;}},
    clientFactory:async options=>({async streamResponse(request){
      calls.push({options,request});
      const text=typeof reply==='function'?await reply(request):reply;
      request.onDelta(text);
      return {text};
    }})};
}

test('one isolated model request rewrites a portrait for both candidates without leaking host state',async()=>{
  const mock=fake('```json\n'+JSON.stringify(clean)+'\n```');
  const history=[{group:1,prompt:'海报标题「夏日」',indices:[1],selected:1,id:'private',path:'/private/path'}];
  const plan=await planSocialImage({...portrait,...mock,hint:'create',history});
  assert.deepEqual(plan,clean);
  assert.equal(mock.calls.length,1);
  const [{options,request}]=mock.calls;
  assert.deepEqual(options,{capabilities:'text'});
  assert.equal(request.model,'test-social');
  assert.equal(request.tools,undefined);
  assert.equal(request.input.length,1);
  const brief=JSON.parse(request.input[0].content);
  assert.equal(brief.text,portrait.text);
  assert.deepEqual(brief.history,[]);
  assert.deepEqual(brief.looks,['人像特写','柔和','新中式']);
  const {intent,textMode,prompts}=socialImagePrompts({...portrait,plan});
  assert.equal(intent,'create');
  assert.equal(textMode,'none');
  assert.notEqual(prompts[0],prompts[1]);
  for(const p of prompts){
    assert.ok(p.includes(clean.visual));
    assert.match(p,/无文字/);
    assert.doesNotMatch(p,legacy);
  }
});

test('continuation can be recognized before attaching an image and only receives bounded brief history',async()=>{
  const mock=fake(JSON.stringify(remove));
  const history=Array.from({length:9},(_,i)=>({group:i+1,indices:[1,2],selected:2,prompt:'人'.repeat(800),file:{id:'private'}}));
  const plan=await planSocialImage({...portrait,text:'将上面文字去掉',history,...mock});
  assert.equal(plan.intent,'edit');
  const {request}=mock.calls[0];
  assert.doesNotMatch(request.input[0].content,/private/);
  const rows=JSON.parse(request.input[0].content).history;
  assert.equal(rows.length,6);
  assert.equal(rows[0].group,4);
  assert.equal(rows[0].prompt.length,360);
  assert.equal(socialImagePrompts({...portrait,plan}).intent,'create');
});

test('direct and referenced text removal stay on the original image without a new composition or conflicting copy',()=>{
  for(const text of ['帮我将图片里的文字删掉','将上面文字去掉','去字','不要任何文字','删掉上面的字幕','remove the text']){
    for(const plan of [null,clean,remove,{...remove,visual:'保留画面文字，添加新标题'}]){
      const {intent,textMode,prompts}=socialImagePrompts({...portrait,text,refCount:1,plan});
      assert.equal(intent,'edit',text);
      assert.equal(textMode,'remove',text);
      assert.equal(prompts[0],prompts[1]);
      assert.match(prompts[0],/原图.*自然补全.*其余区域保持原样/);
      assert.doesNotMatch(prompts[0],legacy);
      assert.doesNotMatch(prompts[0],/新中式|人像特写|突出主体|已有字样不变|画面文字，添加|指定文案/);
      if(plan===remove)assert.ok(prompts[0].includes(remove.visual));
    }
  }
});

test('explicit scope and negation override an overbroad model result',()=>{
  for(const text of ['只删副标题，保留主标题','保留标题，去除其他正文','删除右下角的小字']){
    const result=socialImagePrompts({text,refCount:1,plan:remove});
    assert.equal(result.textMode,'remove');
    assert.ok(result.prompts[0].includes(text));
    assert.ok(!result.prompts[0].includes(remove.visual));
  }
  for(const text of ['不要删除文字','不要新增文字，只修改发型','不改变文字','原来的字不要改','不动原来的文字','do not remove text']){
    const result=socialImagePrompts({text,refCount:1,plan:remove});
    assert.equal(result.textMode,'preserve',text);
    assert.match(result.prompts[0],/已有字样不变/);
    assert.doesNotMatch(result.prompts[0],/自然补全/);
  }
});

test('quoted title is literal even when it names an editing operation, made-up copy is discarded',()=>{
  for(const title of ['秋日来信','去掉文字','你好 OpenNova 2.0！']){
    const text='旅行海报，标题写「'+title+'」';
    const plan={intent:'create',textMode:'add',visual:'风景海报印上标题「无关内容」'};
    const result=socialImagePrompts({text,refCount:0,plan});
    assert.equal(result.textMode,'add');
    assert.ok(result.prompts[0].includes(title));
    assert.doesNotMatch(result.prompts[0],/无关内容|无文字/);
  }
  const poster=socialImagePrompts({text:'画一张气泡水海报，不要加文字',refCount:0,plan:clean});
  assert.equal(poster.textMode,'none');
});

test('combine references in user order, keep edits focused and never invent source ids',()=>{
  const text='用 图1 的人物和 图2 的背景，保留 图1';
  const plan={intent:'reference',textMode:'none',visual:'图1的风景'};
  const result=socialImagePrompts({text,refCount:2,plan});
  assert.equal(result.intent,'reference');
  assert.ok(result.prompts[0].includes(text));
  const hair=socialImagePrompts({text:'把发型改成高马尾',refCount:1,plan:remove});
  assert.equal(hair.intent,'edit');
  assert.equal(hair.textMode,'preserve');
  assert.match(hair.prompts[0],/高马尾.*其余区域保持原样/);
  assert.doesNotMatch(hair.prompts[0],/移除画面/);
});

test('malformed, unsafe and failed completions fall back without retrying the text model',async()=>{
  assert.equal(await planSocialImage(portrait),null);
  for(const bad of ['not JSON','[]','{}',JSON.stringify({...clean,intent:'tool'}),JSON.stringify({...clean,visual:'file:///private/source'}),
    JSON.stringify({...clean,visual:'创作用途为国风人像写真。'}),JSON.stringify({...clean,visual:'a'.repeat(2401)}),
    JSON.stringify({...clean,id:'other-project'}),()=>{throw Error('offline');}]){
    const mock=fake(bad);
    assert.equal(await planSocialImage({...portrait,...mock}),null);
    assert.equal(mock.calls.length,1);
  }
  assert.ok(socialImagePrompts(portrait).prompts[0].includes(portrait.text));
});

test('cancelling a model call cannot silently start generation with a fallback',async()=>{
  const controller=new AbortController();
  const mock=fake(()=>{controller.abort();return JSON.stringify(clean);});
  await assert.rejects(planSocialImage({...portrait,...mock,signal:controller.signal}),{name:'AbortError'});
  await assert.rejects(planSocialImage({...portrait,...mock,signal:controller.signal}),{name:'AbortError'});
  assert.equal(mock.calls.length,1);
});

test('remove and replace repairs the old text and permits only the requested new copy',()=>{
  for(const text of ['删掉原有文字，换成「江南」','去掉字幕，添加标题「春日」','删掉旧标题，再改为“秋日来信”']){
    for(const plan of [null,remove,{intent:'edit',textMode:'add',visual:'整幅重画，写「另一行字」'}]){
      const {intent,textMode,prompts}=socialImagePrompts({text,refCount:1,plan});
      assert.equal(intent,'edit');
      assert.equal(textMode,'add');
      assert.ok(prompts[0].includes(text));
      assert.match(prompts[0],/自然补全.*写入新文案/);
      assert.doesNotMatch(prompts[0],/不添加新字样|无文字|已有字样不变|另一行字/);
    }
  }
});

test('only remove requested copy and keep a quoted old title distinct from a new caption',()=>{
  for(const text of ['保留标题但不要其他文字','删除标题「雨天」','去掉文字，不要添加任何字幕','删掉上边的字幕，背景换成「海边」']){
    const result=socialImagePrompts({text,refCount:1,plan:remove});
    assert.equal(result.textMode,'remove',text);
    assert.ok(result.prompts[0].includes(text));
    assert.doesNotMatch(result.prompts[0],/写入新文案|只写指定的文案/);
  }
});

test('photo details, digital imagery, quoted styles and ordinary posters do not authorize typography',()=>{
  const invented={intent:'create',textMode:'add',visual:'添加广告标语'};
  for(const text of ['国风人像，保留自然的皮肤纹理','不要增加文字','普通海报，清爽明亮','加上数字科技感','产品海报，搭配少数几只数字手表',
    '海报，加上「水墨」风格的山峰，纯图','画一张「春日」风格的海报','不要新增文字，换成「海边」']){
    const result=socialImagePrompts({text,refCount:0,plan:invented});
    assert.equal(result.intent,'create');
    assert.equal(result.textMode,'none',text);
    assert.doesNotMatch(result.prompts[0],/添加广告标语/);
  }
  const existing=socialImagePrompts({text:'不要增加文字',refCount:1,plan:remove});
  assert.equal(existing.textMode,'preserve');
});

test('unquoted lettering is preserved and a clean multi-reference composition is not a local deletion',()=>{
  const poster=socialImagePrompts({text:'做一张海报，顶部写上 OpenNova',refCount:0});
  assert.equal(poster.textMode,'add');
  assert.match(poster.prompts[0],/OpenNova/);
  assert.doesNotMatch(poster.prompts[0],/无文字/);
  const mixed=socialImagePrompts({text:'用图1的人物和图2的场景，生成一张无文字海报',refCount:2});
  assert.equal(mixed.intent,'reference');
  assert.equal(mixed.textMode,'none');
  assert.doesNotMatch(mixed.prompts[0],/以图1为原图|只修改指定内容/);
});
