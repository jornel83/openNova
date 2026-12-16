import {RECAST_TOOLS,isKnownTool} from '../agent/tool-names.mjs';

function needsRecovery(record){
  const d=record.diagnostic, binding=record.binding, project=binding?.projectContext?.project;
  return record.source==='web'&&record.status==='failed'&&!record.toolDiagnostic&&!record.computerOnly&&
    d?.stage==='conversation'&&d.code==='unsupported_tools'&&d.modelStep===1&&!d.missingTools&&!d.deferredTools&&
    record.sessionId&&record.projectId&&binding?.focus==='work'&&binding.projectId===record.projectId&&
    binding.sessionId===record.sessionId&&project?.id===record.projectId&&
    project.sceneId==='film'&&project.recastMode==='fixed-template';
}

// Older adapters recorded only the generic error. Match the RPC, not the
// project name or prompt. Never borrow a header from a later retry.
function matchesLegacyFailure(events,id){
  const start=events.findIndex(e=>e?.type==='user/message'&&e.data?.source?.kind==='user'&&e.data.source.rpcId===id);
  if(start<0)return false;
  let header,attempt;
  for(let i=start+1;i<events.length;i++){
    const {type,data}=events[i]??{};
    if(type==='user/message'&&['runtime-context','skill-catalog'].includes(data?.source?.kind))continue;
    if(['user/message','turn/start','step/start','tool/call','tool/result','assistant/message'].includes(type))return false;
    if(type==='request/header'){
      if(header||attempt||!Array.isArray(data?.header?.tools))return false;
      header=data.header.tools;
    }
    if(type==='assistant/attempt'){
      if(!header||attempt||data?.step!==1||!Number.isSafeInteger(data.turn)||!Array.isArray(data.stream))return false;
      const reason=data.stream.at(-1)?.chunk?.reason;
      if(reason?.kind!=='error'||reason.failure?.code!=='unsupported_tools'||reason.failure.message!=='unsupported_tools')return false;
      attempt=data;
    }
    if(type==='turn/end'){
      if(!attempt||data?.turn!==attempt.turn||data.reason?.kind!=='error'||data.reason.error?.code!=='unsupported_tools')return false;
      if(header.some(t=>!isKnownTool(t?.name)||t.deferLoading||t.name==='computer_use'))return false;
      const names=new Set(header.map(t=>t.name));
      return names.size===header.length&&RECAST_TOOLS.every(name=>names.has(name));
    }
  }
  return false;
}

// Enrich local history without replacing the original diagnostic, submitting
// an analysis request, opening the assets, or changing project state.
export async function restoreRecastDiagnostics(ops,readSession){
  const groups=new Map();
  for(const row of ops.list('request')){
    if(!needsRecovery(row))continue;
    if(!groups.has(row.sessionId))groups.set(row.sessionId,[]);
    groups.get(row.sessionId).push(row);
  }
  for(const [id,rows] of groups){
    let events;
    try{events=await readSession(id);}catch{continue;}
    if(!Array.isArray(events))continue;
    for(const row of rows){
      if(matchesLegacyFailure(events,row.id))ops.put({...row,toolDiagnostic:{missingTools:RECAST_TOOLS}});
    }
  }
}
