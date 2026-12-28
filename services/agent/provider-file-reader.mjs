/** Isolated attachment calls through the model selected for this request or background run. */
import {createNativeFileReader} from './native-file-reader.mjs';
import {chatCompletionChunks} from './chat-completions.mjs';
import {supportsChatImages} from './chat-vision.mjs';
import {checkFileReadTimeout,fileImageTypes,fileReadInstructions,maxFileReadingJSON,parseFileReading,snapshotReferences,timedFileRead,validateFileInput} from './file-reading.mjs';
import {safeError} from './errors.mjs';
import {observeModelRequest} from './model-response-error.mjs';

const imageLimit='当前模型通道无法读取图片像素，不能核对画面、人物外观或动作。';
const unreadable=limitation=>({status:'unreadable',content:'',limitation});

function inputBlocks(parts,question){
  const blocks=parts.map(part=>{
    if(part.type==='text'&&typeof part.text==='string')return {type:'text',text:part.text+'\n'};
    if(part.type!=='image'||!fileImageTypes.has(part.mime)||!(part.bytes instanceof Uint8Array)||!part.bytes.byteLength)
      throw Error('invalid_request');
    return {type:'request-image',url:'data:'+part.mime+';base64,'+Buffer.from(part.bytes).toString('base64')};
  });
  return [...blocks,{type:'text',text:'\n读取目标：'+question}];
}

async function readCompletion(selected,options,config,transportOptions,observe){
  let text='',completed=false;
  for await(const chunk of chatCompletionChunks(selected,options,config,observe,transportOptions)){
    if(chunk.type==='block-end'){
      if(chunk.block.type!=='text')throw Error('invalid_tool_call');
      text+=chunk.block.text;
    }
    if(chunk.type==='finish')completed=chunk.reason.kind==='stop';
  }
  if(!completed)throw Error('incomplete_model_response');
  return text;
}

export function createProviderFileReader({getProvider,modelProviderHome,readChatGPT=createNativeFileReader(),
  prepareDocument,transportOptions,timeoutMs=480_000}={}){
  if(typeof getProvider!=='function'||typeof readChatGPT!=='function'||typeof prepareDocument!=='function')
    throw safeError(Error('invalid_agent_configuration'));
  checkFileReadTimeout(timeoutMs);
  return async function read(input={}){
    const selected={...getProvider(input.providerRef)};
    const metadata={readerModel:selected.model,readerProvider:selected.id};
    if(selected.id==='chatgpt')return {...await readChatGPT({...input,model:selected.model}),...metadata};
    if(!['google','openai','compatible','deepseek'].includes(selected.id))throw safeError(Error('unsupported_model'));
    const reading=await timedFileRead({signal:input.signal,onTiming:input.onTiming,timeoutMs},async context=>{
      validateFileInput(input);
      // Snapshot before preparation, OAuth refresh, or an endpoint retry can yield.
      const {filename,mime,question,requireVision}=input;
      const bytes=Buffer.from(input.bytes),signal=context.signal;
      const observe=observeModelRequest(input.onModelRequest,signal);
      const references=snapshotReferences(input);
      const image=fileImageTypes.has(mime);
      const vision=supportsChatImages(selected);
      if(requireVision&&!vision)return unreadable(imageLimit);
      async function attempt(useVision){
        context.nextStage('attachment');
        const prepared=image&&useVision?{parts:[{type:'image',mime,bytes},...references]}:
          await prepareDocument({bytes,filename,mime,question,signal,vision:useVision});
        signal.throwIfAborted();
        if(!Array.isArray(prepared?.parts))throw Error('invalid_request');
        const hasPixels=prepared.parts.some(part=>part.type==='image');
        if(!useVision&&hasPixels)throw Error('invalid_request');
        if(requireVision&&!hasPixels)return unreadable(imageLimit);
        const limitation=[image&&!hasPixels?imageLimit:'',prepared.limitation].filter(Boolean).join(' ');
        if(!prepared.parts.length)return unreadable(limitation||'没有可供当前模型核对的文件内容。');
        const system=fileReadInstructions+(limitation?'\n本次附件的读取范围：'+limitation+
          '。仅根据提供的内容作答；若无法核对用户指定的内容，请返回 partial 或 unreadable。':'');
        const messages=[{role:'user',content:inputBlocks(prepared.parts,question)}];
        context.nextStage('model');
        const text=await readCompletion(selected,{system,messages,tools:[],signal},
          {modelProviderHome,allowedTools:[],maxResponseChars:maxFileReadingJSON},transportOptions,observe);
        context.nextStage('decode');
        const result=parseFileReading(text);
        if(!limitation)return result;
        return {...result,status:result.status==='read'?'partial':result.status,
          limitation:[limitation,result.limitation].filter(Boolean).join(' ').slice(0,24000)};
      }
      try{return await attempt(vision);}
      catch(error){
        if(!vision||error.message!=='chat_image_request_rejected'||![400,415,422].includes(error.status))throw error;
        if(requireVision)return unreadable(imageLimit);
        return attempt(false);
      }
    });
    return {...reading,...metadata};
  };
}
