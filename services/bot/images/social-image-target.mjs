/** Resolve project history coordinates locally. The model cannot supply file IDs. */
import {withoutNegativeLayout} from './social-image-layout.mjs';
import {describesOutputs,socialMentions,socialSlotNumber as number} from './social-image-spec.mjs';

function instructions(prompt){
  return String(prompt??'').normalize('NFKC').replace(/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|‘[^’]*’|"[^"]*"/gu,' ');
}
const slot=/(?:第([\d一二两三四五六七八九十]+)(?:张|幅)|图(?!一[样致张幅点])(\d+|[一二两三四五六七八九十]+))/gu;
function position(text){
  const groups=new Set(),indices=new Set();
  for(const m of text.matchAll(/第([\d一二两三四五六七八九十]+)(?:组|轮|批)/gu))groups.add(number(m[1]));
  const outputs=describesOutputs(text);
  for(const m of text.matchAll(slot))if(m[2]||!outputs)indices.add(number(m[1]||m[2]));
  return {groups:[...groups],indices:[...indices]};
}

// An explicit source or correction is stronger than a requested output count.
// A complete independent brief wins over softer styling and lettering phrases.
const prior=/(?:上一张|上一幅|上一轮|上一组|上面(?:那|这[张个幅]|的图)|上图(?!案|标|形|片)|这张|原图|参考图|刚才那|原来那|沿用|同一人物|同一个人|(?:保留|参照|基于|按照|照着|继续用|参考)(?:原来|原有|原人物|刚才|上|这|前一|选定)|保留(?:原构图|标题|字幕|文案|文字|字样))/u;
const correction=/(?:去(?:掉|除|文字|字|水印|字幕|标题)|删字|移除|消除|清除|清理掉|擦掉|抹掉|擦除|删掉|删除|拿掉|换掉|改掉|改为|改成|改下|换成|替换|改一下|修改|调成|调亮|调暗|调高|调低|修复|修一下|修图|重绘|优化画面|裁掉|抠出|保持.{0,12}不变|其他不变|其余不变)/u;
const directed=/(?:把|将).{0,24}(?:换|改|删|去|变|加|调|挪|放大|缩小)|(?:文字|字|水印|标题|字幕)(?:都|全部)?(?:不要了|删了)|(?:头发|发型|背景|衣服|颜色|人物|脸|肤色|光线|画面|表情).{0,6}(?:一点|一些|些吧|再.{1,4}点)|(?:再|稍微)(?:亮|暗|清晰|自然|柔和|鲜艳|大|小|高|低)[一几]?[点些]/u;
const startOver=/(?:不要|不用|不再|无需|别)(?:参考|沿用|关联|使用|用)(?:之前|上|原|这|前)|不用(?:上一版|上个版本|之前的图)|全新创作|从零开始/u;
const create=/(?:另画|另做|(?:画|绘制|生成|做|创作|设计|制作|拍)(?:一|两|三|几|\d+)(?:幅|组|张|套|个)|换个主题)/u;
const subject=/(?:海报|封面|插画|头像|人像|写真|肖像|(?:古风|国风|古装|汉服)(?:女子|少女|男子|少年)|风景画|宣传图|宣传单|预告图|壁纸|贺卡|明信片|邀请函|配图)(?=$|加上|加个|加点|标题|把标题)/u;
// A request for several *outputs* (“画两张…”) does not identify several sources.
const namedSet=/(?:上面|前面|之前|刚才|上一[组轮批]|这|那|前|上)的?(?:[两二三四五六七八九十几多2-9]|\d{2,})(?:张|幅)|(?:这些|那些)的?(?:图|照片)|(?:图|第)[一二两三四五六七八九十\d]+[和与及、][一二两三四五六七八九十\d]+/u;
const countSet=/(?:所有|全部|每一?)的?(?:张|幅|图片?|照片|图像)|(?<!第)(?:[两二三四五六七八九十几多2-9]|\d{2,})(?:张|幅)(?:图片?|照片)?(?:都|全|一起|分别|同时|均|各)/u;
const previous=/(?:上|前)一版|上个版本|前一个版本/u;
const refinement=/(?:更|再|显得|提升|提高)(?:加|有|显)?(?:高级|精致|大气|质感|有质感)|(?:商品|产品|主体)(?:更|再|要|更加)?突出|突出(?:商品|产品|主体)|(?:只|仅)(?:改|换|调整)|(?:改|调整|换)(?:一下|个)?(?:图[\d一二三四]|背景|衣服|服装|头发|发型)|(?:添加|加|写)(?:一[句行个条])?(?:广告语|标语|标题|文案)|编辑/u;

function classify(prompt){
  const original=instructions(prompt),request=withoutNegativeLayout(original);
  const raw=original.replace(/\s+/gu,'');
  const t=request.replace(/\s+/gu,'').replace(/^[，,。;；:：、!！?？]+/u,'');
  if(startOver.test(t))return {fresh:true};
  const {groups,indices}=position(t);
  const creating=create.test(t);
  const numberedEdit=indices.length>1&&/第[\d一二两三四五六七八九十]+[张幅][^，,。；;、]{0,12}(?:不动|原样|提亮|压暗|不改|照旧|不处理|磨皮|调色)/u.test(t);
  const strong=numberedEdit||correction.test(t)||/\b(?:remove|erase|delete|replace|retouch|edit|change)\b/i.test(request);
  // Strip layout wording only for action detection. “这两张图” still identifies
  // several originals even when the requested edit explicitly forbids a collage.
  const plural=namedSet.test(raw)||(!creating&&countSet.test(raw))||
    (request!==original&&strong&&/(?:它们|(?<!第)[两二三四五六七八九十几多2-9][张幅])/u.test(raw));
  const multiple=groups.length>1||indices.length>1||plural;
  const specified=plural||groups.length>0||prior.test(t)||previous.test(t);
  const source=specified||indices.length>0;
  if(!specified&&!strong){
    const lead=t.split(/[，,。；;！!？?：:]/u,1)[0];
    const standalone=subject.test(lead)&&!/^(?:把|将|给|为|在|改|换|原来的|原先的)/u.test(lead);
    if((creating||standalone)&&!indices.length)return {fresh:true};
  }
  const edit=strong||directed.test(t)||refinement.test(t)||/(?:加上|加个|加点|(?:不要|不留)(?:上面|上方|下面|图片上|其他|这些)的?字|在(?:原图|上面|这张|图\d).{0,12}(?:加|画|写))/u.test(t);
  return {source,edit,groups,indices,multiple,plural,request:t};
}
export const socialFreshRequest=prompt=>!!classify(prompt).fresh;
export const socialEditRequest=prompt=>!!classify(prompt).edit;

function publicFile({id,name,width,height}){return {id,name,width,height};}
function choices(rounds){
  return rounds.flatMap((round,g)=>round.candidates.flatMap(c=>{
    if(c.status!=='ready'||!c.file)return [];
    return [{file:publicFile(c.file),group:g+1,index:c.index+1}];
  }));
}

// Two requested sources for a single composition are not a batch of edits.
// Only the editor's actual slots can be associated, never a model-generated ID.
const combine=/融合|合成|结合|组合|拼(?:成|接|合)|迁移|套用|借鉴|沿用|融入|移到|放到/u;
const attribute=/人物|人像|主体|场景|背景|风格|色调|配色|构图|衣服|服装|发型|角色|姿势|脸|产品|商品|颜色|光线|天空/u;
const batch=/(?:都|各自?|分别|全部|均|每张|批量)(?:要|给我|帮我|只)?(?:改|换|修|处理|调|去|删|移除|擦|加|提亮|磨皮|变|抠|优化|编辑)/u;
// Only an operation on the pictures themselves identifies a batch. An
// operation on multiple parts of a picture tells us nothing about input IDs.
const sourceBatch=new RegExp('(?:^|[，,。;；:：、]|'+slot.source+'|'+namedSet.source+'|图片?|照片|图像|[张幅])(?:请|帮我)?'+batch.source,'u');
// A negated transfer/reference applies to the named input, regardless of
// mention order. Do not interpret “do not change” as “do not share”.
const address='(?:第[\\d一二两三四五六七八九十]+组的?)?@?(?:'+slot.source+')(?:图片?|照片|图像)?';
const denial=/(?:不要|别|请勿|勿|禁止|不准|不能|不允许|不需要|不用|无需|不)(?:再|直接|自动)?/.source;
const transfer=/(?:使用|参考|参照|引用|关联|沿用|发送|发给|发到|发往|上传|传给|传到|传输|提交|共享|交给|提供给|(?:作为|当作|当成|做为|用于|用作)(?:参考|输入|素材))/.source;
// “图2不用改” still allows the image to serve as a reference.
const afterSource='(?:'+transfer+'|[用发](?=$|[,。;、!?]))';
const excluded=new RegExp([
  '(?:'+denial+'(?:用|发|'+transfer+')|排除|忽略)'+address,
  denial+'(?:把|将)?'+address+afterSource,
  address+'[,、]?'+denial+'(?:参与|允许)?'+afterSource,
].join('|'),'u');
export function excludedSocialSource(text){
  return excluded.test(instructions(text).replace(/\s+/gu,''));
}
const conflict=/(?:不要|不用|别|不参考|排除|忽略|二选一|或者|还是|任选).{0,8}(?:图[\d一二三四]|第[\d一二三四]张)|(?:图[\d一二三四]|第[\d一二三四]张)(?:不用|不动|不要用|保持原样)/u;
function combinesSlots(request){
  if(sourceBatch.test(request)||conflict.test(request))return false;
  if(combine.test(request))return true;
  const parts=request.replace(slot,'\0').split('\0');
  return parts.slice(1,-1).some((a,i)=>{
    const before=parts[i],b=parts[i+2];
    if(attribute.test(a)&&/(?:改|换|移|放|应用|用于|替换|参考|变成|使用|用|依照|照着|给)(?:到|给|成|为|在|到画面)?$/u.test(a))return true;
    if(attribute.test(b)&&(/(?:参考|作为|做为|改成|换成|取自|采用|使用|用|借用)$/u.test(a)||/^(?:作为|做为|用作|提供|是|当作|做|作)/u.test(b)))return true;
    if(attribute.test(a)&&attribute.test(b)&&(/(?:按|用|取|把|将|参考)$/u.test(before)||/(?:和|与|及|搭配|\+)$/u.test(a)))return true;
    return /(?:参考|用|借用)$/u.test(before)&&/(?:和|与|及)$/u.test(a)&&create.test(b);
  });
}

export function missingSocialSlot(text,refCount){
  return position(instructions(text).replace(/\s+/gu,'')).indices.some(i=>i<1||i>refCount);
}

// Bound slots are already authorized by the editor. Do not infer their
// creative roles again here. Check addresses, exclusions and batch scope only.
export function ambiguousSocialSources(text,refCount){
  const request=instructions(text).replace(/\s+/gu,'');
  const {groups,indices}=position(request);
  if(groups.length>1||indices.some(i=>i<1||i>refCount))return true;
  if(refCount&&excludedSocialSource(text))return true;
  const plural=namedSet.test(request)||(!create.test(request)&&countSet.test(request));
  return refCount<2?plural:sourceBatch.test(request);
}

function previousSources(rounds,all,group){
  const latest=rounds[group-1],refs=latest?.refs||[];
  if(!refs.length)return [];
  let order=latest.order;
  if(!order?.length){
    try{order=socialMentions(latest.prompt||'',refs).order;}catch{return null;}
  }
  if(!Array.isArray(order)||new Set(order).size!==order.length||order.some(i=>!Number.isInteger(i)||!refs[i]?.id))return null;
  return order.map(i=>{
    const file=refs[i];
    const source=all.find(item=>item.group<group&&item.file.id===file.id);
    return source??{file:publicFile(file),group,index:i+1,uploaded:true};
  });
}

export function suggestSocialTarget(prompt,rounds=[],force=false){
  const {fresh,edit,source,groups,indices,multiple,request}=classify(prompt);
  if(fresh||!force&&!source&&!edit)return null;
  const all=choices(rounds);
  if(groups.length>1||excluded.test(request))return {choices:all};
  const last=all.at(-1)?.group;
  let scope=groups[0]??last;
  if(previous.test(request)&&!groups.length){
    const upstream=previousSources(rounds,all,last);
    if(!upstream)return {choices:all};
    if(upstream.length){
      const [target]=upstream;
      return {choices:upstream,...(!multiple&&upstream.length===1&&(!indices.length||indices[0]===target.index)?{target}:{})};
    }
    scope=all.findLast(item=>item.group<last)?.group;
  }
  const round=rounds[scope-1];
  const available=all.filter(item=>item.group===scope);
  if(indices.length===2&&combinesSlots(request)){
    const targets=indices.slice().sort((a,b)=>a-b).map(i=>available.find(item=>item.index===i));
    if(targets.every(Boolean))return {choices:available,targets};
  }
  const preferred=indices[0]??(round?.selected!=null?round.selected+1:available.length===1?available[0].index:undefined);
  const target=!multiple?available.find(item=>item.index===preferred):undefined;
  return {choices:available.length?available:all,...(target?{target}:{})};
}
