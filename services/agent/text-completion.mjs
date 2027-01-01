import {createClient} from './chatgpt.mjs';
import {refreshHarnessProxy} from './settings.mjs';
import {chatCompletionChunks} from './chat-completions.mjs';
import {safeError} from './errors.mjs';
import {NOVA_MODEL} from './model.mjs';
import {responseChunks} from './provider-core.mjs';
import {observeModelRequest} from './model-response-error.mjs';

// One isolated text request. Only the host chooses the provider and credentials.
export function createTextCompletion({getProvider,modelProviderHome,clientFactory=createClient,transportOptions}={}){
  if(typeof getProvider!=='function'||typeof clientFactory!=='function')throw safeError(Error('invalid_agent_configuration'));
  return async function complete({system,text,signal,onModelRequest}={}){
    try{
      signal?.throwIfAborted();
      if(typeof system!=='string'||!system.trim()||typeof text!=='string'||!text.trim())throw Error('invalid_request');
      const selected={...getProvider()};
      const observe=observeModelRequest(onModelRequest,signal);
      const options={model:NOVA_MODEL,system,messages:[{role:'user',content:[{type:'text',text}]}],tools:[],signal};
      let stream;
      if(selected.id==='chatgpt'){
        await refreshHarnessProxy('chatgpt');
        const client=await clientFactory({capabilities:'text'});
        signal?.throwIfAborted();
        stream=responseChunks(client,options,selected.model,observe);
      }else if(['google','openai','compatible','deepseek'].includes(selected.id)){
        stream=chatCompletionChunks(selected,options,{modelProviderHome,allowedTools:[]},observe,transportOptions);
      }else throw Error(selected.id==='antigravity'?'antigravity_host_tools_unsupported':'unsupported_model');

      let result='',completed=false;
      for await(const chunk of stream){
        if(chunk.type==='block-end'){
          if(chunk.block.type!=='text')throw Error('invalid_tool_call');
          result+=chunk.block.text;
        }
        if(chunk.type==='finish')completed=chunk.reason.kind==='stop';
      }
      signal?.throwIfAborted();
      if(!completed||!result.trim())throw Error('incomplete_model_response');
      return result;
    }catch(error){
      throw safeError(signal?.aborted?Error('cancelled'):error);
    }
  };
}
