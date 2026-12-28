import {sparkImageModel} from './providers.mjs';
import {h3NativeSizes} from './h3-native.mjs';

export const staticModels=Object.freeze({spark:sparkImageModel,ark:'doubao-seedream-5-5-261028'});
export const imageModelName=provider=>provider==='spark'?'Spark · MiniMax H3 Image':
  provider==='ark'?'方舟 · Seedream 5.5':'未指定图片模型';
const sizes=Object.freeze(h3NativeSizes.filter(s=>s!=='864x1536'));
export const arkCanvases=Object.freeze({version:1,create:sizes,edit:sizes,multi:sizes});

const unquoted=prompt=>String(prompt??'').normalize('NFKC')
  .replace(/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'/gu,' ').trim();

// A chat tool can suggest a canvas, but only the user's own numeric
// dimensions can constrain or conflict with the bound input's aspect.
export function requestedDimensions(prompt){
  const matches=unquoted(prompt).matchAll(/(?<![\d.:])(\d{1,5})\s*([:×xX])\s*(\d{1,5})(?![\d.:])/gu);
  const dimensions=[];
  for(const [,w,sep,h] of matches){
    if(!Number(w)||!Number(h)||sep===':'&&(w.length>2||h.length>2||h.startsWith('0')))continue;
    if(sep!==':'&&(w.length<3||h.length<3))continue;
    dimensions.push([Number(w),Number(h)]);
  }
  return dimensions;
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
