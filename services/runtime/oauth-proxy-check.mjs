/** Read-only discovery probe. The caller supplies an isolated, already routed Node process. */
const issuer='https://auth.openai.com';
const discovery=issuer+'/.well-known/openid-configuration';
const maxBytes=64*1024;
const failed=text=>({ok:false,text});

function validDiscovery(data){
  if(data?.issuer!==issuer)return false;
  // Match the endpoints checked by the bundled SIWC client. Never follow them.
  for(const key of ['authorization_endpoint','token_endpoint','jwks_uri','revocation_endpoint']){
    const value=data[key];
    if(key==='revocation_endpoint'&&value===undefined)continue;
    if(typeof value!=='string'||!/^https:\/\//i.test(value)||/[\s\\#]/.test(value))return false;
    const url=new URL(value);
    if(url.origin!==issuer||url.username||url.password)return false;
  }
  return true;
}

function httpFailure(status){
  if(!Number.isInteger(status)||status<100||status>599)return failed('未收到有效的 HTTP 状态。');
  const reason=status>=300&&status<400?'拒绝跟随重定向':
    status===407?'代理要求身份验证，请使用无需登录的代理':
    status===403?'访问被拒绝':status===429?'请求过于频繁，请稍后再试':
    status>=500?'服务或网关暂时不可用':'未取得授权服务配置';
  return failed('HTTP '+status+'，'+reason+'。');
}

function networkFailure(error){
  // Do not propagate arbitrary errors, proxy URLs, headers or response bodies into UI or logs.
  for(let depth=0;error&&depth<4;depth++,error=error.cause){
    const code=typeof error.code==='string'?error.code:'';
    if(error.name==='TimeoutError'||code==='ETIMEDOUT'||/^UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT$/.test(code))
      return failed('连接授权服务超时，请检查网络或代理设置。');
    if(code==='ENOTFOUND'||code==='EAI_AGAIN')return failed('DNS 解析失败，请检查网络或代理地址。');
    if(code==='ECONNREFUSED')return failed('连接被拒绝，请检查代理地址和端口。');
    if(code==='ECONNRESET'||code==='UND_ERR_SOCKET')return failed('连接意外中断，请检查网络或代理设置。');
    if(code==='ENETUNREACH'||code==='EHOSTUNREACH')return failed('网络不可达，请检查网络或代理设置。');
    if(/^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|EPROTO)/.test(code))
      return failed('TLS 连接或证书验证失败，请检查网络和代理证书。');
    // Undici reports a rejected CONNECT as a nested error, not a fetch Response.
    const proxyStatus=typeof error.message==='string'&&/^Proxy response \(([1-5]\d\d)\)/.exec(error.message);
    if(proxyStatus)return httpFailure(Number(proxyStatus[1]));
  }
  return failed('无法连接授权服务，请检查网络或代理设置。');
}

async function probe(fetchImpl,signal){
  const response=await fetchImpl(discovery,{
    method:'GET',redirect:'manual',credentials:'omit',cache:'no-store',headers:{accept:'application/json'},signal
  });
  let reader;
  const cancel=()=>{(reader??response.body)?.cancel().catch(()=>{});};
  try{
    if(signal.aborted||response.redirected||(response.url&&response.url!==discovery))
      return failed('未能确认授权服务来源。');
    if(response.status!==200)return httpFailure(response.status);
    const invalid=failed('HTTP 200，授权服务配置无效或来源不符。');
    const oversized=failed('HTTP 200，授权服务响应过大。');
    if(Number(response.headers.get('content-length'))>maxBytes)return oversized;
    if(!response.body)return invalid;
    // Content-Length may be absent or refer to compressed bytes.
    reader=response.body.getReader();
    signal.addEventListener('abort',cancel,{once:true});
    const bytes=new Uint8Array(maxBytes);
    let size=0;
    while(!signal.aborted){
      const {done,value}=await reader.read();
      if(done)break;
      if(size+value.byteLength>maxBytes)return oversized;
      bytes.set(value,size);size+=value.byteLength;
    }
    try{
      const body=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size));
      if(validDiscovery(JSON.parse(body)))return {ok:true,text:'HTTP 200，授权服务配置校验通过。'};
    }catch{}
    return invalid;
  }finally{
    signal.removeEventListener('abort',cancel);
    cancel();
  }
}

export async function checkAuthorizationRoute({fetchImpl=globalThis.fetch,timeoutMs=8000}={}){
  const controller=new AbortController();
  let timer;
  const deadline=new Promise(resolve=>{
    timer=setTimeout(()=>resolve(failed('连接授权服务超时，请检查网络或代理设置。')),timeoutMs);
  });
  try{
    return await Promise.race([probe(fetchImpl,controller.signal),deadline]);
  }catch(error){
    return networkFailure(error);
  }finally{
    clearTimeout(timer);
    controller.abort();
  }
}

// No URL, credentials, configuration path or flags are accepted over this wire.
if(import.meta.main){
  if(process.argv.length!==2)process.exitCode=2;
  else process.stdout.write(JSON.stringify(await checkAuthorizationRoute())+'\n');
}
