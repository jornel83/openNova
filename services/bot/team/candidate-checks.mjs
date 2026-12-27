import {Worker} from 'node:worker_threads';

function inspect(workspace,index){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./candidate-check-worker.mjs',import.meta.url),{
      workerData:{workspace,index},execArgv:[],
    });
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>reject(Error('candidate_check_incomplete')));
  });
}

// Coalesce list, notification, detail and project reads. The last observation
// is for display only. Approval, apply and release never trust this cache.
export class CandidateChecks {
  constructor(now,check=inspect){
    this.now=now;
    this.check=check;
    this.entries=new Map();
    this.idle=Promise.resolve();
  }
  forget(id){this.entries.delete(id);}
  remember(id,entry){
    this.entries.delete(id);
    this.entries.set(id,entry);
    // Retain recent observations without retaining a full Git index per task.
    if(this.entries.size>128)this.forget(this.entries.keys().next().value);
    const indexed=[...this.entries.values()].filter(e=>e.index);
    if(indexed.length>8)indexed[0].index=undefined;
  }
  verified(id,{path,base},expected,{sha256,index}){
    const now=this.now();
    // Replacing the entry also invalidates a queued or running older check.
    if(!this.closed)this.remember(id,{path,base,expected,matches:sha256===expected,
      index:index?.length<=4*1024*1024?index:undefined,checkedAt:now,capturedAt:now});
    return sha256===expected;
  }
  close(){
    this.closed=true;
    this.entries.clear();
    return this.idle;
  }
  observe(id,{path,base},expected){
    let entry=this.entries.get(id);
    if(entry&&(entry.path!==path||entry.base!==base||entry.expected!==expected)){
      this.forget(id);
      entry=null;
    }
    if(this.closed)return;
    if(!entry){
      entry={path,base,expected};
      this.remember(id,entry);
    }
    if(!entry.pending&&(entry.checkedAt==null||this.now()-entry.checkedAt>=5000)){
      entry.pending=true;
      // Limit disk contention to one background scan even with many reports.
      this.idle=this.idle.then(async()=>{
        if(this.entries.get(id)!==entry)return;
        try{
          const index=entry.index&&this.now()-entry.capturedAt<60000?entry.index:undefined;
          const result=await this.check({path,base},index);
          if(this.entries.get(id)!==entry)return;
          if(!result.clean)return this.verified(id,entry,expected,result);
        }catch{
          entry.matches=false;
          entry.index=undefined;
        }
        entry.pending=false;
        entry.checkedAt=this.now();
      });
    }
    return entry.matches;
  }
}
