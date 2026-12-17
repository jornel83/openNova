/** Local, non-authoritative lifecycle events. Never serialize a caller's payload. */
import {createHmac,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,rename} from 'node:fs/promises';
import {join} from 'node:path';

const limit=128*1024;
const {O_WRONLY,O_APPEND,O_CREAT,O_NOFOLLOW,O_NONBLOCK}=constants;
const viewEvents=new Set(['received','shown','dismissed','closed','show_failed','reopened','inline_shown','visible','hidden']);
const hostEvents=new Set(['created','allow','deny','timeout','stopped']);

async function append(directory,line){
  await mkdir(directory,{recursive:true,mode:0o700});
  if(!(await lstat(directory)).isDirectory())return;
  const path=join(directory,'computer-approvals.log');
  for(let attempt=0;attempt<2;attempt++){
    const file=await open(path,O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW|O_NONBLOCK,0o600);
    try{
      const info=await file.stat();
      if(!info.isFile()||info.nlink!==1||(info.mode&0o077))return;
      if(info.size+Buffer.byteLength(line)<=limit){
        await file.writeFile(line);
        return;
      }
    }finally{await file.close();}
    if(!attempt)await rename(path,path+'.1');
  }
}

export function computerApprovalLog(directory,now){
  const secret=randomBytes(32);
  let writes=Promise.resolve(),queued=0;
  function write(prompt,kind,surface,event){
    if(!directory||queued>=128)return;
    const line=JSON.stringify({at:new Date(now()).toISOString(),prompt,kind,surface,event})+'\n';
    // Keep disk IO off the approval path. On failure drop the entry, never
    // send raw exception messages, paths or request IDs to another logger.
    ++queued;
    writes=writes.then(()=>append(directory,line)).catch(()=>{}).finally(()=>--queued);
  }
  function begin(questionId,kind){
    const prompt=createHmac('sha256',secret).update(questionId).digest('hex').slice(0,16);
    const views={workbench:{count:0},chat:{count:0}};
    const host=event=>{if(hostEvents.has(event))write(prompt,kind,'host',event);};
    host('created');
    return {
      host,
      report(body){
        const {surface,event}=body;
        if(Object.keys(body).length!==5||!['workbench','chat'].includes(surface)||!viewEvents.has(event))
          throw Error('computer_invalid_request');
        const view=views[surface];
        if(view.count>=24||view.last===event||(event==='received'&&view.received))return;
        if(event==='received')view.received=true;
        view.last=event;
        ++view.count;
        write(prompt,kind,surface,event);
      },
    };
  }
  return {begin,flush:()=>writes};
}
