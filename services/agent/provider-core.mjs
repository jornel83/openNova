/** Text-only first-demo adapter. Unsupported capabilities fail rather than disappear. */
import {NOVA_MODEL,NOVA_REASONING} from './model.mjs';
import {createResponseMonitor} from './model-response-error.mjs';
import {textOf} from './responses-protocol.mjs';
export function projectRequest(options, selectedModel=NOVA_MODEL) {
  if (options.model !== NOVA_MODEL) throw new Error('unsupported_model');
  if (options.tools?.length) throw new Error('voice_demo_tools_disabled');
  const input = options.messages.map(message => {
    if (!['system', 'user', 'assistant'].includes(message.role)) throw new Error('unsupported_role');
    return {role: message.role === 'system' ? 'developer' : message.role,
      content: textOf(message.content,message.role)};
  });
  return {model:selectedModel, ...(selectedModel===NOVA_MODEL ? {reasoning:NOVA_REASONING} : {}), input, ...(options.system ? {instructions: options.system} : {})};
}

/** Bridge callback deltas into a bounded stream; only a completed response commits. */
export async function* responseChunks(client, options, selectedModel=NOVA_MODEL, onPreview) {
  const request = projectRequest(options,selectedModel);
  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  const queue = [];
  let wake, done = false, failure, result, characters = 0;
  const observe = onPreview && options.purpose !== 'compaction' ? event => onPreview({...event,at:Date.now()}) : undefined;
  const monitor = createResponseMonitor(observe);
  observe?.({type:'start'});
  const completion = client.streamResponse({...request, signal, onTransport:monitor.onTransport, onDelta(text) {
    characters += text.length;
    if (characters > 16000) { abort.abort(); throw new Error('response_too_large'); }
    queue.push(text); wake?.();
  }}).then(value => { result = value; }, error => {
    failure = monitor.failure(error);
  }).finally(() => { done = true; wake?.(); });
  try {
    yield {type: 'block-start', index: 0, blockType: 'text'};
    let text = '';
    while (!done || queue.length) {
      if (!queue.length) { await new Promise(resolve => { wake = resolve; }); wake = undefined; continue; }
      const delta = queue.shift(); text += delta;
      yield {type: 'text-delta', index: 0, text: delta};
    }
    if (failure) throw failure;
    signal.throwIfAborted();
    if (!text.trim() || result?.text !== text) throw new Error('incomplete_model_response');
    yield {type: 'block-end', index: 0, block: {type: 'text', text}};
    observe?.({type:'model-completed'});
    yield {type: 'finish', reason: {kind: 'stop'}};
  } finally {
    abort.abort();
    await completion;
  }
}
