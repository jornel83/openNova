import assert from 'node:assert/strict';
import test from 'node:test';
import {removalSource} from '../projects/social-image-removal.mjs';
import {planSocialImage,socialImagePrompts,socialDirectionCount} from '../projects/social-image-plan.mjs';

const portrait={text:'画一组国风人像。长发女子身穿月白色衣衫，侧身低头，窗外的阳光洒进书房，安静自然。',
  scene:0,camera:1,tone:3,style:10,frame:'3:4',refCount:0,count:2,direction:socialDirectionCount-1};
const clean={intent:'create',textMode:'none',visual:'月白色衣衫的长发女子侧身低头，柔和窗光勾勒安静的古典书房。'};
const remove={intent:'edit',textMode:'remove',visual:'移除画面中覆盖的文字，恢复衣料纹理和背景明暗。'};
const eraseAll='擦除所有叠加文字的笔画、描边和残影。只在文字遮挡处延续周围的色彩、光影与纹理，重建干净背景。其余画面与构图保持不变。';
const oldRepair=/自然补全|不添加新字样|写入新文案|只修改指定内容|保留其余内容/;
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
  for(const text of ['帮我将上面图1里的文字删掉','帮我将图片里的文字删掉','将上面文字去掉','去字','不要任何文字','remove the text']){
    for(const plan of [null,clean,remove,{...remove,visual:'保留画面文字，添加新标题'}]){
      const {intent,textMode,prompts}=socialImagePrompts({...portrait,text,refCount:1,plan});
      assert.equal(intent,'edit',text);
      assert.equal(textMode,'remove',text);
      assert.equal(prompts[0],prompts[1]);
      assert.equal(prompts[0],eraseAll,text);
      assert.doesNotMatch(prompts[0],oldRepair);
      assert.doesNotMatch(prompts[0],legacy);
      assert.doesNotMatch(prompts[0],/新中式|人像特写|突出主体|已有字样不变|画面文字，添加|指定文案/);
      assert.ok(!prompts[0].includes(remove.visual));
    }
  }
});

test('explicit scope and negation override an overbroad model result',()=>{
  for(const text of ['只删副标题，保留主标题','保留标题，去除其他正文','删除右下角的小字','删掉上面的字幕','去掉文字，背景换成蓝天']){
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
  for(const prompt of socialImagePrompts(portrait).prompts){
    assert.match(prompt,/国风人像。长发女子身穿月白色衣衫，侧身低头，窗外的阳光洒进书房，安静自然。/);
    assert.match(prompt,/单幅完整画面/);
    assert.doesNotMatch(prompt,/画一组|多视角|交替呈现/);
  }
});

test('cancelling a model call cannot silently start generation with a fallback',async()=>{
  const controller=new AbortController();
  const mock=fake(()=>{controller.abort();return JSON.stringify(clean);});
  await assert.rejects(planSocialImage({...portrait,...mock,signal:controller.signal}),{name:'AbortError'});
  await assert.rejects(planSocialImage({...portrait,...mock,signal:controller.signal}),{name:'AbortError'});
  assert.equal(mock.calls.length,1);
});

test('remove and replace repairs the old text and permits only the requested new copy',()=>{
  for(const text of ['删掉原有文字，换成「江南」','去掉字幕，添加标题「春日」','删掉旧标题，再改为“秋日来信”','去掉文字再写上「夏天」']){
    for(const plan of [null,remove,{intent:'edit',textMode:'add',visual:'整幅重画，写「另一行字」'}]){
      const {intent,textMode,prompts}=socialImagePrompts({text,refCount:1,plan});
      assert.equal(intent,'edit');
      assert.equal(textMode,'add');
      assert.ok(prompts[0].includes(text));
      assert.match(prompts[0],/其余区域保持原样/);
      assert.doesNotMatch(prompts[0],oldRepair);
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

test('negating new lettering preserves an existing picture, negating visibility erases text, and both create a clean new picture',async()=>{
  const offline=await planSocialImage({...portrait,...fake(()=>{throw Error('offline');})});
  assert.equal(offline,null);
  const noWrite=['国风人像，不要在图上添加文字','生成一张海报，不要在图片里写字','请勿在右下角增加任何小字',
    '别在画面上加文字','不要再加文字','不要再写上「夏天」','不要再给这张照片加上字幕','不要在图中删除现有文字','请不要把原来的字去掉'];
  const noDisplay=['不要显示任何文字','请勿显示标题','不要在画面里出现文字','文字都不要显示','不显示任何手写文字','不要出现任何字幕','不希望画面中显示文字','请勿展示任何动画字幕','不要显示任何文字也不要新加文字'];
  for(const text of [...noWrite,...noDisplay])for(const refCount of [0,1]){
    const intent=refCount?'edit':'create',textMode=!refCount?'none':noWrite.includes(text)?'preserve':'remove';
    for(const plan of [offline,{intent,textMode:'add',visual:'增加一个大标题'},{intent,textMode,visual:'写上错误文案'},
      {intent,textMode,visual:'显示广告文字'}]){
      const result=socialImagePrompts({text,refCount,plan});
      assert.equal(result.intent,intent,text);
      assert.equal(result.textMode,textMode,text);
      const [prompt]=result.prompts;
      assert.doesNotMatch(prompt,/按要求写入新文案|仅显示指定文案|只写指定的文案|广告文字|错误文案|增加一个大标题/);
      if(!refCount)assert.match(prompt,/无文字/);
      else if(textMode==='preserve'){
        assert.match(prompt,/已有字样不变/);
        assert.doesNotMatch(prompt,/自然补全/);
      }else{
        assert.ok(prompt===eraseAll||prompt.includes(text)&&prompt.includes('其余区域保持原样'),text);
        assert.doesNotMatch(prompt,oldRepair);
        assert.doesNotMatch(prompt,/已有字样不变/);
      }
    }
  }
});

test('mixed clauses honor real additions and replacements without turning a prohibition into permission',()=>{
  for(const plan of [null,{intent:'edit',textMode:'add',visual:'随意加字'},{intent:'edit',textMode:'remove',visual:'删除所有文字'}]){
    for(const text of ['删掉标题，不要在图片里加上其他文字','删掉标题不要在图片里加上其他文字','不要在右侧添加文字，但去掉原来的字幕','不要删掉标题，同时不要显示其他文字']){
      const result=socialImagePrompts({text,refCount:1,plan});
      assert.equal(result.textMode,'remove');
      assert.ok(result.prompts[0].includes(text));
      assert.doesNotMatch(result.prompts[0],/写入新文案|只写指定的文案|随意加字|删除所有文字/);
    }
    for(const text of ['画一张海报，把标题加上「春日」','不要添加水印，但在上方加标题「春日」','海报顶部写上 春日','请在图片上特别添加标题「春日」']){
      const poster=socialImagePrompts({text,refCount:0,plan});
      assert.equal(poster.intent,'create');
      assert.equal(poster.textMode,'add');
      assert.match(poster.prompts[0],/春日/);
      assert.doesNotMatch(poster.prompts[0],/无文字|不添加新字样/);
    }
    const updated=socialImagePrompts({text:'删除旧标题，然后换成「春日」，不要在下方添加文字',refCount:1,plan});
    assert.equal(updated.textMode,'add');
    assert.match(updated.prompts[0],/删除旧标题，然后换成「春日」，不要在下方添加文字.*其余区域保持原样/);
    assert.doesNotMatch(updated.prompts[0],oldRepair);
  }
});

test('single-image shorthand uses the bound input, while multi-reference instructions keep transport indices and history is immutable',()=>{
  for(const text of ['第2张去文字','第一组的第二张去文字','请将图2去字']){
    for(const plan of [null,{intent:'edit',textMode:'add',visual:'在原图加字'}]){
      const request=Object.freeze({text,refCount:1,plan});
      const result=socialImagePrompts(request);
      assert.equal(result.intent,'edit');
      assert.equal(result.textMode,'remove');
      assert.equal(request.text,text);
      assert.equal(result.prompts[0],eraseAll,text);
      assert.doesNotMatch(result.prompts[0],/第2张|第二张|图2|加字|写入新文案/);
    }
  }
  const mixed=socialImagePrompts({text:'图1去文字，图2作为背景',refCount:2,hint:'edit'});
  assert.match(mixed.prompts[0],/图1去文字，图2作为背景/);
});

test('a bound image has one instruction across argument order, planner failure and group coordinates',()=>{
  const stale={...remove,visual:'以图1为原图，只修改指定内容。自然补全被遮挡的纹理和光影，不添加新字样。'};
  for(const plan of [stale,null,{intent:'edit',textMode:'add',visual:'写上「自然补全」'}]){
    for(const text of ['请删除图1里的所有文字','删除这张图里面的字','将图片上面的文字删掉','帮我将上一组的图1中的文字删掉',
      '去掉第二张图片上的文字','图1去除文字，其他保持不变','把这张图中的文字去掉',
      '将上面图1里的文字删掉','请把第2组的第2张上的文字删掉','帮我把这张图片上的字全部去掉','把原图上的所有文字都删掉']){
      const result=socialImagePrompts({...portrait,plan,text,refCount:1});
      assert.equal(result.textMode,'remove',text);
      assert.deepEqual(result.prompts,[eraseAll,eraseAll],text);
    }
    for(const text of ['帮我将上面图1里的右下角文字删掉','请将图片里的右下角文字删掉']){
      const result=socialImagePrompts({...portrait,plan,text,refCount:1});
      assert.equal(result.prompts[0],'右下角文字删掉。按周围纹理和光影修复指定文字覆盖处，其余区域保持原样。');
    }
    for(const text of ['删除上方的文字','去掉图案上的文字','删掉标题，保留其他文字','删除中间的文字','保留字幕，去除水印']){
      const {prompts}=socialImagePrompts({...portrait,plan,text,refCount:1});
      assert.ok(prompts[0].includes(text),text);
      assert.doesNotMatch(prompts[0],/去除叠加文字|自然补全|不添加新字样/);
    }
  }
});

test('a physical label, explicit lettering and a scoped deletion each survive a wrong or missing visual plan',()=>{
  for(const plan of [null,clean,remove,{intent:'edit',textMode:'add',visual:'加标题「自然补全」'}]){
    for(const text of ['国风人像，保留瓶身上的“豆豉”','国风人像，保留门口招牌「春日」','保留包装上的文字','商铺门面，保留招牌上的字']){
      const result=socialImagePrompts({text,refCount:0,plan});
      assert.ok(result.prompts[0].includes(text));
      assert.doesNotMatch(result.prompts[0],/无文字|去除叠加文字|自然补全/);
    }
    for(const text of ['右上角题字 春日','国风人像，标题写着‘删掉文字’','国风海报，标题「不添加新字样」']){
      const result=socialImagePrompts({text,refCount:0,plan});
      assert.equal(result.textMode,'add',text);
      assert.ok(result.prompts[0].includes(text));
      assert.doesNotMatch(result.prompts[0],/无文字|去除叠加文字/);
    }
    for(const text of ['保留瓶身上写着‘豆豉’的标签，去掉字幕','去掉字幕，保留瓶身上写着“豆豉”的标签',
      '删除下方的标题，保留招牌上的「春日」','去字，保留瓶子上写着“豆豉”的包装','去掉叠加文字，保留瓶身上的文字']){
      const result=socialImagePrompts({text,refCount:1,plan});
      assert.equal(result.textMode,'remove',text);
      assert.ok(result.prompts[0].includes(text));
      assert.doesNotMatch(result.prompts[0],oldRepair);
    }
  }
});

test('preserving lettering on an unnamed type of object limits the ban to additional overlays',()=>{
  for(const plan of [null,clean,{intent:'create',textMode:'add',visual:'写上广告语'}]){
    for(const text of ['国风海报，保留产品上的文字','保留杯身上的文字','陶壶上的字保持原样',
      '保留铜铃上刻着的「平安」','保留古董商店橱窗里面青铜色珐琅彩杯子上的文字',
      '国风人像，保留折扇上的文字，不要添加额外文字']){
      const result=socialImagePrompts({text,refCount:0,count:2,plan});
      assert.equal(result.intent,'create');
      assert.notEqual(result.textMode,'add');
      for(const prompt of result.prompts){
        assert.ok(prompt.includes(text),text);
        assert.match(prompt,/无额外叠字/);
        assert.doesNotMatch(prompt,/无文字|广告语/);
      }
    }
    for(const text of ['不要保留杯身上的文字','不要保留铜铃上刻着的「平安」','不要保留瓶身上的文字','不要给杯身加文字','国风海报，保留杯身上的纹理']){
      const result=socialImagePrompts({text,refCount:0,plan});
      assert.equal(result.textMode,'none');
      assert.match(result.prompts[0],/无文字/);
    }
    const title='保留产品上的文字，右上角题字「春日」';
    const poster=socialImagePrompts({text:title,refCount:0,plan});
    assert.equal(poster.textMode,'add');
    assert.ok(poster.prompts[0].includes(title));
    assert.doesNotMatch(poster.prompts[0],/无文字|无额外叠字/);
    const text='去掉上方文字，保留杯身上写着“春日”的标签';
    const edited=socialImagePrompts({text,refCount:1,plan});
    assert.equal(edited.textMode,'remove');
    assert.ok(edited.prompts[0].includes(text));
  }
});

test('a current region survives removal of the historical image number and overrides the old caption placement',()=>{
  for(const area of ['中部','中心','中间','中下方','上端','上部','上半部','右侧','右下角']){
    const result=socialImagePrompts({text:'去掉图1'+area+'的文字',refCount:1,plan:remove,
      source:{position:'上方天空',cover:true,landscape:true}});
    assert.equal(result.textMode,'remove');
    assert.ok(result.prompts[0].startsWith('去掉'+area+'的文字。'),result.prompts[0]);
    assert.match(result.prompts[0],/纹理.*其余区域保持原样/);
    assert.doesNotMatch(result.prompts[0],/图1|上方天空|所有叠加文字/);
  }
  for(const text of ['去掉图1中的文字','去掉图1上面的字','将图1中所有文字删掉','删掉图1上的文字']){
    assert.deepEqual(socialImagePrompts({text,refCount:1}).prompts,[eraseAll],text);
  }
});

const mockSource={id:'file-a',sha256:'synthetic'};
function fromCandidate(prompt,round={},file=mockSource){
  return removalSource([{intent:'create',scene:-1,prompt:'设计封面',...round,
    candidates:[{status:'ready',file:mockSource,prompt}]}],file);
}

test('only positive lettering placements can contribute a location and a repair surface',()=>{
  for(const [prompt,location] of [
    ['画面左侧以旧砖墙面为背景，竖向写着白色大标题「故乡」。','左侧墙面'],
    ['风景封面，画面右下角的海面上叠加标题「归帆」。','右下角海面'],
    ['手写标题「南方」置于画面正中央。','正中央'],
    ['封面顶部写上标题「旅行」。纯净画面，无文字、字幕或水印。','顶部']
  ]){
    const source=fromCandidate(prompt);
    assert.equal(source.position,location);
    const [p]=socialImagePrompts({text:'去掉图1的文字',refCount:1,source}).prompts;
    assert.ok(p.includes(location));
    assert.doesNotMatch(p,/故乡|旧砖|归帆|南方|旅行|无文字|竖向|五官/);
    if(prompt.includes('墙面'))assert.match(p,/重建连续的墙面背景/);
  }
  const top='天空上方写上标题「暮色」';
  assert.equal(fromCandidate(top,{prompt:'右下角添加标题「暮色」'}).position,undefined);
  assert.equal(fromCandidate(top,{intent:'edit',textMode:'preserve'}).position,undefined);
  assert.equal(fromCandidate(top,{intent:'edit',textMode:'remove'}).position,undefined);
  assert.equal(fromCandidate(top,{intent:'edit',textMode:'add'}).position,'天空上方');
  assert.equal(fromCandidate(top,{}, {...mockSource,id:'file-other'}),undefined);
  assert.equal(fromCandidate(top,{}, {...mockSource,sha256:'mismatch'}),undefined);
  for(const prompt of ['上方留白，标题写「天空」','画面上方以白云和天空为底。标题「早安」',
    '右上角不要放置标题','题字「在左下角写上标题」','天空明亮，人物在海边。','画面上方的路牌写着文字',
    '左下角写着标题，右上角叠加文字','保留右侧包装上的文字','右上角杯身写着文字','上方的文字已删掉',
    '在下方预留标题安全区','人物站在右上角，横向写着大标题「春色」','第一张右上角写标题，第二张左侧放标题']){
    const source=fromCandidate(prompt);
    assert.equal(source.position,undefined,prompt);
    const result=socialImagePrompts({text:'去掉图1的文字',refCount:1,source});
    assert.doesNotMatch(result.prompts[0],/左|右|上方|下方|天空|春色|重点清除|安全区/);
  }
});
