/** Resolve project history coordinates locally. The model cannot supply file IDs. */
import {withoutNegativeLayout} from './social-image-layout.mjs';

function instructions(prompt){
  return String(prompt??'').normalize('NFKC').replace(/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|"[^"]*"/gu,' ');
}
function number(value){
  if(!value)return;
  if(/^\d+$/.test(value))return Number(value);
  const digit=n=>'零一二三四五六七八九'.indexOf(n==='两'?'二':n);
  if(!value.includes('十'))return digit(value);
  const [tens,ones]=value.split('十');
  return (tens?digit(tens):1)*10+(ones?digit(ones):0);
}
const slot=/(?:第([\d一二两三四五六七八九十]+)(?:张|幅)|图([\d一二两三四五六七八九十]+))/gu;
function position(text){
  const groups=new Set(),indices=new Set();
  for(const m of text.matchAll(/第([\d一二两三四五六七八九十]+)(?:组|轮|批)/gu))groups.add(number(m[1]));
  for(const m of text.matchAll(slot))indices.add(number(m[1]||m[2]));
  return {groups:[...groups],indices:[...indices]};
}

// An explicit source or correction is stronger than a requested output count.
// A complete independent brief wins over softer styling and lettering phrases.
const prior=/(?:上一张|上一幅|上一轮|上一组|上面那|上图(?!案|标|形|片)|这张|原图|参考图|刚才那|原来那|沿用|同一人物|同一个人|(?:保留|参照|基于|按照|照着|继续用|参考)(?:原来|原有|原人物|刚才|上|这|前一|选定)|保留(?:原构图|标题|字幕|文案|文字|字样))/u;
const correction=/(?:去(?:掉|除|文字|字|水印|字幕|标题)|删字|移除|消除|清除|清理掉|擦掉|抹掉|擦除|删掉|删除|拿掉|换掉|改掉|改为|改成|改下|换成|替换|改一下|修改|调成|调亮|调暗|调高|调低|修复|修一下|修图|重绘|优化画面|裁掉|抠出|保持.{0,12}不变|其他不变|其余不变)/u;
const directed=/(?:把|将).{0,24}(?:换|改|删|去|变|加|调|挪|放大|缩小)|(?:文字|字|水印|标题|字幕)(?:都|全部)?(?:不要了|删了)|(?:头发|发型|背景|衣服|颜色|人物|脸|肤色|光线|画面|表情).{0,6}(?:一点|一些|些吧|再.{1,4}点)|(?:再|稍微)(?:亮|暗|清晰|自然|柔和|鲜艳|大|小|高|低)[一几]?[点些]/u;
const startOver=/(?:不要|不用|不再|无需)(?:参考|沿用|关联|使用)(?:之前|上|原|这|前)|全新创作|从零开始/u;
const create=/(?:另画|另做|(?:画|绘制|生成|做|创作|设计|制作|拍)(?:一|两|三|几|\d+)(?:幅|组|张|套|个)|换个主题)/u;
const subject=/(?:海报|封面|插画|头像|人像|写真|肖像|(?:古风|国风|古装|汉服)(?:女子|少女|男子|少年)|风景画|宣传图|宣传单|预告图|壁纸|贺卡|明信片|邀请函|配图)(?=$|加上|加个|加点|标题|把标题)/u;
// A request for several *outputs* (“画两张…”) does not identify several sources.
const namedSet=/(?:上面|前面|之前|刚才|上一[组轮批]|这|那|前|上)的?(?:[两二三四五六七八九十几多2-9]|\d{2,})(?:张|幅)|(?:这些|那些)的?(?:图|照片)|(?:图|第)[一二两三四五六七八九十\d]+[和与及、][一二两三四五六七八九十\d]+/u;
const countSet=/(?:所有|全部|每一?)的?(?:张|幅|图片?|照片|图像)|(?<!第)(?:[两二三四五六七八九十几多2-9]|\d{2,})(?:张|幅)(?:图片?|照片)?(?:都|全|一起|分别|同时|均|各)/u;

// Numbered outputs need positive framing or pose evidence in *each* clause.
// An unknown instruction after an ordinal may be an edit of a previous image.
const outputView=/^(?:正脸|正面|侧脸|侧面|侧颜|背面|背影|回眸|侧身|正身|背身|低头|抬头|仰头|微笑|直视镜头|(?:人物|面部|脸部|眼部|局部)?(?:大特写|特写|中近景|近景|中景|中远景|远景|全景)|(?:上?半身|全身)(?:人像|写真|像|照|构图|景别)?|胸像|环境人像)+$/u;
function describesOutputs(text){
  const slots=[...text.matchAll(slot)];
  const numbers=slots.map(m=>number(m[1]));
  if(numbers.length<2||new Set(numbers).size!==slots.length)return false;
  return slots.every((m,i)=>{
    if(!numbers[i]||numbers[i]>slots.length||!/[，,。;；:：、]/u.test(text[m.index-1]))return false;
    const description=text.slice(m.index+m[0].length).split(/[，,。;；、!！?？]/u,1)[0]
      .replace(/^(?:图片?|照片)?[:：]?(?:是|为|采用|用)?/u,'');
    return outputView.test(description);
  });
}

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
  const specified=plural||groups.length>0||prior.test(t);
  const source=specified||indices.length>0;
  if(!specified&&!strong){
    const lead=t.split(/[，,。；;！!？?：:]/u,1)[0];
    const standalone=subject.test(lead)&&!/^(?:把|将|给|为|在|改|换|原来的|原先的)/u.test(lead);
    if((creating||standalone)&&(!indices.length||(!directed.test(t)&&describesOutputs(t))))return {fresh:true};
  }
  const edit=strong||directed.test(t)||/(?:加上|加个|加点|(?:不要|不留)(?:上面|上方|下面|图片上|其他|这些)的?字|在(?:原图|上面|这张|图\d).{0,12}(?:加|画|写))/u.test(t);
  return {source,edit,groups,indices,multiple};
}
export const socialFreshRequest=prompt=>!!classify(prompt).fresh;
export const socialEditRequest=prompt=>!!classify(prompt).edit;

function choices(rounds){
  return rounds.flatMap((round,g)=>round.candidates.flatMap(c=>{
    if(c.status!=='ready'||!c.file)return [];
    const {id,name,width,height}=c.file;
    return [{file:{id,name,width,height},group:g+1,index:c.index+1}];
  }));
}

export function suggestSocialTarget(prompt,rounds=[],force=false){
  const {fresh,edit,source,groups,indices,multiple}=classify(prompt);
  if(fresh||!force&&!source&&!edit)return null;
  const all=choices(rounds);
  if(groups.length>1)return {choices:all};
  const scope=groups[0]??rounds.length,round=rounds[scope-1];
  const available=all.filter(item=>item.group===scope);
  const preferred=indices[0]??(round?.selected!=null?round.selected+1:available.length===1?available[0].index:undefined);
  const target=!multiple?available.find(item=>item.index===preferred):undefined;
  return {choices:available.length?available:all,...(target?{target}:{})};
}
