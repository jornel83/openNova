/** Resolve project history coordinates locally. The model cannot supply file IDs. */
function words(prompt){
  return String(prompt??'').normalize('NFKC').replace(/「[^」]*」|《[^》]*》|“[^”]*”|"[^"]*"/gu,'').replace(/\s+/gu,'');
}
function number(value){
  if(!value)return;
  if(/^\d+$/.test(value))return Number(value);
  const digit=n=>'零一二三四五六七八九'.indexOf(n==='两'?'二':n);
  if(!value.includes('十'))return digit(value);
  const [tens,ones]=value.split('十');
  return (tens?digit(tens):1)*10+(ones?digit(ones):0);
}
function position(text){
  const groups=new Set(),indices=new Set();
  for(const m of text.matchAll(/第([\d一二两三四五六七八九十]+)(?:组|轮|批)/gu))groups.add(number(m[1]));
  for(const m of text.matchAll(/(?:第([\d一二两三四五六七八九十]+)(?:张|幅)|图([\d一二两三四五六七八九十]+))/gu))indices.add(number(m[1]||m[2]));
  return {groups:[...groups],indices:[...indices]};
}

// Short, explicit follow-ups are mirrored in the composer. Weak clues such as
// “保留自然的皮肤纹理” alone never cause an old picture to be sent to Spark.
const prior=/(?:上一张|上一幅|上一轮|上一组|上面那|上图|这张图|原图|刚才那|原来那|沿用|同一人物|(?:保留|参照|基于|按照|照着|继续用|参考)(?:原来|原有|原人物|刚才|上|这|前一|选定)|保留(?:原图|原人物|原构图|标题|字幕|文案|文字|字样))/u;
const correction=/(?:去字|删字|去水印|去除|移除|去掉|消除|清除|清理掉|擦掉|抹掉|擦除|删掉|删除|拿掉|换掉|改掉|改为|改成|改下|换成|替换|改一下|修改|调成|调亮|调暗|调高|调低|修复|修一下|修图|重绘|优化画面|裁掉|抠出|保持.{0,12}不变|其他不变|其余不变)/u;
const directed=/(?:把|将).{0,24}(?:换|改|删|去|变|加|调|挪|放大|缩小)|(?:文字|字|水印|标题|字幕)(?:都|全部)?(?:不要了|删了)|(?:头发|发型|背景|衣服|颜色|人物|脸|肤色|光线|画面|表情).{0,6}(?:一点|一些|些吧|再.{1,4}点)|(?:再|稍微)(?:亮|暗|清晰|自然|柔和|鲜艳|大|小|高|低)[一几]?[点些]/u;

export function socialFreshRequest(prompt){
  const t=words(prompt);
  if(/(?:不要|不用|不再|无需)(?:参考|沿用|关联|使用)(?:之前|上|原|这|前)|全新创作|从零开始/u.test(t))return true;
  if(prior.test(t)||correction.test(t)||directed.test(t)||/(?:参考图|同一个人|第.{1,3}[组轮张]|图[一二\d])/u.test(t))return false;
  return /(?:另画|另做|(?:画|绘制|生成|做|创作|设计|制作|拍)(?:一|两|三|几|\d+)(?:幅|组|张|套|个)|换个主题)/u.test(t);
}
export function socialEditRequest(prompt){
  const t=words(prompt);
  if(socialFreshRequest(t))return false;
  return correction.test(t)||directed.test(t)||/(?:加上|加个|加点|(?:不要|不留)(?:上面|上方|下面|图片上|其他|这些)[的]?字|在(?:原图|上面|这张|图\d).{0,12}(?:加|画|写))/u.test(t)||
    /\b(?:remove|erase|delete|replace|retouch|edit|change)\b/i.test(prompt);
}

function choices(rounds){
  return rounds.flatMap((round,g)=>round.candidates.flatMap(c=>{
    if(c.status!=='ready'||!c.file)return [];
    const {id,name,width,height}=c.file;
    return [{file:{id,name,width,height},group:g+1,index:c.index+1}];
  }));
}

export function suggestSocialTarget(prompt,rounds=[],force=false){
  if(socialFreshRequest(prompt))return null;
  const t=words(prompt),{groups,indices}=position(t);
  if(!force&&!groups.length&&!indices.length&&!prior.test(t)&&!socialEditRequest(prompt))return null;
  const all=choices(rounds);
  if(groups.length>1)return {choices:all};
  const scope=groups[0]??rounds.length,round=rounds[scope-1];
  const available=all.filter(item=>item.group===scope);
  const preferred=indices[0]??(round?.selected!=null?round.selected+1:available.length===1?available[0].index:undefined);
  const target=indices.length<=1?available.find(item=>item.index===preferred):undefined;
  return {choices:available.length?available:all,...(target?{target}:{})};
}
