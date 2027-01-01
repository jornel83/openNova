/** Workbench transport for OpenAI-compatible model APIs, including Vertex AI. */
import {visionUserContent} from './chat-vision.mjs';
import {modelCapabilities} from './model-capabilities.mjs';
import {deepSeekReplay} from './deepseek-replay.mjs';
import {createRequire} from 'node:module';
import {hasExternalAddress,networkUnavailable} from './network-outage.mjs';
import {join} from 'node:path';
import {ROOT} from '../runtime/sources.mjs';
import {textOf,toolCallBlock,blockChunks} from './responses-protocol.mjs';
import {getGoogleModelAccess} from './google-oauth.mjs';
import {isGoogleNeon} from './model.mjs';
import {MODEL_RETRY_POLICY} from './model-retry.mjs';
import {assertSupportedTools} from './tool-diagnostic.mjs';

const sdk = createRequire(join(ROOT,'engine/siwc/packages/local/package.json'));
const FORMAT = 'opennova-chat-completions-v1';
const FIRST_RESPONSE_MS = 300_000;
const MODEL_IDLE_MS = 180_000;
const signatureOf = call => call?.extra_content?.google?.thought_signature;
const googleExtra = signature => ({google:{thought_signature:signature}});
const temporaryNetworkCodes = new Set(['ECONNRESET','EPIPE','EAI_AGAIN','ETIMEDOUT','UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT']);
const filteredReasons = new Set(['content_filter','safety','recitation','blocklist','prohibited_content','spii',
  'image_safety','image_prohibited_content','image_recitation']);

function temporaryNetworkError(error) {
  return temporaryNetworkCodes.has(error?.code) || temporaryNetworkCodes.has(error?.cause?.code);
}

function retryAfterMs(header) {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Number(header) * 1000));
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) return undefined;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(1, date - Date.now()) : undefined;
}

async function rateLimitCode(response, retryAfter) {
  // A 429 may mean either rate limiting or exhausted credit. Inspect only structured
  // codes in a short body; no error body, provider message or request text is retained.
  const reader = response.body?.getReader();
  if (!reader) return retryAfter ? 'model_rate_limited' : 'model_endpoint_rejected';
  const timer = setTimeout(() => { void reader.cancel().catch(()=>{}); }, 1000);
  let size = 0;
  const parts = [];
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16_384) return 'model_endpoint_rejected';
      parts.push(value);
    }
    if (size) {
      const {error} = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const codes = [error?.code,error?.type];
      if (codes.some(code=>['insufficient_quota','billing_hard_limit_reached','billing_not_active'].includes(code))) return 'model_quota_exhausted';
      if (codes.includes('rate_limit_exceeded')) return 'model_rate_limited';
    }
  } catch { /* Some gateways send plain text or no body. Use their header if provided. */ }
  finally {
    clearTimeout(timer);
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
  return retryAfter ? 'model_rate_limited' : 'model_endpoint_rejected';
}

class ChoiceError extends Error {}

function messagesFor(options, provider, thinkingTools, history) {
  const messages = options.system ? [{role:'system', content:options.system}] : [];
  for (const msg of options.messages) {
    if (msg.role === 'assistant') {
      const replay = msg.source?.replayState;
      const own = replay?.response?.format === FORMAT && replay.response.model === provider.model &&
        replay.response.baseUrl === provider.baseUrl;
      const calls = [];
      let content = '';
      for (const [i, block] of msg.content.entries()) {
        if (block.type === 'text') { content += block.text; continue; }
        if (block.type !== 'tool-call') throw Error('unsupported_content');
        const call = {id:block.id, type:'function', function:{name:block.name, arguments:block.arguments}};
        if (provider.id === 'google') {
          // Vertex accepts the documented migration marker for imported tool history.
          const signature = own ? replay.blocks?.[i]?.signature : 'skip_thought_signature_validator';
          if (signature) call.extra_content = googleExtra(signature);
        }
        calls.push(call);
      }
      // DeepSeek requires the field on every assistant message when tools
      // are offered, including plain answers and imported pre-thinking turns.
      messages.push({role:'assistant', content:content || null, ...(calls.length ? {tool_calls:calls} : {}),
        ...(thinkingTools ? {reasoning_content:history?.read(msg) ?? ''} : {})});
    } else if (msg.role === 'tool') {
      if (!msg.toolCallId) throw Error('invalid_tool_result');
      messages.push({role:'tool', tool_call_id:msg.toolCallId, content:textOf(msg.content)});
    } else if (['user','system','developer'].includes(msg.role)) {
      const images = msg.role === 'user' && visionUserContent(msg.content,'chat');
      if (images && !modelCapabilities(provider).vision) throw Error('chat_image_model_unsupported');
      messages.push({role:msg.role === 'developer' ? 'system' : msg.role, content:images || textOf(msg.content,msg.role)});
    } else throw Error('unsupported_role');
  }
  return messages;
}

async function readChoice(response, controller, preview, onProgress, maxResponseChars=16000, capture=false) {
  if (!response.body) throw new ChoiceError('model_stream_interrupted');
  if (/^(?:application\/json|text\/html)\b/i.test(response.headers.get('content-type') || '')) throw new ChoiceError('invalid_stream');
  const {Stream} = sdk('openai/streaming');
  const calls = new Map();
  let content = '', privateText = '', finish, total = 0, progressChars = 0;
  for await (const event of Stream.fromSSEResponse(response, controller)) {
    total += JSON.stringify(event).length;
    if (total > 2_000_000) throw new ChoiceError('response_too_large');
    if (!Array.isArray(event?.choices)) throw new ChoiceError('invalid_stream');
    const choice = event.choices?.[0];
    if (!choice) continue;
    if (choice.index !== 0) throw new ChoiceError('invalid_stream');
    if (choice.finish_reason != null) {
      if (typeof choice.finish_reason !== 'string') throw new ChoiceError('invalid_stream');
      finish = choice.finish_reason.toLowerCase();
    }
    const delta = choice.delta ?? {};
    if (delta.function_call || delta.audio) throw new ChoiceError('unsupported_model_output');
    const value = delta.content ?? delta.refusal;
    if (value != null && typeof value !== 'string') throw new ChoiceError('unsupported_model_content');
    // Some providers stream reasoning or function arguments before any answer text.
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (capture && delta.reasoning_content != null) {
      if (typeof delta.reasoning_content !== 'string') throw new ChoiceError('invalid_stream');
      privateText += delta.reasoning_content;
    }
    let nonTextChars = typeof reasoning === 'string' ? reasoning.length : 0;
    if (value) {
      content += value;
      if (content.length > maxResponseChars) throw new ChoiceError('response_too_large');
      preview?.({type:'model-text',outputChars:content.length});
    }
    for (const update of delta.tool_calls ?? []) {
      const {index} = update;
      if (!Number.isSafeInteger(index) || index < 0 || index >= 128 ||
          (update.type !== undefined && update.type !== 'function')) throw new ChoiceError('invalid_tool_call');
      const call = calls.get(index) ?? {name:'',arguments:''};
      if (update.id && call.call_id && update.id !== call.call_id ||
          update.function?.name != null && typeof update.function.name !== 'string' ||
          update.function?.arguments != null && typeof update.function.arguments !== 'string')
        throw new ChoiceError('invalid_tool_call');
      call.call_id = update.id || call.call_id;
      call.name += update.function?.name ?? '';
      call.arguments += update.function?.arguments ?? '';
      nonTextChars += (update.function?.name?.length ?? 0) + (update.function?.arguments?.length ?? 0);
      if (signatureOf(update)) call.signature = signatureOf(update);
      calls.set(index,call);
    }
    if (nonTextChars > 0) {
      progressChars += nonTextChars;
      preview?.({type:'model-progress',progressChars});
    }
    if (value || nonTextChars > 0) onProgress();
    // The choice is complete. Usage and the optional SSE sentinel carry no more output.
    if (finish) break;
  }
  if (!finish) throw new ChoiceError('model_stream_interrupted');
  if (finish === 'length' || finish === 'max_tokens') return {kind:'max-tokens',content:'',calls:[]};
  if (filteredReasons.has(finish)) throw new ChoiceError('model_content_filtered');
  if (finish === 'malformed_function_call' || (finish === 'tool_calls' && !calls.size)) throw new ChoiceError('invalid_tool_call');
  if (!['stop','tool_calls'].includes(finish)) throw new ChoiceError('unsupported_model_output');
  return {kind:calls.size ? 'tool-calls' : 'stop',content,privateText,
    calls:Array.from(calls).sort(([a],[b]) => a-b).map(([,call]) => call)};
}

export async function* chatCompletionChunks(selected, options, config, onPreview, {fetchImpl=fetch,googleAccess=getGoogleModelAccess,hasAddress=hasExternalAddress}={}) {
  if (selected.id === 'antigravity') throw Error('antigravity_host_tools_unsupported');
  const exposed=options.purpose==='compaction'?[]:options.tools??[];
  assertSupportedTools(exposed,new Set(config.allowedTools));
  const tools=exposed.map(({name,description,parameters})=>({type:'function',function:{name,description,parameters}}));
  const preview = onPreview && options.purpose !== 'compaction' ? event => onPreview({...event,at:Date.now()}) : undefined;
  const controller = new AbortController();
  const idle = new AbortController();
  const signal = AbortSignal.any([controller.signal,idle.signal,...(options.signal ? [options.signal] : [])]);
  let response;
  let timer;
  let progressed = false;
  function recordProgress() {
    progressed = true;
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), MODEL_IDLE_MS);
    timer.unref();
  }
  try {
    preview?.({type:'start'});
    let provider = selected;
    if (provider.id === 'google') {
      const {accessToken,baseUrl} = await googleAccess(config.modelProviderHome,{signal});
      provider = {...provider,apiKey:accessToken,baseUrl};
    }
    const thinking = provider.thinking === true && modelCapabilities(provider).thinking;
    const thinkingTools = thinking && tools.length > 0;
    const history = thinkingTools ? deepSeekReplay(provider,options,config) : undefined;
    const body = {model:provider.model, messages:messagesFor(options,provider,thinkingTools,history), stream:true};
    if (provider.id === 'google' && options.reasoningEffort) body.reasoning_effort = options.reasoningEffort;
    if (options.outputRecovery === 'short' && options.purpose === undefined) {
      const instruction = '上一次模型输出达到长度上限。请用简短的回答完成当前要求，先给结论和关键依据。沿用本轮已取得的资料；仍缺证据时说明缺项，确需工具时只提交完整的必要调用。';
      const first = body.messages[0];
      if (first?.role === 'system') first.content += '\n\n' + instruction;
      else body.messages.unshift({role:'system',content:instruction});
      if (isGoogleNeon(provider) && !options.reasoningEffort) body.reasoning_effort = 'low';
    }
    if (tools.length) body.tools = tools;
    if (options.maxTokens) body[provider.id === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = options.maxTokens;
    if (provider.id === 'deepseek') body.thinking = {type:thinking?'enabled':'disabled'};
    // In particular, a cancelled OAuth refresh must not start a late request.
    signal.throwIfAborted();
    try {
      preview?.({type:'request-dispatched'});
      timer = setTimeout(() => idle.abort(), FIRST_RESPONSE_MS);
      timer.unref();
      response = await fetchImpl(provider.baseUrl + '/chat/completions', {
        method:'POST', headers:{'Content-Type':'application/json',Accept:'text/event-stream',Authorization:'Bearer '+provider.apiKey},
        body:JSON.stringify(body), redirect:'error', signal,
      });
    } catch (error) {
      if (networkUnavailable(error,hasAddress)) throw Error('model_network_unavailable');
      if ((error?.cause?.code ?? error?.code) === 'UND_ERR_HEADERS_TIMEOUT') throw Error('model_first_response_timeout');
      throw Error(temporaryNetworkError(error) ? 'model_connection_interrupted' : 'model_endpoint_unreachable');
    }
    preview?.({type:'response-headers'});
    if (!response.ok) {
      const retryAfter = retryAfterMs(response.headers.get('retry-after'));
      const includesImages = body.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
      let code = 'model_endpoint_rejected';
      if (response.status === 408 || response.status === 504) code = 'model_endpoint_timeout';
      if ([500,502].includes(response.status)) code = 'model_temporarily_overloaded';
      if (response.status === 429) code = await rateLimitCode(response,retryAfter);
      else await response.body?.cancel();
      if (provider.id === 'google' && response.status === 401) code = 'google_authorization_required';
      if (includesImages && [400,413,415,422].includes(response.status)) code = 'chat_image_request_rejected';
      const mayRetry = response.status === 503 || MODEL_RETRY_POLICY.retryableCodes.includes(code);
      throw Object.assign(Error(code), {status:response.status,...(mayRetry && retryAfter ? {providerRetryAfterMs:retryAfter} : {})});
    }
    let result;
    try { result = await readChoice(response,controller,preview,recordProgress,config.maxResponseChars,!!history); }
    catch (error) {
      if (error instanceof ChoiceError) throw error;
      if ((error?.cause?.code ?? error?.code) === 'UND_ERR_BODY_TIMEOUT') throw Error(progressed?'model_stream_idle_timeout':'model_first_response_timeout');
      if (temporaryNetworkError(error) || networkUnavailable(error,hasAddress)) throw Error('model_stream_interrupted');
      if (error instanceof SyntaxError || error instanceof TypeError) throw Error('invalid_stream');
      throw Error('model_endpoint_stream_failed');
    }
    options.signal?.throwIfAborted();
    idle.signal.throwIfAborted();
    if (result.kind === 'max-tokens' || (result.kind === 'stop' && !result.content.trim())) {
      // Handoff note writers use the native finish to request a shorter or replacement note.
      if (options.purpose === 'compaction') {
        yield {type:'finish',reason:{kind:result.kind}};
        return;
      }
      if (result.kind === 'max-tokens') {
        throw Error(options.outputRecovery === 'eligible' ? 'model_output_recovery_requested' : 'model_output_limit');
      }
      throw Error('model_empty_response');
    }
    const offered = new Set(tools.map(tool => tool.function.name));
    const blocks = [], replay = [], ids = new Set();
    if (result.content) { blocks.push({type:'text',text:result.content}); replay.push({}); }
    for (const call of result.calls) {
      const block = toolCallBlock(call,offered);
      if (ids.has(block.id)) throw Error('duplicate_tool_call');
      ids.add(block.id);
      blocks.push(block);
      replay.push(provider.id === 'google' && call.signature ? {signature:call.signature} : {});
    }
    const replayState = provider.id === 'google' && ids.size
      ? {response:{format:FORMAT,model:provider.model,baseUrl:provider.baseUrl},blocks:replay}
      : history?.save(blocks,result.privateText);
    // Chat Completions has no final-answer phase; a text prefix can still be followed by tool calls.
    preview?.({type:'model-completed'});
    for (const chunk of blockChunks(blocks)) {
      options.signal?.throwIfAborted();
      yield chunk;
    }
    options.signal?.throwIfAborted();
    yield {type:'finish',reason:{kind:result.kind},...(replayState ? {replayState} : {})};
  } catch (error) {
    if (options.signal?.aborted) throw Error('cancelled');
    let failure = error;
    if (idle.signal.aborted) failure = Error(progressed ? 'model_stream_idle_timeout' : 'model_first_response_timeout');
    else if (!response && networkUnavailable(error,hasAddress)) failure = Error('model_network_unavailable'); // OAuth refresh
    if (response) failure.requestId = response.headers.get('x-request-id') ?? undefined;
    throw failure;
  } finally {
    clearTimeout(timer);
    controller.abort();
    preview?.({type:'request-ended'});
  }
}
