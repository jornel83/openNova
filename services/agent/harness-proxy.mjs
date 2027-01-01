/** One reversible transport policy per packaged Harness process. */
import {readFileSync,watchFile,unwatchFile} from 'node:fs';
import {setGlobalProxyFromEnv} from 'node:http';
import {BlockList,isIPv4} from 'node:net';
import {getGlobalDispatcher,setGlobalDispatcher} from 'undici';
import {installProxyFromEnvironment} from '../../engine/harness/packages/util/http-proxy/lib/index.js';
import {clearProxyEnvironment} from './settings.mjs';

// Node's HTTP agents understand IPv4 ranges in NO_PROXY. Neither fetch nor
// Harness does. Route only matching literal addresses to the direct dispatcher,
// without resolving domains locally or changing any web tool's DNS checks.
function bypassRanges(noProxy,direct) {
  const ranges=new BlockList();
  for (const entry of (noProxy || '').split(',')) {
    const pair=entry.trim().split('-');
    if (pair.length===2 && pair.every(isIPv4)) ranges.addRange(pair[0],pair[1]);
  }
  if (!ranges.rules.length) return;
  const routed=getGlobalDispatcher().compose(dispatch=>(options,handler)=>{
    const host=new URL(options.origin).hostname;
    return isIPv4(host) && ranges.check(host) ? direct.dispatch(options,handler) : dispatch(options,handler);
  });
  setGlobalDispatcher(routed);
}

export function startProxyRuntime({config,resolveProxy,interval=2500}) {
  const direct=getGlobalDispatcher();
  let applied,restoreNode,disposeHarness,pending;
  function release() {
    // Harness synchronously unpublishes its routes and child environment before
    // gracefully draining the retired dispatcher. Never wait for an old stream
    // to finish before publishing its replacement, or destroy it to speed up a switch.
    const draining=disposeHarness?.();
    restoreNode?.();
    disposeHarness=restoreNode=applied=undefined;
    clearProxyEnvironment(process.env);
    return draining;
  }
  async function update() {
    let result;
    try { result=resolveProxy(JSON.parse(readFileSync(config,'utf8'))); }
    catch (error) {
      // A missing new config uses the launcher's default. A malformed file
      // must not prevent local startup or let sign-in fall back to direct.
      result=error.code==='ENOENT' ? resolveProxy({}) : {warning:true};
    }
    const {env:next={},warning}=result;
    const signature=JSON.stringify([next,!!warning]);
    if (signature===applied) return !warning;
    release()?.catch(()=>{});
    Object.assign(process.env,next);
    if (warning) {
      // SIWC exchanges tokens at the issuer, but an existing token skips
      // that step and goes straight to the models / Responses host. Also
      // guard requests prepared before the change, without aborting streams.
      setGlobalDispatcher(direct.compose(dispatch=>(options,handler)=>{
        const host=new URL(options.origin).hostname.replace(/\.$/,'');
        if (host==='auth.openai.com' || host==='api.openai.com') throw Error('proxy_configuration_unavailable');
        return dispatch(options,handler);
      }));
      restoreNode=()=>setGlobalDispatcher(direct);
    } else if (next.HTTP_PROXY || next.HTTPS_PROXY) {
      // Keep the HTTP-only fallback consistent with fetch and Harness. Never
      // replace distinct system HTTP/HTTPS routes with the manual proxy.
      restoreNode=setGlobalProxyFromEnv({...next,HTTPS_PROXY:next.HTTPS_PROXY || next.HTTP_PROXY});
      disposeHarness=await installProxyFromEnvironment({
        get:name=>next[name] ? {value:next[name]} : undefined,
      },()=>{});
      bypassRanges(next.NO_PROXY,direct);
    }
    applied=signature;
    return !warning;
  }
  function refresh() {
    return pending ??= update().finally(()=>{pending=undefined;});
  }
  // Settings are atomically renamed. Watch the path, not a specific inode.
  // Keep polling independently since macOS proxy changes don't touch this file.
  const reload=()=>refresh().catch(()=>{});
  watchFile(config,{persistent:false,interval:250},reload);
  const timer=setInterval(reload,interval);
  timer.unref();
  return {refresh,async close() {
    clearInterval(timer);
    unwatchFile(config,reload);
    try { await pending; } finally { await release(); }
  }};
}

let runtime;
export async function refreshProxy() {
  if (!runtime) {
    const {resolveProxy,proxyEnvironment}=await import('../runtime/network-proxy.mjs');
    runtime ??= startProxyRuntime({config:process.env.OPENNOVA_CONFIG,
      resolveProxy:resolveProxy ?? (settings=>({env:proxyEnvironment(settings)}))});
  }
  return runtime.refresh();
}
