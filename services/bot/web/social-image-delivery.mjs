// Client-only observations. The workbench can reload mid-request, but a
// different session has no evidence of when this one received the file.
const storageKey='opennova.social-image.delivery.v1';
const limit=128;
const subscribers=new Set();
const validTime=ms=>Number.isSafeInteger(ms)&&ms>=0;
function restore(){
  const records=new Map();
  try{
    const saved=JSON.parse(window.sessionStorage.getItem(storageKey)||'[]');
    for(const row of saved.slice(-limit)){
      if(typeof row?.projectId!=='string'||typeof row.id!=='string'||!validTime(row.startedAt)||
        !Array.isArray(row.files)||row.files.length>2)continue;
      const files=row.files.map(f=>typeof f?.id==='string'&&validTime(f.at)&&f.at>=row.startedAt
        ?{id:f.id,at:f.at}:null);
      records.set(row.id,{projectId:row.projectId,id:row.id,startedAt:row.startedAt,files});
    }
  }catch{} // Session storage may be disabled.
  return records;
}
const records=restore();
function save(record){
  records.set(record.id,record);
  if(records.size>limit)records.delete(records.keys().next().value);
  try{window.sessionStorage.setItem(storageKey,JSON.stringify([...records.values()]));}catch{}
  for(const notify of subscribers)notify();
  return record;
}
export function subscribeDeliveries(notify){
  subscribers.add(notify);
  return ()=>subscribers.delete(notify);
}
export function imageDelivery(projectId,id){
  const record=records.get(id);
  return record?.projectId===projectId?record:undefined;
}
export function startDelivery(projectId,id){
  // An idempotent replay is still the original dispatch.
  return imageDelivery(projectId,id)??save({projectId,id,startedAt:Date.now(),files:[]});
}
export function recordDelivery(projectId,id,index,fileId,failed=false,decodeFailure){
  const record=imageDelivery(projectId,id);
  if(!record||!Number.isInteger(index)||index<0||index>1||!fileId)return;
  const files=record.files.slice(),prior=files[index];
  // A later repaint, preview or reload must not extend a measured interval.
  if(decodeFailure){
    if(prior!==decodeFailure)return;
  }else if(prior&&(prior.id!==fileId||prior.at!==undefined||failed))return;
  files[index]=failed?{id:fileId,failed:true}:{id:fileId,at:Date.now()};
  save({...record,files});
  return files[index];
}
