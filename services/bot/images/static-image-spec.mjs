import {sparkImageModel} from './providers.mjs';
import {h3TwoKSizes as sizes,h3Quality,sameRatio} from './h3-native.mjs';

export const staticModels=Object.freeze({spark:sparkImageModel,ark:'doubao-seedream-5-5-261028'});
export const imageModelName=provider=>provider==='spark'?'Spark · MiniMax H3 Image':
  provider==='ark'?'方舟 · Seedream 5.5':'未指定图片模型';
export const arkCanvases=Object.freeze({version:1,create:sizes,edit:sizes,multi:sizes});

const unquoted=prompt=>String(prompt??'').normalize('NFKC')
  .replace(/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'/gu,' ').trim();

// A chat tool can suggest a canvas, but only the user's own numeric
// dimensions can constrain or conflict with the bound input's aspect.
export function requestedDimensions(prompt){
  // A launch time in a poster brief isn't a second conflicting aspect.
  const text=unquoted(prompt).replace(/(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|今晚|明晚)\s*(?:[01]?\d|2[0-3]):[0-5]\d|(?:[01]?\d|2[0-3]):[0-5]\d(?=\s*(?:开播|开售|开始|[ap]m\b))/giu,' ');
  const matches=text.matchAll(/(?<![\d.])(?<!\d:)(\d{1,5})\s*([:×xX])\s*(\d{1,5})(?!\d|[.:]\d)/gu);
  const dimensions=[];
  for(const [,w,sep,h] of matches){
    if(!Number(w)||!Number(h)||sep===':'&&(w.length>2||h.length>2||h.startsWith('0')))continue;
    if(sep!==':'&&(w.length<3||h.length<3))continue;
    dimensions.push([Number(w),Number(h)]);
  }
  return dimensions;
}

export function requestedQuality(text,dimensions=requestedDimensions(text)){
  const tiers=new Set([...unquoted(text).matchAll(/(?<![\da-z.])(\d(?:\.\d+)?)\s*k(?![\da-z])/giu)]
    .map(m=>m[1]+'K'));
  for(const [w,h] of dimensions){
    const tier=h3Quality(w+'x'+h);
    if(tier)tiers.add(tier);
  }
  const [tier]=tiers;
  if(!tier)return undefined;
  return tiers.size===1&&(tier==='1K'||tier==='2K')?tier:null;
}

// Prefer the original aspect on an unconstrained edit. Only a separately
// advertised independent reference may offer the other aspect ratios.
export function chatFrame(options,{text,refs=[],width,height,size,quality,provider}){
  const dimensions=requestedDimensions(text);
  let tier=requestedQuality(text,dimensions);
  if(tier===null)return null;
  tier??=quality;
  const first=refs[0];
  const shape=/^([1-9]\d{1,4})[xX×]([1-9]\d{1,4})$/.exec(size);
  const hints=[];
  if(shape)hints.push([+shape[1],+shape[2]]);
  if(width!==undefined||height!==undefined)hints.push([width,height]);
  if(!first&&!dimensions.length&&!hints.length&&size!=null&&!['1K','1.5K','2K'].includes(size))return null;
  const shapes=dimensions.length?dimensions:first?[]:hints;
  let allowed=options.filter(item=>shapes.every(([w,h])=>sameRatio(w,h,item.size)));
  if(!tier){
    if(size==='1K'||size==='2K')tier=size;
    else for(const [w,h] of hints){
      if(!allowed.some(item=>sameRatio(w,h,item.size)))continue;
      tier=h3Quality(w+'x'+h);
      if(tier)break;
    }
  }
  // A generated 1K result can continue on its own canvas, while a newly
  // uploaded photo's pixel count alone is not a user choice of tier.
  if(!tier&&provider==='spark'&&(first?.slot||first?.operationId)&&
     h3Quality(first.width+'x'+first.height)==='1K')tier='1K';
  if(tier)allowed=allowed.filter(item=>item.quality===tier);
  if(first){
    const original=allowed.find(o=>sameRatio(first.width,first.height,o.size));
    if(original)return original;
    return allowed.find(o=>o.frame==='3:4'&&o.quality==='1K')??allowed.find(o=>o.frame==='3:4')??allowed[0];
  }
  return allowed.find(item=>item.frame==='3:4')??allowed[0];
}

// Only an explicit provider selection in the user's own request can supersede
// their preference. Quoted design copy and model-authored arguments are not a grant.
export function requestedProvider(prompt){
  const text=unquoted(prompt);
  const named=new Set(),excluded=new Set();
  // Service names in titles, paths or object descriptions are not consent.
  const names=/(?:火山(?:引擎)?\s*)?(?:spark|mini[ -]?max[ -]?h3(?:[ -]?image)?|h3(?:[ -]?image)?|seedream(?:\s*5[.-]5)?|doubao-seedream-5-5-261028|豆包(?:生图)?|方舟|ark)(?![\da-z]|[.](?:jpe?g|png|webp))/giu;
  for(const m of text.matchAll(names)){
    const before=text.slice(0,m.index).trimEnd().replace(/(?:本地|云端)(?:的)?\s*$/u,'').trimEnd();
    const prefix=before.match(/(?:使用|选用|选择|改用|换用|用|通过|指定|调用|走|切到|切换到|采用|让|交给|交由|模型)(?:的?模型)?(?:是|为|换成|改成)?\s*[:：]?\s*$/u);
    const continuation=named.size&&/(?:或|或者|、|还是|以及|和|及|与)$/u.test(before);
    const next=text.slice(m.index+m[0].length).trimStart();
    if(before&&!prefix&&!continuation&&!/^(?:模型|生图|生成图片)/u.test(next))continue;
    if(!prefix&&!continuation&&/^(?:方舟|豆包)$/u.test(m[0])&&!/^(?:模型|生图|生成|画|做|制作|[:：])/u.test(next))continue;
    const head=prefix?before.slice(0,prefix.index):before;
    const provider=/^(?:spark|mini|h3)/iu.test(m[0])?'spark':'ark';
    (/(?:不|别|勿|禁|无需|不要|拒绝|避免|禁止)(?:要|再|允许|再去)?\s*$/u.test(head)?excluded:named).add(provider);
  }
  if(named.size>1||[...named].some(id=>excluded.has(id))||!named.size&&excluded.size)return 'ambiguous';
  return [...named][0]??null;
}

export function repairText(text,review){
  const issues=review?.issues?.join('、')||review?.reason||'请人工核对成图';
  const suggestion=review?.suggestion||'核对上轮要求，修正可见偏差，保持其余内容。';
  return '根据本轮成图做一次修改，保留原构图和未涉及区域。\n原需求：'+text+
    '\n待核对问题：'+issues+'\n修改建议：'+suggestion;
}
