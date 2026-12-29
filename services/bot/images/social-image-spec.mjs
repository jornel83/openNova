import {h3AdditionalReference,h3Capabilities,h3Mode,h3Quality,h3ReferenceGrid,sameRatio} from './h3-native.mjs';
import {arkCanvases} from './static-image-spec.mjs';

// Shared with the host. Reject sensitive input before creating a project or storing its goal.
export const sensitiveBrief=/(?:https?:\/\/|file:|data:image\/|\/(?:Users|private|var|home)\/|[a-z]:\\|(?:token|api[_-]?key|secret|password|authorization)\s*[:=]|\b(?:sk-[a-z0-9_-]{10,}|bearer\s+\S+)|<think>)/iu;

/** Public geometry and look indexes for the social image composer and its host. */
export const socialScenes=['国风人像写真','创意产品海报','旅行笔记封面','插画头像','直播预告','好物分享'];
const defaultRatios=['3:4','3:4','3:4','1:1','9:16','4:3'];
export const socialLooks={
  camera:['空','人像特写','细节微距','广角风景','俯拍静物','柔焦镜头','暗角胶片','电影宽幕'],
  tone:['空','清透','暖调','柔和','黑白','琥珀橙','青蓝','低饱和'],
  style:['空','3D 动画风','治愈日漫风','复古印刷','日系写真','电影夜景','梦幻花园','东方古韵','水墨写意','青绿山水','新中式','月夜幻想'],
};
// The previous delivery sizes are only metadata on existing rounds. New
// selections have a one-to-one mapping to an actual advertised H3 canvas.
export const socialSizes={
  '1:1':[[2048,2048],[1024,1024]],'3:4':[[1536,2048],[960,1280]],'4:3':[[2048,1536],[1280,960]],
  '9:16':[[1152,2048],[864,1536]],'16:9':[[2048,1152],[1536,864]],
};
export const socialRatios=['auto',...Object.keys(socialSizes)];
export const socialConfig={
  scenes:socialScenes,looks:socialLooks,sizes:socialSizes,ratios:socialRatios,qualities:['1K','2K'],
  maxCount:2,maxRefs:4,maxPrompt:1400,maxUploadBytes:8*1024*1024,
  provider:'spark',requestsPerImage:1,canStopWaiting:true,canCancelPending:true,
};

export const socialSceneRatio=scene=>defaultRatios[scene]??'3:4';
const nativeOptions=Object.entries(socialSizes).flatMap(([frame,sizes])=>
  sizes.map(([width,height])=>({frame,width,height,size:width+'x'+height,quality:h3Quality(width+'x'+height)})));

function optionsFor(h3Image,first,refCount,mode='edit',others=[]){
  const caps=h3Capabilities(h3Image);
  if(!caps||!Number.isInteger(refCount)||refCount<0||refCount>socialConfig.maxRefs||
    !['auto','edit','reference'].includes(mode))return [];
  if(!refCount)return mode==='reference'?[]:nativeOptions.filter(o=>caps.create.includes(o.size));
  // Validate the complete ordered set for each route separately. Never
  // combine a valid edit base with auxiliary inputs only valid for reference.
  const independent=mode!=='edit'&&caps.reference?.length&&
    [first,...others].every(f=>h3ReferenceGrid(f?.width,f?.height));
  const edits=caps[h3Mode(refCount)];
  return nativeOptions.filter(({size})=>
    independent&&caps.reference.includes(size)||
    mode!=='reference'&&edits.includes(size)&&sameRatio(first?.width,first?.height,size)&&
      (h3Image===arkCanvases||others.every(f=>h3AdditionalReference(f?.width,f?.height,size))));
}

export function socialOptions(h3Image,refs=[],mode){
  if(!Array.isArray(refs))return [];
  return optionsFor(h3Image,refs[0],refs.length,mode,refs.slice(1))
    .map(item=>({...item}));
}

export function socialFrame({ratio,quality,scene,referenceMode},first,h3Image,refCount=first?1:0,refs){
  const options=optionsFor(h3Image,first,refCount,referenceMode,refs?.slice(1)).filter(o=>o.quality===quality);
  const match=ratio==='auto'?(options.find(o=>first&&sameRatio(first.width,first.height,o.size))??
    options.find(o=>o.frame===socialSceneRatio(scene))??options[0]):
    options.find(o=>o.frame===ratio);
  if(!match)return null;
  const {frame,width,height,size}=match;
  return {frame,width,height,size};
}

export function socialSlotNumber(value){
  if(!value)return;
  if(/^\d+$/.test(value))return Number(value);
  const digit=n=>'零一二三四五六七八九'.indexOf(n==='两'?'二':n);
  if(!value.includes('十'))return digit(value);
  const [tens,ones]=value.split('十');
  return (tens?digit(tens):1)*10+(ones?digit(ones):0);
}

// Keep quoted copy verbatim. Resolve explicit @ slots in first-mention
// order, then named editor slots in numeric order. Never renumber in place:
// with @图3 followed by 图1, the two output numbers must refer to distinct files.
const mention=/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|‘[^’]*’|"[^"]*"|(@?)图\s*(?!一[样致张幅点])([\d０-９]+|[一二两三四五六七八九十]+)|第\s*([\d０-９一二两三四五六七八九十]+)\s*[张幅]/gu;
// Numbered outputs need positive framing or pose evidence in *each* clause.
// An unknown instruction after an ordinal may be an edit of a previous image.
const outputView=/^(?:正脸|正面|侧脸|侧面|侧颜|背面|背影|回眸|侧身|正身|背身|低头|抬头|仰头|微笑|直视镜头|(?:人物|面部|脸部|眼部|局部)?(?:大特写|特写|中近景|近景|中景|中远景|远景|全景)|(?:上?半身|全身)(?:人像|写真|像|照|构图|景别)?|胸像|环境人像)+$/u;
export function describesOutputs(text){
  const slots=[...text.matchAll(mention)].filter(m=>m[3]);
  const numbers=slots.map(m=>socialSlotNumber(m[3].normalize('NFKC')));
  if(numbers.length<2||new Set(numbers).size!==slots.length)return false;
  return slots.every((m,i)=>{
    if(numbers[i]<1||numbers[i]>slots.length||m.index>0&&!/[，,。;；:：、\s]/u.test(text[m.index-1]))return false;
    const description=text.slice(m.index+m[0].length).split(/[，,。;；、!！?？]/u,1)[0]
      .replace(/\s+/gu,'').replace(/^(?:图片?|照片)?[:：]?(?:是|为|采用|用)?/u,'');
    return outputView.test(description);
  });
}

export function socialMentions(prompt,refs,rounds=[],{bound=false}={}){
  const tokens=[];
  const outputs=describesOutputs(prompt);
  // A follow-up addresses the slots on an existing card. Their order and
  // membership have already been bound, even if only one is mentioned now.
  const order=bound?refs.map((_,i)=>i):[];
  for(const m of prompt.matchAll(mention)){
    if(!m[2]&&(!m[3]||outputs))continue;
    const value=(m[2]||m[3]).normalize('NFKC'),i=socialSlotNumber(value)-1;
    if(bound&&!refs[i])throw Error('social_image_missing_ref');
    if(m[1]){
      if(!/^[1-4]$/.test(value)||!refs[i])throw Error('social_image_missing_ref');
      if(!order.includes(i))order.push(i);
    }
    tokens.push({start:m.index,end:m.index+m[0].length,index:i});
  }
  if(!refs.length||!tokens.length)return {text:prompt,order:refs.map((_,i)=>i)};
  // A historical 图2 may be the only bound input. Rebase it only when the
  // actual candidate, not a stale selection or an upload, proves that slot.
  const first=tokens[0].index;
  if(!order.length&&refs.length===1&&first>0&&tokens.every(t=>t.index===first)&&
    rounds.some(r=>r.candidates.some(c=>c.status==='ready'&&c.index===first&&c.file?.id===(refs[0]?.id??refs[0])))){
    for(const token of tokens)token.index=0;
  }
  for(let i=0;i<refs.length;i++)if(!order.includes(i)&&tokens.some(t=>t.index===i))order.push(i);
  if(!order.length)return {text:prompt,order:refs.map((_,i)=>i)};
  let text='',cursor=0;
  for(const {start,end,index} of tokens){
    const mapped=order.indexOf(index);
    text+=prompt.slice(cursor,start)+(mapped<0?prompt.slice(start,end):'图'+(mapped+1));
    cursor=end;
  }
  return {text:text+prompt.slice(cursor),order,...bound&&{addressed:true}};
}
