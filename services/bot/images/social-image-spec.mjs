/** Public geometry and look indexes for the social image composer and its host. */
export const socialScenes=['国风人像写真','创意产品海报','旅行笔记封面','插画头像','直播预告','好物分享'];
const defaultRatios=['3:4','3:4','3:4','1:1','9:16','4:3'];
export const socialLooks={
  camera:['空','人像特写','细节微距','广角风景','俯拍静物','柔焦镜头','暗角胶片','电影宽幕'],
  tone:['空','清透','暖调','柔和','黑白','琥珀橙','青蓝','低饱和'],
  style:['空','3D 动画风','治愈日漫风','复古印刷','日系写真','电影夜景','梦幻花园','东方古韵','水墨写意','青绿山水','新中式','月夜幻想'],
};
// Pixel dimensions, never enlarged beyond the original raster. The banner is exactly 47:20.
export const socialSizes={
  '1:1':[[1024,1024],[2048,2048]],
  '3:4':[[888,1184],[1536,2048]],
  '4:3':[[1184,888],[2048,1536]],
  '9:16':[[864,1536],[1152,2048]],
  '16:9':[[1536,864],[2048,1152]],
  '2.35:1':[[1504,640],[1974,840]],
};
export const socialRatios=['auto',...Object.keys(socialSizes)];
export const socialConfig={
  scenes:socialScenes,looks:socialLooks,sizes:socialSizes,ratios:socialRatios,qualities:['1K','2K'],
  maxCount:2,maxRefs:4,maxPrompt:1400,maxUploadBytes:8*1024*1024,
  provider:'spark',requestsPerImage:1,canStopWaiting:true,canCancelPending:true,
};

export function socialFrame({ratio,quality,scene},first){
  let frame=ratio;
  if(frame==='auto'){
    frame=defaultRatios[scene]??'3:4';
    if(first){
      const diff=key=>{
        const [w,h]=socialSizes[key][0];
        return Math.abs(w/h-first.width/first.height);
      };
      frame=Object.keys(socialSizes).reduce((a,b)=>diff(a)<=diff(b)?a:b);
    }
  }
  const [width,height]=socialSizes[frame][quality==='2K'?1:0];
  const size=first&&frame==='9:16'&&quality==='1K'?'864x1536':'2048x2048';
  return {frame,width,height,size};
}

// Tokens in a prompt refer to positions in the original editor, not transport indexes.
export function socialMentions(prompt,refs){
  const order=[];
  const text=prompt.replace(/@图(\d+)/g,(_,n)=>{
    if(!/^[1-4]$/.test(n)||!refs[Number(n)-1])throw Error('social_image_missing_ref');
    const index=Number(n)-1;
    if(!order.includes(index))order.push(index);
    return '图'+(order.indexOf(index)+1);
  });
  return {text,order:order.length?order:refs.map((_,i)=>i)};
}
