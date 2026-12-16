import {isKnownTool} from './tool-names.mjs';

// Keep the category even if none of the rejected names belongs to OpenNova.
// An arbitrary tool name, description or schema may contain private data.
function fields(source){
  const result={};
  for(const key of ['missingTools','deferredTools']){
    const names=source?.[key];
    if(Array.isArray(names))result[key]=[...new Set(names.filter(isKnownTool))].slice(0,8);
  }
  return result;
}

export function assertSupportedTools(tools,allowed){
  const missing=[],deferred=[];
  for(const tool of tools){
    if(!allowed.has(tool.name))missing.push(tool.name);
    if(tool.deferLoading)deferred.push(tool.name);
  }
  if(!missing.length&&!deferred.length)return;
  throw Object.assign(Error('unsupported_tools'),fields({
    ...(missing.length?{missingTools:missing}:{}),
    ...(deferred.length?{deferredTools:deferred}:{}),
  }));
}

// Harness LlmFailure retains code and message but drops custom fields. Carry
// only the bounded local vocabulary through the turn, then validate it again.
const prefix='unsupported_tools ';
export function toolFailureMessage(diagnostic){
  const facts=fields(diagnostic);
  return Object.keys(facts).length?prefix+JSON.stringify(facts):'unsupported_tools';
}

export function toolFailureFields(error){
  const message=error?.message;
  if(error?.code==='unsupported_tools'&&typeof message==='string'&&message.length<=2048&&message.startsWith(prefix)){
    try{return fields(JSON.parse(message.slice(prefix.length)));}catch{return {};}
  }
  return fields(error);
}

export function toolFailureHint({missingTools,deferredTools}){
  const names=tools=>tools.length?' '+tools.join('、'):'';
  const missing=missingTools?'OpenNova 的模型工具清单缺少'+(names(missingTools)||'本轮所需的工具')+'。':'';
  const deferred=deferredTools?'当前模型接口不支持延迟加载工具'+names(deferredTools)+'。':'';
  return (missing||deferred?missing+deferred:'本轮工具与模型接口的配置不兼容。')+
    '请更新 OpenNova 后再试。若仍有问题，请将错误详情提供给维护者。';
}
