import {h3AdditionalReference,h3Capabilities,h3Mode,h3Quality,sameRatio} from './h3-native.mjs';

// Shared by the workbench and the host. A reference's number is independent
// from its current index in the ordered list of pictures sent to the model.
export const aiRatios = Object.freeze(['auto','21:9','16:9','4:3','1:1','3:4','9:16','4:5','5:4','9:21']);
export const aiQualities = Object.freeze(['1K','2K','4K']);

const digits = '零一二三四五六七八九';
function pictureNumber(text) {
  const value = text.normalize('NFKC').replace('两','二').replace('〇','零');
  if (/^\d+$/.test(value)) return Number(value);
  const [tens, units] = value.split('十');
  if (units === undefined) return digits.indexOf(tens);
  return (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
}

const number = String.raw`[\d０-９]+|[一二两三四五六七八九]?十[一二三四五六七八九]?|[零〇一二两三四五六七八九]`;
const mention = new RegExp(String.raw`图\s*(${number})|第\s*(${number})\s*张`,'g');
export function mapAiNumbers(text, replace) {
  return text.replace(mention, (match, a, b, offset) => replace(pictureNumber(a || b), match, offset));
}

export function missingAiNumbers(text, refs) {
  const available = new Set([1, ...refs.map(ref => ref.number)]);
  const missing = new Set();
  mapAiNumbers(text, (id, match) => {
    if (!available.has(id)) missing.add(id);
    return match;
  });
  return [...missing];
}

export function validSparkSource(image) {
  const {width, height} = image ?? {};
  return [width,height].every(n => Number.isSafeInteger(n) && n > 14 && n <= 16384) &&
    width*height <= 36_000_000 && Math.max(width,height) <= 16*Math.min(width,height);
}

// The base image sets the frame. An explicitly selected aspect ratio must
// match it exactly. Keep the old proportional deliveries for deployments
// without a matching 1K canvas. A native offer always takes precedence.
export const defaultEditQuality = '2K';
const reducedDeliveries={
  '2048x2048':[1024,1024], '1536x2048':[888,1184], '2048x1536':[1184,888],
  '1152x2048':[864,1536], '2048x1152':[1536,864],
};
export function sparkSpec({base,refs=[],ratio,quality},h3Image){
  if(!validSparkSource(base)||!Array.isArray(refs)||refs.length>15||
    !aiRatios.includes(ratio)||!['1K','2K'].includes(quality))return null;
  const {width,height}=base;
  const [x,y]=ratio==='auto'?[width,height]:ratio.split(':').map(Number);
  if(x*height!==y*width)return null;
  const supported=h3Capabilities(h3Image)?.[h3Mode(refs.length+1)];
  const options=supported?.filter(size=>sameRatio(width,height,size)&&
    refs.every(ref=>h3AdditionalReference(ref?.width,ref?.height,size)));
  if(!options?.length)return null;
  const native=options.find(size=>h3Quality(size)===quality);
  if(!native&&quality==='2K')return null;
  const size=native??options[0];
  const dimensions=native?size.split('x').map(Number):reducedDeliveries[size];
  if(!dimensions)return null;
  const [w,h]=dimensions;
  return {size,width:w,height:h};
}

export function canSubmitSparkFrame({sparkFrame:frame,base,refs,plan,size},h3Image){
  if(!frame||!validSparkSource(base)||!sameRatio(base.width,base.height,frame.size)||
     !sameRatio(frame.width,frame.height,frame.size)||!Array.isArray(refs)||
     !refs.every(ref=>h3AdditionalReference(ref?.width,ref?.height,frame.size))||
     !h3Capabilities(h3Image)?.[h3Mode(refs.length+1)].includes(frame.size))return false;
  const [w,h]=frame.size.split('x').map(Number);
  return plan?size===frame.size&&w===frame.width&&h===frame.height:w>=frame.width&&h>=frame.height;
}
