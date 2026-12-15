// The executor's stdout remains a single durable result. Only accept small,
// enumerated progress records from stderr. Never display other diagnostics.
const phases=new Set(['connecting','retrying','submitting','checking']);
export function observeSpark(stream,onProgress){
  if(!onProgress){stream.on('data',()=>{});return;}
  let pending='';
  stream.on('data',chunk=>{
    const lines=(pending+chunk.toString('utf8')).split('\n');
    pending=lines.pop();
    if(pending.length>256)pending='!';
    for(const line of lines){
      if(!line.startsWith('OPENNOVA_SPARK ')||line.length>256)continue;
      let value;
      try{value=JSON.parse(line.slice('OPENNOVA_SPARK '.length));}catch{continue;}
      if(!phases.has(value?.phase)||!Number.isInteger(value.attempt)||value.attempt<0||value.attempt>3)continue;
      const phase=value.phase==='retrying'||value.phase==='connecting'&&value.attempt
        ? 'reconnecting'+Math.max(1,value.attempt):value.phase;
      // A pause or a switch can retire this observer while the last receipt is in flight.
      try{onProgress(phase);}catch{}
    }
  });
}

// Connection progress is informative, never evidence that a worker accepted
// a job. Do not persist it, replace a terminal receipt, or cross attempts.
const active=new WeakMap();
export async function withSparkVideo(db,record,send){
  if(!record?.id||!['minimax-h3-veda','minimax-h3-spark'].includes(record.provider))return send({});
  if(!active.has(db))active.set(db,new Map());
  const current=active.get(db),entry={runId:record.runId};
  current.set(record.id,entry);
  try{return await send({spark:true,onSparkProgress:phase=>{entry.phase=phase;}});}
  finally{if(current.get(record.id)===entry)current.delete(record.id);}
}

export function videoConnection(db,record){
  const entry=active.get(db)?.get(record.id);
  return entry?.runId===record.runId?entry?.phase:undefined;
}
