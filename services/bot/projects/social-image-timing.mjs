// Shared by the two image planners. The host also needs room for verified
// thumbnails and validation. A UI request has a further 15 seconds of margin.
export const imageModelTimeoutMs=120_000;
export const imageAnalysisTimeoutMs=imageModelTimeoutMs+30_000;

// A client can ignore its signal while opening a connection or reading a
// stream. Settle the caller on abort and consume (never apply) late results.
export async function withinImageBudget(parent,ms,run){
  parent?.throwIfAborted();
  const deadline=new AbortController();
  const signal=parent?AbortSignal.any([parent,deadline.signal]):deadline.signal;
  const expires=performance.now()+ms;
  const expire=()=>deadline.abort(new DOMException('image_analysis_timeout','TimeoutError'));
  const timer=setTimeout(expire,ms);
  const interrupted=Promise.withResolvers();
  const abort=()=>interrupted.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  try{
    const work=Promise.resolve().then(()=>{signal.throwIfAborted();return run(signal);});
    const result=await Promise.race([work,interrupted.promise]);
    if(performance.now()>=expires)expire();
    signal.throwIfAborted();
    return result;
  }catch(error){
    if(performance.now()>=expires)expire();
    signal.throwIfAborted();
    throw error;
  }finally{
    signal.removeEventListener('abort',abort);
    clearTimeout(timer);
  }
}

// Record only dates and monotonic durations. A dispatch callback identifies
// the model invocation boundary, not receipt of a request by a remote server.
export function imageAnalysisProgress(){
  const startedAt=Date.now(),start=performance.now();
  let stage='正在核对创作要求',requestStartedAt,requestStart,requestEnd;
  function timing(){
    const now=performance.now();
    return {startedAt,elapsedMs:Math.max(0,Math.round(now-start)),
      ...requestStartedAt!==undefined&&{requestStartedAt,requestElapsedMs:Math.max(0,Math.round((requestEnd??now)-requestStart))}};
  }
  return {
    update(value){stage=value;},
    request(){
      if(requestStart!==undefined||requestEnd!==undefined)return;
      requestStartedAt=Date.now();
      requestStart=performance.now();
      stage='正在等待模型返回方案';
    },
    endRequest(){requestEnd??=performance.now();},
    snapshot:()=>({stage,...timing()}),
    timing,
  };
}
