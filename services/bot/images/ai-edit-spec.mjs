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

// Spark has two pinned generation geometries. Keep the model's size separate
// from the delivered frame. AI edits never stretch the input or upscale a result.
export const defaultEditQuality = '2K';
export function sparkSpec({base, refs = [], ratio, quality}) {
  if (!Array.isArray(refs) || refs.length > 15 || !refs.every(validSparkSource) ||
      !aiRatios.includes(ratio) || !['1K','2K'].includes(quality)) return null;
  if (!validSparkSource(base)) return null;
  const {width:w, height:h} = base;
  const [x,y] = ratio === 'auto' ? [w,h] : ratio.split(':').map(Number);
  const aspect = x/y;
  const portrait = quality === '1K' && aspect <= 9/16;
  const size = portrait ? '864x1536' : '2048x2048';
  const edge = quality === '2K' ? 2048 : portrait ? 1536
    : Math.min(1536, Math.round(1024 * Math.sqrt(Math.max(aspect, 1/aspect))));
  const width = Math.round(edge * x / Math.max(x,y));
  const height = Math.round(edge * y / Math.max(x,y));
  return {size, width, height};
}
