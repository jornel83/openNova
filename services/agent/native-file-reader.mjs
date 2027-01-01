/** Read one immutable file through the existing ChatGPT authorization, outside conversation history. */
import {NOVA_MODEL,NOVA_REASONING} from './model.mjs';
import {createClient} from './chatgpt.mjs';
import {refreshHarnessProxy} from './settings.mjs';
import {safeError} from './errors.mjs';
import {observeModelRequest} from './model-response-error.mjs';
import {checkFileReadTimeout,fileImageTypes,fileReadInstructions,maxFileReadingJSON,parseFileReading,snapshotReferences,timedFileRead,validateFileInput} from './file-reading.mjs';

export const NATIVE_FILE_READER_MODEL=NOVA_MODEL;

function requestContent({bytes,filename,mime,question,referenceImages,requireVision}){
  validateFileInput({bytes,filename,mime,question});
  // Copy before the first await: callers cannot change the attachment while client initialization waits.
  const data=`data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
  const attachment=fileImageTypes.has(mime)?{type:'input_image',image_url:data,detail:'auto'}:{type:'input_file',filename,file_data:data};
  const references=snapshotReferences({mime,requireVision,referenceImages}).map(image=>({
    type:'input_image',image_url:'data:'+image.mime+';base64,'+image.bytes.toString('base64'),detail:'auto',
  }));
  return [{role:'user',content:[attachment,...references,{type:'input_text',text:question}]}];
}

function readingFrom(result){
  if((result?.status!==undefined&&result.status!=='completed')||!Array.isArray(result?.output)||!result.output.length)throw Error('incomplete_model_response');
  let text='';
  for(const item of result.output){
    if(item?.type==='function_call')throw Error('invalid_tool_call');
    if(item?.type==='reasoning'&&(item.status===undefined||item.status==='completed'))continue;
    if(item?.type!=='message'||item.role!=='assistant'||item.status!=='completed'||!Array.isArray(item.content)||!item.content.length)throw Error('incomplete_model_response');
    for(const part of item.content){
      if(part?.type!=='output_text'||typeof part.text!=='string')throw Error('incomplete_model_response');
      text+=part.text;
      // Permit JSON escaping while bounding the parser independently of model output size.
      if(text.length>maxFileReadingJSON)throw Error('response_too_large');
    }
  }
  return parseFileReading(text);
}

export function createNativeFileReader({clientFactory=createClient,timeoutMs=90000}={}){
  checkFileReadTimeout(timeoutMs);
  if(typeof clientFactory!=='function')throw safeError(Error('invalid_agent_configuration'));
  let clientPromise;
  function client(){
    clientPromise??=Promise.resolve().then(()=>clientFactory({capabilities:'tools'})).then(value=>{
      if(typeof value?.streamItems!=='function')throw Error('invalid_agent_configuration');
      return value;
    }).catch(error=>{clientPromise=undefined;throw error;});
    return clientPromise;
  }

  return async function read({bytes,filename,mime,question,referenceImages,requireVision,signal,onTiming,onModelRequest,model=NATIVE_FILE_READER_MODEL}={}){
    return timedFileRead({signal,onTiming,timeoutMs},async context=>{
      const input=requestContent({bytes,filename,mime,question,referenceImages,requireVision});
      context.nextStage('client');
      await refreshHarnessProxy('chatgpt');
      const native=await client();
      context.nextStage('model');
      const onTransport=observeModelRequest(onModelRequest,context.signal);
      const result=await native.streamItems({model,...(model===NOVA_MODEL?{reasoning:NOVA_REASONING}:{}),
        input,instructions:fileReadInstructions,signal:context.signal,...onTransport&&{onTransport}});
      context.nextStage('decode');
      return readingFrom(result);
    });
  };
}
