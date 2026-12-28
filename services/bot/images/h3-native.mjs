// Only verified H3 geometries can leave the host. Order is the preference
// for the same aspect ratio, not a distance metric.
export const h3TwoKSizes=Object.freeze(['1536x2048','2048x2048','2048x1536','1152x2048','2048x1152']);
export const h3OneKSizes=Object.freeze(['960x1280','1024x1024','1280x960','864x1536','1536x864']);
export const h3NativeSizes=Object.freeze([...h3TwoKSizes,...h3OneKSizes]);
export const h3Quality=size=>h3TwoKSizes.includes(size)?'2K':h3OneKSizes.includes(size)?'1K':null;
export const h3Mode=count=>count===0?'create':count===1?'edit':'multi';
const dimension=n=>Number.isSafeInteger(n)&&n>0&&n<=16384;

// Project only known v1 fields. Missing/malformed modes cannot inherit sizes
// from another mode. An old server may still retrieve existing receipts.
export function h3Capabilities(value,{legacy=false}={}){
  if(!value||Array.isArray(value)||value.version!==1||Object.keys(value).length!==4||
     !['version','create','edit','multi'].every(k=>Object.hasOwn(value,k)))return null;
  const result={version:1};
  for(const mode of ['create','edit','multi']){
    const sizes=value[mode];
    if(!Array.isArray(sizes)||sizes.length>h3NativeSizes.length||new Set(sizes).size!==sizes.length||
       sizes.some(s=>!h3NativeSizes.includes(s)||legacy&&!h3TwoKSizes.includes(s)&&(mode==='create'||s!=='864x1536')))return null;
    result[mode]=h3NativeSizes.filter(s=>sizes.includes(s));
  }
  return result;
}

// Only the wire boundary distinguishes legacy from normalized capabilities.
// Never merge modes or downgrade a malformed native advertisement.
export function h3Advertised(data){
  if(!data||typeof data!=='object')return null;
  return Object.hasOwn(data,'h3ImageNative')?h3Capabilities(data.h3ImageNative):
    h3Capabilities(data.h3Image,{legacy:true});
}

export function sameRatio(width,height,size){
  if(!dimension(width)||!dimension(height)||!h3NativeSizes.includes(size))return false;
  const [w,h]=size.split('x').map(Number);
  return width*h===height*w;
}

export function h3NativeSize(width,height,mode,h3Image){
  if(!['create','edit','multi'].includes(mode))return null;
  return h3Capabilities(h3Image)?.[mode].find(s=>sameRatio(width,height,s))??null;
}

// The auxiliary encoder accepts at most 768 x 1792 (either orientation).
// Even the smallest integer representation must fit without padding.
export function h3AdditionalReference(width,height,size){
  if(!dimension(width)||!dimension(height)||width*height>36_000_000)return false;
  const short=Math.min(width,height),long=Math.max(width,height);
  if(short<=14||3*long>7*short)return false;
  let a=long,b=short;
  while(b)[a,b]=[b,a%b];
  // The sampling grid needs one 32px block per reduced aspect unit.
  return 32*(short/a)<=(size==='864x1536'?576:768)&&long/a<=1792;
}

export function h3ReceiptMatches(result,size){
  const g=result?.generation,source=g?.sourceArtifact;
  if(!h3NativeSizes.includes(size)||g?.size!==size||g.samplingSize!==size)return false;
  return source===undefined||!!source&&Number.isInteger(source.width)&&Number.isInteger(source.height)&&
    source.width+'x'+source.height===size;
}
