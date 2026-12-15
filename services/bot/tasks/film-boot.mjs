// Only a reboot on the same machine proves a local worker cannot survive.
// An app restart, missing PID or moved database is insufficient evidence.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const digest=value=>createHash('sha256').update('opennova-film-worker\0'+value.toLowerCase()).digest('hex');
const uuid=value=>/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(value);
const command=(name,args)=>execFileSync(name,args,{timeout:1500,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();

export function filmWorkerBoot(){
  try{
    let host,session;
    if(process.platform==='darwin'){
      session=command('/usr/sbin/sysctl',['-n','kern.bootsessionuuid']);
      host=command('/usr/sbin/ioreg',['-rd1','-c','IOPlatformExpertDevice']).match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1];
    }else if(process.platform==='linux'){
      host=readFileSync('/etc/machine-id','utf8').trim();
      session=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    }
    if(uuid(host)&&uuid(session))return {host:digest(host),session:digest(session)};
  }catch{} // Fail closed when the identity is unavailable.
}

export function bootCleanupReceipt(job,boot){
  const valid=value=>/^[a-f\d]{64}$/.test(value);
  if(!boot||!job.filmBoot||!valid(boot.host)||!valid(boot.session)||!valid(job.filmBoot.session)||
      job.filmBoot.host!==boot.host||job.filmBoot.session===boot.session)return;
  return {jobId:job.id,runId:job.runId,status:'interrupted',cleanupConfirmed:true,
    error:'film_host_rebooted',cleanupAfterReboot:true};
}
