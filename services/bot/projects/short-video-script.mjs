/** Pure projection of the script. The authored prompt remains on the original shot. */
// Distinguish a caption request from lettering on a photographed prop.
// A quoted phrase by itself does not imply an overlay.
const layerWord=/对白字幕|台词字幕|旁白字幕|教学字幕|步骤字幕|说明字幕|字幕|标注|标题|题字|水印|角标|屏显|上屏提示|屏幕提示|(?:原料|调味料|配料|步骤|食材|教学)标签|屏幕文案|屏幕说明|步骤说明|教学说明|说明卡|调料说明|说明字|提示字|标签字|注释|图注|大字|花字|弹幕|文字卡|文字条|字卡|字样|浮字|小字|屏幕字|画面文字|文字说明|文字|文案|标语|出字|贴字|叠字|加字(?!幕)|打字|打出|写上|配字|台标|叠文|配文|文字提示|打上字|添加文本|文本框|文字框|题注|步骤条|标签条|(?:白色?|黑色?|黄色?|彩色|加粗|醒目|粗体|大号|小号)(?:字|中文)/u;
// Short directions in older scripts may omit the word "subtitle" altogether.
// Require a text unit or an onscreen position and a colon, so "显示锅中豆腐"
// remains a picture direction.
const textLine=/(?:[一二两三四五六七八九十1-9][行排](?:字|中文|英文|提示|说明)|(?:叠加|叠印|弹出|浮现|打上|附加)(?:步骤|教学|操作)?(?:提示|说明))/u;
const placement=/(?:画面|屏幕|左上角|右上角|左下角|右下角|上方|下方|上面|下面|上部|下部|顶部|底部|顶端|底栏|居中|中央|中间)/u;
const displayLabel=/(?:出现|提示|说明|显示|标出|叠加|叠印|弹出|浮现|打上|标明|注明)(?=\s*[：:])/u;
const englishLayer=/\b(?:(?:on[- ]screen )?(?:subtitles?|captions?)|on[- ]screen text|overlay text|title card|title(?=\s*[:：])|text overlay|(?:overlay|add|insert|display|show|write|burn[- ]in)(?: the| a)?(?: top| bottom| left| right| centered)* (?:titles?|labels?|text))\b/iu;
const screen=/屏幕|画面(?:里|添加)|(?:画面|镜头)(?:中|上|下|顶|底|左|右|旁|内|外)|(?:左|右)(?:上|下)角|上方|下方|(?:上面|下面)(?:提示|显示|说明|再加)|顶端|底部|居中|底栏|叠加|浮现|弹出|淡入|飘出|打上|闪现|呈现|显示|标出|投射|滚动|同步出现|出现|叠印|上屏|加上|配上|标明/iu;
const physical=/(?:实物|瓶身|瓶口|瓶盖|瓶上|袋上|包装|包装袋|标签|招牌|店牌|门牌|路牌|书页|书本|书名|报纸|名片|纸条|纸上|黑板|商标|铭牌|衣服上|墙上|碗上|罐身|调料罐|调味瓶|调料瓶|瓶子|围裙上|菜单|菜谱|锅身|玻璃罐|玻璃瓶|纸盒|书脊|信封|实景|磨砂玻璃|package|signboard|bottle)/iu;
const negative=/(?:不(?:要|得|可|能|应|许|允许|再|需|用|加|做|含|配|带|留|显示|出现|必|生成|使用|标注|设置|展示|添加|叠加|打出|$)|禁(?:止|用|$)|无需|去除|移除|清除|删掉|删除|没有|无(?!人|油|声|缝|对白|旁白)|别加|避免|去掉|\bdo not\b|\bno\b|without\b|avoid\b|remove\b|禁止添加)[^，,。；;\n]{0,14}$/iu;
const after=/^(?:不要|不能|禁用|禁止|不再|不应|移除|清除|删除|去掉|去除|不用|[：:]?\s*(?:无|空|没有|不加)$)/u;
const quote=/[「『“‘"'《]([^」』”’"'》\n]+)[」』”’"'》]/u;
const field=/^(?:【|\[)?(画面|动作|运镜|镜头运动|摄影机|音效|声音|环境音|环境声|旁白|画外音|台词|对白)(?:原文)?(?:】|\])?\s*[：:]\s*(.*)$/u;
const connector=/(?:同时|并且|并|然后|再|随后)?(?:在)?(?:画面|镜头|屏幕|左下角|右下角|左上角|右上角|顶部|底部|下方|上方|下面|上面|上部|下部|旁边|居中|角落|侧边|右侧|左侧|中央|中间|锅边|旁|上|下|内|中|同步|出现|显示|逐一|依次|浮现|添加|突出|打上|标出|叠加|闪现|弹出|淡入|滚动|展示|飘出|叠印|标明|标记|注明|白色|黑色|黄色|白底|黑边|醒目|中文|双语|小号|简短|教学|步骤|手写|大号|解释|短暂|持续|一行|两行|后期|有|用|加|配|出|头部|悬浮|片头|开场|片尾|\s){1,12}$/u;
const time=/(?<!\d)(\d{1,3}(?:\.\d{1,4})?)\s*(?:秒|s)?\s*[-~至到—–～]\s*(\d{1,3}(?:\.\d{1,4})?)\s*(?:秒|s)/iu;

// Do not split a literal caption, spoken sentence or a decimal time on punctuation.
function parts(value){
  const s=value.replace(/(字幕|标题|标注|文字)[，,]\s*(?:内容|文案|字样)(?:为|是|[：:])?/gu,'$1：');
  const result=[];
  let spoken=false;
  for(const m of s.matchAll(/(?:<d>[^\n]{0,540}?<\/d>|[「『“‘"'《][^」』”’"'》\n]{0,500}[」』”’"'》]|[^，,。！？；;\n])+/gu)){
    const line=m[0],key=field.exec(line.trim())?.[1],previous=s[m.index-1];
    const prior=result.at(-1);
    if(!spoken&&prior&&time.test(prior)&&!prior.replace(time,'').trim()&&classify(line)){
      result[result.length-1]+=' '+line;
    }else if(spoken&&/[，,]/u.test(previous)&&!key&&!classify(line)){
      result[result.length-1]+=previous+line;
    }else{
      result.push(line);
      spoken=['台词','对白','旁白','画外音'].includes(key);
    }
  }
  return result;
}
function classify(part){
  const unquoted=part.replace(new RegExp(quote,'gu'),m=>' '.repeat(m.length));
  // The first quoted span can belong to a prop, not the caption after it.
  // Scope extraction to the joined instruction before looking for any text
  // markers: even “文字” or “字样” may be part of the prop description.
  const prop=physical.exec(unquoted);
  if(prop){
    const joint=/(?:并且|同时|随后|另外|然后|接着|并|且|再)(?:请|还|也)?/u.exec(unquoted);
    if(joint){
      const at=joint.index,start=at+joint[0].length;
      if(at>prop.index){
        const layer=graphic(part.slice(start),unquoted.slice(start));
        if(layer)return {...layer,prefix:part.slice(0,at).trimEnd()+layer.prefix};
      }else{
        const layer=graphic(part.slice(0,at),unquoted.slice(0,at));
        if(layer)return {...layer,prefix:[layer.prefix,part.slice(start)].filter(Boolean).join('，')};
      }
    }
  }
  return graphic(part,unquoted);
}
function graphic(part,unquoted){
  const positioned=placement.test(unquoted)?displayLabel.exec(unquoted):null;
  const match=layerWord.exec(unquoted)??textLine.exec(unquoted)??positioned??englishLayer.exec(unquoted);
  const display=screen.exec(unquoted);
  if(physical.test(unquoted)&&!englishLayer.test(unquoted)&&!/(?:字幕|角标|弹幕|浮字|花字|叠加|叠印|打出|屏显|上屏|画面文字|水印|标题卡|浮现|飘出|弹出|淡入)/u.test(unquoted)){
    const ink=/(?:瓶身|瓶上|包装|招牌|店牌|门牌|路牌|纸条|纸上|原有|原本|保留|实物|印着|写着|印有|写有|标着|贴着)/u.test(unquoted);
    if(ink&&!/(?:上方|下方|顶端|底部|旁边|旁|右侧|左侧).{0,8}(?:标注|显示|出现|标题|写上)/u.test(unquoted))return;
    if(!/(?:标注|屏幕|出现|呈现|显示)/u.test(unquoted))return;
  }
  const popped=/(?:屏幕|画面|左上角|右上角|左下角|右下角).{0,12}?(?:弹出|显示|打出|标示|标出|写着|写字|飘出|浮现|注明|叠加|出现(?=\s*[：:]))/u.exec(unquoted);
  const marker=match??popped??(display&&quote.test(part)&&!/(?:说(?!明)|喊|念|读|回答|问|讲述|对白|台词|口播)|<d>/u.test(unquoted)?display:null);
  if(!marker)return;
  const before=part.slice(0,marker.index),tail=part.slice(marker.index+marker[0].length).trim();
  const disabled=negative.test(before)||after.test(tail);
  // Caption copy may precede its label, e.g. “加盐”字样 or “加盐”在屏幕中央浮现.
  const stem=physical.test(before)?before:before.split(quote)[0];
  const prefix=(disabled?stem.replace(negative,''):stem).replace(time,'').replace(connector,'').replace(/(?:同时|并|且|再|配合|在|附带|需要|以|请|用|给|【|\[|\(|（|[：:])+\s*$/u,'').trim();
  const literal=Array.from(part.slice(prefix.length).matchAll(new RegExp(quote,'gu')),m=>m[1]).join('、');
  const copy=literal||(tail.split(/[：:]/u).at(-1)??tail).replace(time,'').replace(/^(?:为|写着|标明|注明|写|显示|打出|出现|内容|文字|条|是|提示|强调|依次|同步|[：:\s】\]）)])+/u,'').trim();
  return {prefix,disabled,copy,scope:unquoted};
}
function projection(value,seconds){
  const visual=[],camera=[],sound=[],narration=[],speech=[],overlays=[];
  let conflict=false;
  for(const line of parts(value)){
    let part=line.trim();
    if(!part)continue;
    const label=part.match(field);
    if(label)part=label[2];
    const key=label?.[1];
    if(key==='旁白'||key==='画外音'){narration.push(part);continue;}
    if(key==='台词'||key==='对白'){speech.push(part);continue;}
    const target=key&&['运镜','镜头运动','摄影机'].includes(key)?camera:
      key&&['音效','声音','环境音','环境声'].includes(key)?sound:visual;
    const layer=classify(part);
    if(!layer){target.push(part);continue;}
    if(layer.prefix)target.push(layer.prefix);
    if(layer.disabled)continue;
    conflict=true;
    if(!layer.copy||layer.copy.length>500||overlays.length>=32)continue;
    const kind=/标题|片头|片尾|题字|大字|title/i.test(layer.scope)?'title':
      /台词|旁白|对白|对话|口播|同步字幕|双语字幕/.test(layer.scope)?'dialogue':'teaching';
    const position=/(?:上方|上面|顶端|顶部|上角|上部)/.test(layer.scope)?'top':
      /下方|下面|底部|下角|下部|底栏/.test(layer.scope)?'bottom':/居中|中央|中间/.test(layer.scope)?'middle':
      kind==='title'?'top':kind==='dialogue'?'bottom':'middle';
    const at=part.match(time),timed=at&&+at[2]<=seconds&&+at[2]-at[1]>=.04;
    const start=timed?+at[1]:0,end=timed?+at[2]:seconds;
    if(!overlays.some(x=>x.kind===kind&&x.text===layer.copy&&x.start===start&&x.end===end)){
      overlays.push({kind,text:layer.copy,start,end,position,enabled:false});
    }
  }
  return {visual:visual.join('，'),camera:camera.join('，'),sound:sound.join('，'),
    narration:narration.join('，'),speech:speech.join('，'),overlays,conflict};
}
export function hasOverlayRequest(prompt){
  return projection(String(prompt??''),15).conflict;
}
export function scriptSpeech(shot){
  // Empty explicit lines mean the editor intentionally cleared this speech.
  if(shot.dialogue||shot.lines)return shot.dialogue??'';
  return projection(shot.prompt??'',shot.seconds).speech;
}
export function scriptFields(shot){
  const fields=projection(shot.prompt??'',shot.seconds);
  const source=[shot.prompt,shot.visual,shot.camera,shot.sound,...(shot.actions??[])].filter(Boolean);
  return {visual:shot.visual??fields.visual,camera:shot.camera??fields.camera,
    narration:shot.narration??fields.narration,sound:shot.sound??fields.sound,
    overlays:shot.overlays??(source.length>1?projection(source.join('\n'),shot.seconds).overlays:fields.overlays)};
}

// A visual prompt can also arrive from a reference description, a pickup, a
// retake note or the adapter itself. Strip text directions from every source.
export const cleanVisual=value=>projection(value??'',15).visual;
const voice=/^(?:口述原文|对白原文|旁白原文)[：:]/u;
const noGraphics='保留包装、招牌等实物原有细节。不叠加字幕、标题、说明文字或水印。';
export function productionPrompt(prompt,kind='video'){
  const output=[];
  for(const row of prompt.split(/\r?\n/u)){
    const line=row.trim();
    if(!line||line===noGraphics)continue;
    if(voice.test(line)&&!hasOverlayRequest(line)){
      if(kind==='video')output.push(line);
      continue;
    }
    const fields=projection(line,15);
    const body=[fields.visual,fields.camera&&'运镜：'+fields.camera,kind==='video'&&fields.sound&&'声音：'+fields.sound].filter(Boolean).join('，');
    if(body)output.push(body);
    if(kind==='video'){
      if(fields.speech)output.push('对白原文：'+fields.speech);
      if(fields.narration)output.push('旁白原文：'+fields.narration);
    }
  }
  return [...output,noGraphics].join('\n');
}
