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
function nativeList(sizes){
  return Array.isArray(sizes)&&sizes.length<=h3NativeSizes.length&&new Set(sizes).size===sizes.length&&
    sizes.every(s=>h3NativeSizes.includes(s));
}
export function h3Capabilities(value,{legacy=false,wire=false}={}){
  // Independent reference is a separate top-level grant on the wire.
  // Only the normalized, host-owned copy can contain the fifth field.
  const independent=!legacy&&!wire&&value&&Object.hasOwn(value,'reference');
  if(!value||Array.isArray(value)||value.version!==1||Object.keys(value).length!==(independent?5:4)||
     !['version','create','edit','multi'].every(k=>Object.hasOwn(value,k)))return null;
  const result={version:1};
  for(const mode of ['create','edit','multi',...independent?['reference']:[]]){
    const sizes=value[mode];
    if(!nativeList(sizes)||legacy&&sizes.some(s=>!h3TwoKSizes.includes(s)&&(mode==='create'||s!=='864x1536')))return null;
    result[mode]=h3NativeSizes.filter(s=>sizes.includes(s));
  }
  return result;
}

// Only the wire boundary distinguishes legacy from normalized capabilities.
// Never merge modes or downgrade a malformed native advertisement.
export function h3Advertised(data){
  if(!data||typeof data!=='object')return null;
  if(!Object.hasOwn(data,'h3ImageNative'))return h3Capabilities(data.h3Image,{legacy:true});
  const caps=h3Capabilities(data.h3ImageNative,{wire:true});
  if(!caps||!Object.hasOwn(data,'h3ImageReference'))return caps;
  const grant=data.h3ImageReference;
  if(!grant||Array.isArray(grant)||grant.version!==1||Object.keys(grant).length!==2||
    !Object.hasOwn(grant,'sizes')||!nativeList(grant.sizes))return null;
  return {...caps,reference:h3NativeSizes.filter(s=>grant.sizes.includes(s))};
}

// Mirror the H3 client area sampler. Use one exact scale for both axes.
// The final partial pixel must have its centre inside the source. No
// off-image taps or separate rounding of x/y to a convenient aspect.
export function h3ReferenceGrid(width,height){
  if(!dimension(width)||!dimension(height)||width*height>36_000_000)return null;
  const a=Math.min(width,height),b=Math.max(width,height);
  if(a<=14||3*b>7*a)return null;
  for(let x=576;x>=32;x-=32){
    for(let y=x;y<=1792&&3*y<=7*x;y+=32){
      const diff=x*b-y*a;
      if(x*y>=65536&&2*Math.abs(diff)<(diff<0?a:b))
        return width<=height?[x,y]:[y,x];
    }
  }
  return null;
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
