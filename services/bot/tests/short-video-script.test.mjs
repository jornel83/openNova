import test from 'node:test';
import assert from 'node:assert/strict';
import {scriptFields,productionPrompt,hasOverlayRequest} from '../projects/short-video-script.mjs';
import {clearClip,createBoard,editProposal,frameSpec,imagePrompt,reviseBoard,shotSpec} from '../projects/short-video-model.mjs';
import {pickupSpec,timelineShot} from '../projects/short-video-assembly.mjs';

const brief={quality:720,files:[]};
function project(shots){
  const board=createBoard({roles:[{name:'阿简',description:'白衣，显示标题“人物介绍”'}],
    scene:{description:'厨房，保留招牌上的“陈记”文字。屏幕上叠加“厨房”'},shots},brief);
  board.looks.role0.image='cook';
  board.looks.scene.image='kitchen';
  return {board,brief};
}
const shot={title:'勾芡',prompt:'阿简搅拌，勺子轻放在桌上。',seconds:3,dialogue:'先少量加入。'};
const threeModels=['h3','happywan','seedance'];
const clean=prompt=>{
  assert.equal(hasOverlayRequest(prompt),false,prompt);
  assert.equal(prompt.match(/不叠加字幕/gu)?.length,1,prompt);
};

test('26.1227.94 legacy board: extract disabled cues from eight of twelve shots without changing a saved script',()=>{
  const seconds=[3,2,3,3,3,2,3,3,2,2,2,2];
  const parts=['上方出现标题「麻婆豆腐」','不叠加字幕，保留店铺招牌',
    '食材标签依次出现在画面上：豆瓣酱、豆豉、辣椒粉','教学字幕“调料入锅”','在画面底部弹出“勾芡一次”',
    '标注「花椒粉」','下方字幕：少量补入第二份','2.0–2.67 秒，教学字幕“少量补入第三份”',
    '无字幕，不加文字','锅中翻炒，保留调料瓶上原有文字“豆豉”','字幕：无','片尾大字“上桌啦”'];
  const w=project(parts.map((part,i)=>({...shot,seconds:seconds[i],prompt:'阿简拿起锅铲。'+part})));
  const original=structuredClone(w);
  const conflicts=[],windows=[];
  let start=0;
  for(const [index,s] of w.board.shots.entries()){
    const fields=scriptFields(s);
    if(hasOverlayRequest(s.prompt))conflicts.push(index+1);
    windows.push([start,start+=s.seconds]);
    for(const row of fields.overlays){
      assert.equal(row.enabled,false);
      assert.equal(row.start,index===7?2:0);
      assert.equal(row.end,index===7?2.67:s.seconds);
    }
    for(const prompt of [frameSpec(w,index).prompt,shotSpec(w,index).prompt]){
      clean(prompt);
      assert.match(prompt,/阿简拿起锅铲/);
      for(const row of fields.overlays)assert.equal(prompt.includes(row.text),false,prompt);
    }
  }
  assert.deepEqual(conflicts,[1,3,4,5,6,7,8,12]);
  assert.equal(start,30);
  assert.deepEqual([windows[3],windows[7],windows[8]],[[8,11],[19,22],[22,24]]);
  const overlays=w.board.shots.map(s=>scriptFields(s).overlays);
  assert.equal(overlays.flat().length,8);
  assert.deepEqual(overlays[3][0],{kind:'teaching',text:'调料入锅',start:0,end:3,position:'middle',enabled:false});
  assert.deepEqual(overlays[7][0],{kind:'teaching',text:'少量补入第三份',start:2,end:2.67,position:'middle',enabled:false});
  assert.equal(overlays[0][0].kind,'title');
  assert.equal(overlays[6][0].position,'bottom');
  assert.deepEqual(w,original);
});

test('camera, sound, lines and independent voice remain in video only, with no graphic instructions in any rendering path',()=>{
  const w=project([{...shot,prompt:'原稿。字幕“原稿加字”\n本镜头修改要求：撒花椒粉，显示标题“出锅”',
    visual:'锅中豆腐和瓶身文字“豆豉”，下方出现字幕“画面加字”',camera:'推近，标注“运镜加字”',
    sound:'油炸声，字幕“音效加字”',narration:'芡汁要薄。',actions:['举起勺子','手写字卡“动作加字”'],
    lines:[{speaker:'阿简',text:shot.dialogue,offscreen:true}],
    overlays:[{kind:'title',text:'后期标题',start:0,end:2}]}]);
  const s=w.board.shots[0];
  const bad=/人物介绍|原稿加字|画面加字|动作加字|运镜加字|音效加字|出锅|后期标题|补拍加字|首帧加字|外框加字/;
  for(const method of threeModels){
    s.method=method;
    const video=shotSpec(w,0).prompt;
    const frame=frameSpec(w,0,'降低饱和度，教学字幕“首帧加字”').prompt;
    for(const prompt of [video,frame]){
      clean(prompt);
      assert.match(prompt,/瓶身文字“豆豉”/);
      assert.match(prompt,/陈记/);
      assert.match(prompt,/撒花椒粉/);
      assert.doesNotMatch(prompt,bad);
    }
    assert.match(frame,/降低饱和度/);
    assert.doesNotMatch(frame,/油炸声|先少量加入|芡汁要薄/);
    for(const part of ['油炸声','运镜：推近','举起勺子','阿简（画外音）','先少量加入。','旁白原文：芡汁要薄。'])
      assert.ok(video.includes(part),video);
    if(method==='seedance')assert.doesNotMatch(video,/<d>/);
    else assert.match(video,/<d>/);
    assert.equal(productionPrompt(video),video);
  }
  const ref=imagePrompt(w,'scene','换成木质灶台，屏幕浮现“外框加字”');
  const pickup=pickupSpec({duration:1.25,anchor:'clean',request:'抬起锅铲，屏幕字幕“补拍加字”'}).prompt;
  for(const prompt of [ref,pickup]){
    clean(prompt);
    assert.doesNotMatch(prompt,bad);
  }
  assert.match(ref,/木质灶台/);
  assert.match(pickup,/抬起锅铲/);
  assert.match(pickup,/无对白/);
});

test('legacy projection preserves authored speech and prop text, including when the caption precedes its label',()=>{
  for(const layer of ['“少量补入第三份”字样','画面浮现“少量补入第三份”字幕','“少量补入第三份”在屏幕中央浮现',
    '底部教学字幕：少量补入第三份','add text "少量补入第三份"','overlay text “少量补入第三份”']){
    const prompt='画面：保留包装原有文字“豆瓣酱”。运镜：缓慢推进。声音：滋滋声。旁白：轻轻推开。台词：慢点，别烫着。'+layer;
    const w=project([{...shot,prompt,dialogue:''}]);
    const fields=scriptFields(w.board.shots[0]);
    assert.equal(fields.camera,'缓慢推进');
    assert.equal(fields.sound,'滋滋声');
    assert.equal(fields.narration,'轻轻推开');
    assert.equal(fields.overlays[0].text,'少量补入第三份',layer);
    const video=shotSpec(w,0).prompt;
    clean(video);
    assert.match(video,/慢点，别烫着/);
    assert.match(video,/旁白原文：轻轻推开/);
    assert.match(video,/豆瓣酱/);
    assert.doesNotMatch(video,/少量补入第三份/);
    assert.doesNotMatch(productionPrompt(video,'image'),/别烫着|轻轻推开|滋滋声/);
  }
  assert.doesNotMatch(productionPrompt('对白原文：你好，教学字幕“合成时再加”'),/合成时再加/);
  const w=project([{...shot,narration:'先少量加入。'}]);
  assert.equal(shotSpec(w,0).prompt.match(/先少量加入。/g).length,1);
});

test('legacy polling keeps its frozen payload while fresh work always removes old burn instructions',()=>{
  const w=project([{...shot,prompt:'起锅，教学字幕“分三次”'}]);
  const item={anchor:'image',duration:1,request:'勺子入镜，字幕“补拍说明”'};
  w.job={receipt:{version:1}};
  assert.match(frameSpec(w,0).prompt,/教学字幕“分三次”/);
  assert.match(shotSpec(w,0).prompt,/教学字幕“分三次”/);
  assert.match(imagePrompt(w,'role0'),/人物介绍/);
  assert.match(pickupSpec(item,true).prompt,/补拍说明/);
  for(const job of [{},{...w.job,cleanPrompts:true}]){
    w.job=job;
    for(const prompt of [frameSpec(w,0).prompt,shotSpec(w,0).prompt,imagePrompt(w,'role0'),pickupSpec(item).prompt]){
      clean(prompt);
      assert.doesNotMatch(prompt,/分三次|补拍说明|人物介绍/);
    }
  }
});

test('changing only timed overlays keeps footage, frame, audit and repair metadata; retiming clears stale regions',()=>{
  const w=project([{...shot,visual:'白瓷小碗',camera:'固定机位',narration:'最后一步',sound:'锅铲声'}]);
  Object.assign(w.board.shots[0],{media:'clip',raw:'master',keyframe:{image:'frame'},audit:{sourceDuration:5},
    textRepair:{media:'clip',regions:[{x:.2,y:.3,w:.4,h:.2,start:1.2,end:2.5}]}});
  const old=structuredClone(w.board.shots[0]),before=shotSpec(w,0);
  const overlays=[{kind:'teaching',text:'分次加入',start:.1,end:2,enabled:true,position:'middle'}];
  reviseBoard(w,[{...old,overlays}]);
  assert.deepEqual(w.board.shots[0],{...old,overlays});
  assert.deepEqual(shotSpec(w,0),before);
  assert.throws(()=>reviseBoard(w,[{...old,overlays:[{...overlays[0],end:4}]}]),/short_video_invalid/);
  const timingPlan={ranges:[{start:.3,end:3.3,seconds:3}]};
  const edit=editProposal(w,{shots:[{...old,timingPlan}]},'调整入点');
  assert.equal(edit.shots[0].textRepair,undefined);
  assert.deepEqual(edit.changed,[]);
  reviseBoard(w,[{...old,offset:1}]);
  assert.equal(w.board.shots[0].media,'clip');
  assert.equal(w.board.shots[0].textRepair,undefined);
  for(const key of ['visual','camera','narration','sound']){
    w.board.shots=[structuredClone(old)];
    reviseBoard(w,[{...old,[key]:'更新内容'}]);
    assert.equal(w.board.shots[0].media,undefined);
    assert.equal(w.board.shots[0].textRepair,undefined);
  }
});

test('only repairs for the bound source and time window reach the timeline, including legacy local methods',()=>{
  const lib={get:path=>({path})};
  const region={x:.1,y:.6,w:.8,h:.1,start:2,end:2.67};
  for(const method of [...threeModels,'still','motion','source']){
    const s={...shot,method,media:'clip',fixText:true,audit:{burnIn:true,repairs:[region]},
      textRepair:{media:'clip',regions:[{...region},region]}};
    assert.deepEqual(timelineShot(s,lib,24).repairs,[region]);
    delete s.fixText;
    s.media='different';
    assert.equal(timelineShot(s,lib,24).repairs,undefined);
    clearClip(s);
    assert.equal(s.textRepair,undefined);
  }
});

test('visible lettering on physical props is preserved and explicit exclusions do not become overlays',()=>{
  for(const prompt of ['屏幕中出现人物手里写着“世界和平”的纸条','镜头中出现店铺招牌上的“老陈记”',
    '调料瓶上的标注“花椒粉”保持不变','实景里原有的文字标注“老陈记”无需擦除','展示瓶身印有“第一份”的瓶子']){
    assert.equal(hasOverlayRequest(prompt),false,prompt);
    assert.ok(productionPrompt(prompt).startsWith(prompt));
  }
  for(const prompt of ['不加文字或字幕','不加字，不叠字','字幕禁用','禁止画面出现字幕','不允许加字幕','字幕：无','no captions']){
    assert.equal(hasOverlayRequest(prompt),false,prompt);
    assert.deepEqual(scriptFields({prompt,seconds:3}).overlays,[]);
  }
  for(const prompt of ['上屏提示：第一步','画面添加“第一步”','打上白字：第一步','右上角滚动出现：第一步',
    'title: 第一步','show the top left text: 第一步','show text “第一步” next to the bottle']){
    assert.equal(hasOverlayRequest(prompt),true,prompt);
    assert.doesNotMatch(productionPrompt(prompt),/第一步/);
  }
});

test('a user can clear legacy speech without changing the retained prompt or inviting a later fallback',()=>{
  const prompt='画面：切豆腐。台词：慢点，别烫着。';
  const w=project([{...shot,prompt,dialogue:''}]);
  assert.match(shotSpec(w,0).prompt,/慢点，别烫着/);
  reviseBoard(w,[{...w.board.shots[0],visual:'阿简切豆腐'}]);
  assert.match(shotSpec(w,0).prompt,/慢点，别烫着/);
  reviseBoard(w,[{...w.board.shots[0],dialogue:'',lines:[]}]);
  assert.equal(w.board.shots[0].prompt,prompt);
  assert.doesNotMatch(shotSpec(w,0).prompt,/慢点，别烫着/);
});

test('legacy bare display requests become disabled cues, never a positive instruction on any generation path',()=>{
  const text='少量补入第三份';
  const directions=['下方加一行字：','底部叠加提示：','下方显示：','右下角显示: ','底部加一行说明：',
    '画面下方叠加提示：','屏幕底部提示：','下方加一行白色小字：'];
  for(const direction of directions){
    const prompt='芡汁入锅，'+direction+text;
    const w=project([{...shot,prompt}]);
    const fields=scriptFields(w.board.shots[0]);
    assert.equal(fields.visual,'芡汁入锅',prompt);
    assert.deepEqual(fields.overlays,[{kind:'teaching',text,start:0,end:3,position:'bottom',enabled:false}],prompt);
    assert.equal(hasOverlayRequest(prompt),true);
    for(const method of threeModels){
      const s=w.board.shots[0];
      s.method=method;
      const outputs=[
        frameSpec(w,0).prompt,frameSpec(w,0,prompt).prompt,shotSpec(w,0).prompt,
        pickupSpec({duration:1,anchor:'clean',request:prompt}).prompt,imagePrompt(w,'scene',prompt)
      ];
      const redo=project([{...s,prompt:'原文\n本镜头修改要求：'+prompt,visual:'豆腐入锅'}]);
      redo.board.shots[0].method=method;
      outputs.push(shotSpec(redo,0).prompt,frameSpec(redo,0).prompt);
      for(const output of outputs){
        assert.match(output,/芡汁入锅/);
        assert.doesNotMatch(output,/少量补入第三份|一行字|叠加提示|下方显示|下角显示|一行说明|底部提示|白色小字/);
        clean(output);
      }
    }
    assert.equal(w.board.shots[0].prompt,prompt);
  }
});

test('extract the graphic copy only, even with a physical inscription in the same clause',()=>{
  for(const [a,b] of [['‘','’'],['“','”'],['「','」'],['"','"'],["'","'"]]){
    const prop='保留瓶身上的'+a+'豆豉'+b;
    const copy='少量补入第三份';
    for(const [prefix,request] of [
      [prop,'并叠加字幕'+a+copy+b],
      [prop,'同时在底部叠加提示：'+copy],
      [prop+'字样','并在下方显示：'+copy],
      ['保留瓶身原有文字'+a+'豆豉'+b,'并加一行字'+a+copy+b],
      [prop,'并叠加'+a+copy+b+'字样'],
      [prop,'且在下方显示：'+copy]
    ]){
      const reverse='叠加字幕'+a+copy+b+'并'+prefix;
      const reversed=scriptFields({...shot,prompt:reverse});
      assert.equal(reversed.visual,prefix,reverse);
      assert.deepEqual(reversed.overlays.map(row=>row.text),[copy]);
      const prompt=prefix+request;
      const fields=scriptFields({...shot,prompt});
      assert.equal(fields.visual,prefix,prompt);
      assert.deepEqual(fields.overlays.map(o=>[o.text,o.kind,o.enabled]),[[copy,'teaching',false]],prompt);
      const w=project([{...shot,prompt}]);
      for(const method of threeModels){
        w.board.shots[0].method=method;
        for(const output of [shotSpec(w,0).prompt,frameSpec(w,0).prompt,imagePrompt(w,'role0',prompt),
          pickupSpec({duration:1,anchor:'still',request:prompt}).prompt]){
          assert.ok(output.includes(prefix),output);
          assert.doesNotMatch(output,/少量补入第三份|叠加提示|下方显示|加一行字/);
          clean(output);
        }
      }
    }
  }
});

test('only the caption instruction sets kind and placement, keeping real signage, speech and exclusions distinct',()=>{
  const prop='保留包装上方的标题“豆豉”';
  const fields=scriptFields({...shot,prompt:prop+'并在底部叠加提示：少量补入第三份'});
  assert.equal(fields.visual,prop);
  assert.deepEqual(fields.overlays,[{kind:'teaching',text:'少量补入第三份',position:'bottom',enabled:false,start:0,end:3}]);
  for(const prompt of ['底部不要叠加提示：重复操作','下方不显示：重复操作','下方不要加一行字：重复操作']){
    assert.deepEqual(scriptFields({...shot,prompt}).overlays,[]);
    assert.doesNotMatch(productionPrompt(prompt),/重复操作/);
  }
  const spoken='旁白：少量补入第三份，底部叠加提示：少量补入第三份';
  assert.equal(productionPrompt(spoken).match(/少量补入第三份/g)?.length,1);
  assert.match(productionPrompt(spoken),/旁白原文：少量补入第三份/);
  assert.doesNotMatch(productionPrompt(spoken,'image'),/少量补入第三份/);
});
