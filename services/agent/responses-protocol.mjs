/** Stateless Responses projection. Only completed output is executable by Harness. */
import {visionUserContent} from './chat-vision.mjs';
import {NOVA_MODEL,NOVA_REASONING} from './model.mjs';
import {createResponseMonitor} from './model-response-error.mjs';
import {createResponsePreview} from './response-preview.mjs';
import {assertSupportedTools} from './tool-diagnostic.mjs';
const FORMAT='opennova-responses-v1';
const DEFAULT_TOOLS=['web_search','web_fetch'];
export const textOf=(content,role) => {
  if (!Array.isArray(content) || content.some(b=>b.type!=='text')) throw Error('unsupported_content');
  // Harness logs separate system sections and replacement notices without separators.
  return content.map(b=>b.text).join(role==='system'?'\n\n':'');
};
export function toolCallBlock(item, allowed) {
  if (!item.call_id || typeof item.call_id!=='string' || !allowed.has(item.name) ||
      (item.namespace && item.namespace!=='opennova') || typeof item.arguments!=='string') throw Error('invalid_tool_call');
  let args;try {args=JSON.parse(item.arguments);} catch {throw Error('invalid_tool_arguments');}
  if (!args || Array.isArray(args) || typeof args!=='object') throw Error('invalid_tool_arguments');
  return {type:'tool-call',id:item.call_id,name:item.name,arguments:item.arguments};
}
export function projectToolRequest(options, allowedTools=DEFAULT_TOOLS, selectedModel=NOVA_MODEL) {
  if (options.model!==NOVA_MODEL) throw Error('unsupported_model');
  const allowed=new Set(allowedTools);
  assertSupportedTools(options.tools??[],allowed);
  const tools=(options.tools??[]).map(({name,description,parameters})=>({type:'function',name,description,parameters,strict:false}));
  // Historical tool exchanges must stay paired after disabling desktop tools.
  const replayTools = new Set([...allowed, 'computer_use']);
  const input=[];
  for (const m of options.messages) {
    if (m.role==='tool') {
      if (!m.toolCallId) throw Error('invalid_tool_result');
      input.push({type:'function_call_output',call_id:m.toolCallId,output:textOf(m.content)});
    } else if (m.role==='assistant') {
      const replay=m.source?.replayState;
      if (replay?.response?.format===FORMAT && (replay.response.model ?? NOVA_MODEL)===selectedModel) {
        if (replay.blocks?.length!==m.content.length) throw Error('invalid_replay');
        for (const b of replay.blocks) {
          if (!Array.isArray(b?.items)) throw Error('invalid_replay');
          input.push(...b.items);
        }
      } else {
        for (const b of m.content) {
          if (b.type==='text') input.push({role:'assistant',content:b.text});
          else if (b.type==='tool-call') {
            const item={type:'function_call',call_id:b.id,name:b.name,namespace:'opennova',arguments:b.arguments};
            toolCallBlock(item,replayTools);input.push(item);
          } else throw Error('unsupported_content');
        }
      }
    } else if (['system','developer','user'].includes(m.role)) {
      input.push({role:m.role==='system'?'developer':m.role,content:(m.role==='user'&&visionUserContent(m.content,'responses'))||textOf(m.content,m.role)});
    } else throw Error('unsupported_role');
  }
  return {model:selectedModel,...(selectedModel===NOVA_MODEL?{reasoning:NOVA_REASONING}:{}),input,...(options.system?{instructions:options.system}:{}),
    ...(tools.length&&options.purpose!=='compaction'?{tools:[{type:'namespace',name:'opennova',description:'OpenNova tools',tools}]}:{})};
}
export async function* responseToolChunks(client, options, allowedTools=DEFAULT_TOOLS, onPreview, previewOptions, selectedModel=NOVA_MODEL) {
  const request=projectToolRequest(options,allowedTools,selectedModel);
  const preview=onPreview&&options.purpose!=='compaction'?createResponsePreview(onPreview,previewOptions):undefined;
  const monitor=createResponseMonitor(preview?event=>onPreview({...event,at:Date.now()}):undefined);
  try {
  let result;
  try { result=await client.streamItems({...request,signal:options.signal,onTransport:monitor.onTransport,
    ...(preview?{onEvent:event=>preview.event(event)}:{})}); }
  catch(error) {
    throw monitor.failure(error);
  }
  options.signal?.throwIfAborted();
  if (!Array.isArray(result?.output)) throw Error('incomplete_model_response');
  const allowed=new Set(options.purpose==='compaction'?[]:(options.tools??[]).map(t=>t.name));
  const blocks=[], replay=[], ids=new Set();let pending=[], characters=0;
  for (const item of result.output) {
    if (item.type==='reasoning') {pending.push(item);continue;}
    let block;
    if (item.type==='function_call') {
      block=toolCallBlock(item,allowed);
      if (ids.has(block.id)) throw Error('duplicate_tool_call');
      ids.add(block.id);
    } else if (item.type==='message' && item.role==='assistant' && item.status==='completed') {
      if (item.content.some(c=>!['output_text','refusal'].includes(c.type))) throw Error('unsupported_model_content');
      const text=item.content.map(c=>c.text??c.refusal).join('');
      characters+=text.length;if(characters>16000)throw Error('response_too_large');
      block={type:'text',text};
    } else throw Error('unsupported_model_output');
    blocks.push(block);replay.push({items:[...pending,item]});pending=[];
  }
  if (!ids.size && !blocks.some(block=>block.text.trim())) throw Error('incomplete_model_response');
  if (pending.length) replay.at(-1).items.push(...pending);
  preview?.settle(result.output);
  yield* blockChunks(blocks);
  yield {type:'finish',reason:{kind:ids.size?'tool-calls':'stop'},replayState:{response:{format:FORMAT,model:selectedModel},blocks:replay}};
  } finally { preview?.abandon(options.signal?.aborted?'cancelled':'response_interrupted'); }
}

export function* blockChunks(blocks) {
  for (const [index,block] of blocks.entries()) {
    yield {type:'block-start',index,blockType:block.type};
    if(block.type==='text')yield {type:'text-delta',index,text:block.text};
    else yield {type:'tool-call-delta',index,id:block.id,name:block.name,argumentsDelta:block.arguments};
    yield {type:'block-end',index,block};
  }
}
