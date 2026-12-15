// Drive Google's local agy CLI. No OpenNova provider credentials cross this boundary.
import {spawn} from 'node:child_process';
import {accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {delimiter, isAbsolute, join} from 'node:path';
import {createRequire} from 'node:module';
import {StringDecoder} from 'node:string_decoder';
import {ANTIGRAVITY_MODEL} from './model.mjs';

const uuid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const maxOutput = 8 * 1024 * 1024;
const settings = {
  modelProvider:'', useG1Credits:false, toolPermission:'strict', allowNonWorkspaceAccess:false,
  enableTerminalSandbox:true, disableSlashCommands:true,
};

export function getAntigravityExecutable(env=process.env, home=homedir()) {
  // Finder-launched applications commonly lack the official install directory on PATH.
  const dirs = [join(home,'.local','bin'), ...(env.PATH ?? '').split(delimiter)];
  for (const dir of dirs.filter(isAbsolute)) {
    const path = join(dir,'agy');
    try {
      accessSync(path,constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* not installed in this directory */ }
  }
  return null;
}

function preferences(path) {
  try {
    const data = JSON.parse(readFileSync(path,'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw Error('antigravity_subscription_required');
  }
}

function checkPersonalSettings(home) {
  const cli = preferences(join(home,'.gemini','antigravity-cli','settings.json'));
  if (cli.useG1Credits !== undefined && cli.useG1Credits !== false) throw Error('antigravity_credits_enabled');
  const global = preferences(join(home,'.gemini','config','config.json'));
  if (cli.gcp || (cli.modelProvider !== undefined && cli.modelProvider !== '') || global.userSettings?.enableAdc) {
    throw Error('antigravity_subscription_required');
  }
  const admin = process.platform === 'darwin' ? '/Library/Application Support/Antigravity/admin_settings.json' : '/etc/antigravity/admin_settings.json';
  for (const path of [admin,join(home,'.antigravity','settings.json')]) {
    if (preferences(path).gateway?.enabled) throw Error('antigravity_subscription_required');
  }
}

function cliEnvironment(env,home) {
  // Preserve transport, locale and keyring discovery, without API keys, cloud
  // project/ADC selection, enterprise gateway overrides or profile redirects.
  const allowed = ['PATH','USER','LOGNAME','LANG','LC_ALL','LC_CTYPE','TMPDIR','TMP','TEMP',
    'DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY',
    'https_proxy','http_proxy','all_proxy','no_proxy','SSL_CERT_FILE','SSL_CERT_DIR'];
  return {...Object.fromEntries(allowed.filter(k=>env[k]).map(k=>[k,env[k]])),HOME:home};
}

// The headless quota command has no subscription-tier field. The official CLI
// exposes plan_tier to a statusLine command in its interactive UI, before any
// prompt. Read that single field through a session-only command in a private
// directory. Never capture the terminal, account address or cached credentials.
const harnessRequire=createRequire(new URL('../../engine/harness/packages/subprocess/subprocess-local/package.json',import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

async function checkSubscription(executable,{env,signal,timeoutMs}) {
  const dir=mkdtempSync(join(tmpdir(),'opennova-agy-'));
  const marker=join(dir,'tier');
  const inspect = `const fs=require("node:fs");
    const tier=JSON.parse(fs.readFileSync(0,"utf8")).plan_tier;
    if (typeof tier==="string" && tier.trim()) {
      fs.writeFileSync(process.argv[1],/^(?:Google AI )?Pro$/i.test(tier.trim())?"pro":"other");
    }`;
  const statusLine={type:'command',enabled:true,command:[process.execPath,'-e',inspect,marker].map(quote).join(' ')};
  try {
    const term=harnessRequire('node-pty').spawn(executable,['--settings',JSON.stringify({...settings,statusLine})],{
      cwd:dir,env:{...env,TERM:'xterm-256color'},name:'xterm-256color',cols:120,rows:32,
    });
    term.onData(()=>{});
    await new Promise((resolve,reject)=>{
      let outcome;
      const finish = error => {
        if (outcome!==undefined) return;
        outcome=error??null;
        try { process.kill(-term.pid,'SIGKILL'); } catch { try { term.kill('SIGKILL'); } catch {} }
      };
      const abort = () => finish(Error('cancelled'));
      const timeout=setTimeout(()=>finish(Error('antigravity_account_required')),Math.min(timeoutMs,20_000));
      const poll=setInterval(()=>{
        let tier;
        try { tier=readFileSync(marker,'utf8'); }
        catch (error) { if (error.code!=='ENOENT') finish(Error('antigravity_subscription_required')); return; }
        if (tier) finish(tier==='pro'?null:Error('antigravity_subscription_required'));
      },100);
      term.onExit(()=>{
        clearInterval(poll);
        clearTimeout(timeout);
        signal?.removeEventListener('abort',abort);
        if (outcome===null) resolve();
        else reject(outcome??Error('antigravity_account_required'));
      });
      signal?.addEventListener('abort',abort,{once:true});
      if (signal?.aborted) abort();
    });
  } catch (error) {
    if (['antigravity_subscription_required','antigravity_account_required','cancelled'].includes(error.message)) throw error;
    throw Error('antigravity_cli_failed');
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}

function classifyFailure(message) {
  if (/location is not (?:supported|eligible)|unsupported (?:location|region)/i.test(message)) return 'antigravity_location_unsupported';
  if (/authenticat(?:ion required|e first)|not (?:logged|signed) in|please (?:log|sign) in|no (?:cached )?credentials/i.test(message)) return 'antigravity_account_required';
  if (/quota.{0,60}(?:exhaust|limit|exceed)|resource.exhausted/i.test(message)) return 'antigravity_quota_exhausted';
  return 'antigravity_cli_failed';
}

const permissionNotice = /permission that headless mode cannot prompt for, so it was auto-denied|Print mode: soft-denying tool confirmation/i;

// Only a completed assistant step after this input can stand in for a blank
// success envelope. A later tool or other work makes earlier text narration.
function finalStepText() {
  let turn, lastIndex=-1, answer;
  return {
    update(step) {
      if (!step || !uuid.test(step.conversation_id) || !Number.isSafeInteger(step.step_index) || step.step_index < 0) {
        turn=answer=undefined;
        return;
      }
      if (step.step_type==='user_input') {
        turn=step.conversation_id;
        lastIndex=step.step_index;
        answer=undefined;
        return;
      }
      if (step.conversation_id!==turn || step.step_index<lastIndex) {
        turn=answer=undefined;
        return;
      }
      lastIndex=step.step_index;
      if (step.step_type==='checkpoint') return;
      if (step.step_type!=='agent_response' || !['ACTIVE','DONE'].includes(step.state) ||
          step.tool_info || step.subagent_info || (step.text_delta!=null && typeof step.text_delta!=='string')) {
        answer=undefined;
        return;
      }
      if (answer?.index!==lastIndex) answer={index:lastIndex,text:'',done:false};
      answer.text+=step.text_delta??'';
      answer.done=step.state==='DONE';
    },
    get(id) { return id===turn && answer?.done ? answer.text : ''; },
  };
}

// Read NDJSON incrementally. Only the terminal answer and coarse progress leave the runner.
function invoke(executable,args,{cwd,env,signal,timeoutMs,input,onLine,taskGroupManaged}) {
  signal?.throwIfAborted();
  return new Promise((resolve,reject) => {
    const child = spawn(executable,args,{cwd,env,detached:!taskGroupManaged,stdio:['pipe','pipe','pipe']});
    const decoder = new StringDecoder('utf8');
    let partial='',stderr='',size=0,failure,toolDenied=false;
    const stop = error => {
      if (failure) return;
      failure = error;
      try { if (child.pid) process.kill(taskGroupManaged ? child.pid : -child.pid,'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };
    const abort = () => stop(Error('cancelled'));
    const timeout = setTimeout(()=>stop(Error('antigravity_timeout')),timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    if (signal?.aborted) abort();
    child.stdout.on('data', chunk=>{
      if (failure) return;
      size += chunk.length;
      if (size > maxOutput) return stop(Error('response_too_large'));
      const lines = (partial+decoder.write(chunk)).split('\n');
      partial = lines.pop();
      try { for (const line of lines) if (line.trim()) onLine(line); }
      catch (error) { stop(error); }
    });
    child.stderr.on('data',chunk=>{
      // A diagnostic may contain file contents, commands or account identifiers.
      const recent = stderr + chunk.toString('utf8');
      toolDenied ||= permissionNotice.test(recent);
      stderr = recent.slice(-8192);
    });
    child.on('error',error=>stop(Error(error.code === 'ENOENT' ? 'antigravity_cli_missing' : 'antigravity_cli_failed')));
    child.stdin.on('error',error=>{ if (error.code !== 'EPIPE') stop(Error('antigravity_cli_failed')); });
    child.once('close',code=>{
      clearTimeout(timeout);
      signal?.removeEventListener('abort',abort);
      try {
        if (failure) throw failure;
        partial += decoder.end();
        if (partial.trim()) onLine(partial);
        resolve({code,toolDenied,failureCode:classifyFailure(stderr)});
      } catch (error) { reject(error); }
    });
    child.stdin.end(input);
  });
}

export async function runAntigravityTask({prompt,cwd,signal,conversationId,onProgress,taskGroupManaged=false}, {
  env=process.env,home=homedir(),executable=getAntigravityExecutable(env,home),timeoutMs=300_000,verifySubscription=checkSubscription,
}={}) {
  if (signal?.aborted) throw Error('cancelled');
  if (!executable) throw Error('antigravity_cli_missing');
  if (!isAbsolute(cwd ?? '') || typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 1024*1024 ||
      (conversationId != null && !uuid.test(conversationId))) throw Error('antigravity_invalid_request');
  checkPersonalSettings(home);
  const options = {cwd,env:cliEnvironment(env,home),signal,timeoutMs,taskGroupManaged};
  await verifySubscription(executable,options);
  if (signal?.aborted) throw Error('cancelled');
  checkPersonalSettings(home);
  const args = ['--model',ANTIGRAVITY_MODEL,'--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
    '--sandbox','--settings',JSON.stringify(settings)];
  if (conversationId) args.push('--conversation',conversationId);
  let result, progressChars=0;
  const streamed=finalStepText();
  const input = JSON.stringify({event:'user',message:{content:prompt}})+'\n';
  const exit=await invoke(executable,args,{...options,input,onLine(line) {
    let event;
    try { event=JSON.parse(line); } catch { throw Error('antigravity_invalid_response'); }
    if (!event || typeof event !== 'object' || typeof event.event !== 'string') throw Error('antigravity_invalid_response');
    if (result) throw Error('antigravity_invalid_response');
    if (event.event === 'step_update') {
      streamed.update(event.step_update);
      const delta = event.step_update?.text_delta;
      progressChars += typeof delta === 'string' ? Math.max(1,delta.length) : 1;
      onProgress?.({type:'model-progress',progressChars});
    }
    if (event.event !== 'result') return;
    if (!event.result || typeof event.result.status!=='string') throw Error('antigravity_invalid_response');
    result=event.result;
  }});
  const denied=exit.toolDenied || (Array.isArray(result?.denied_actions) && result.denied_actions.some(
    entry=>typeof entry?.action==='string' && entry.action.length>0));
  if (result?.finished_reason==='print_timeout') throw Error('antigravity_timeout');
  if (result?.finished_reason==='interrupted' || ['CANCELED','INTERRUPTED'].includes(result?.status)) throw Error('cancelled');
  if (exit.code!==0 || result?.finished_reason || result?.error || (result && result.status!=='SUCCESS')) {
    const failure=classifyFailure(String(result?.error??''));
    if (failure!=='antigravity_cli_failed') throw Error(failure);
    if (exit.failureCode!=='antigravity_cli_failed') throw Error(exit.failureCode);
    throw Error(denied?'antigravity_tool_approval_required':'antigravity_cli_failed');
  }
  if (!result) throw Error(denied?'antigravity_tool_approval_required':'antigravity_invalid_response');
  if (!uuid.test(result.conversation_id) || (conversationId && result.conversation_id!==conversationId) ||
      typeof result.response!=='string') throw Error('antigravity_invalid_response');
  let text=result.response;
  if (!text.trim()) {
    if (denied) throw Error('antigravity_tool_approval_required');
    text=streamed.get(result.conversation_id);
    if (!text.trim()) throw Error('antigravity_empty_response');
  }
  return {text,conversationId:result.conversation_id};
}
