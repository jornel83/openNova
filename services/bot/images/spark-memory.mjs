import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {pinImageRuntime} from './runtime.mjs';
import {sparkImageConnection,sparkReadiness} from './spark-api.mjs';

// Use the verified transport and the same host as image generation. The fixed
// remote program receives no project data and never enters the worker or queue.
const probe=String.raw`
import json,sys
sys.path.insert(0,sys.argv[1])
from tools.spark_transport import run_ssh
from tools.image.providers.spark_provider import host

reader=rb"""
import json,re
with open('/proc/meminfo') as f:
    available,=re.findall(r'^MemAvailable:[ \t]+([0-9]+)[ \t]+kB$',f.read(),re.M)
with open('/proc/pressure/memory') as f:
    pressure=f.read()
def avg10(kind):
    value,=re.findall(r'^'+kind+r'[ \t]+avg10=([0-9]+(?:\.[0-9]+)?)(?:[ \t]|$)',pressure,re.M)
    return float(value)
print(json.dumps(dict(availableKiB=int(available),someAvg10=avg10('some'),fullAvg10=avg10('full'))))
"""
print(json.dumps(run_ssh(host(),'python3 -I -B -',body=reader)))
`;

export async function readSparkImageMemory({home,snapshot,signal,timeoutMs=30000,request,legacySSH=false}){
  try{
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<=0||timeoutMs>2147483647)throw Error();
    const deadline=Date.now()+timeoutMs;
    // The standalone, read-only diagnostic must opt in to legacy SSH. A
    // workbench home always uses its own API profile, even after disconnect.
    const standalone=!home&&legacySSH===true;
    if(!home&&!standalone)throw Error();
    const {python,archiveRoot,env}=pinImageRuntime(snapshot,{credentials:false,spark:true,legacySSH:standalone});
    const remaining=deadline-Date.now();
    if(remaining<=0)throw Error();
    const timer=AbortSignal.timeout(remaining);
    const abort=signal?AbortSignal.any([signal,timer]):timer;
    if(!standalone)return await sparkReadiness(sparkImageConnection(home),abort,request);
    const detached=process.platform!=='win32';
    const child=spawn(python,['-I','-B','-c',probe,archiveRoot],{
      cwd:archiveRoot,env,detached,stdio:['ignore','pipe','ignore'],
    });
    // Stop both the reader and its SSH child on cancellation or timeout.
    const stop=()=>{
      try{if(detached&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}
    };
    abort.addEventListener('abort',stop,{once:true});
    let out='';
    child.stdout.on('data',chunk=>{
      if(out.length<=1024)out+=chunk;
      if(out.length>1024)stop();
    });
    try{
      const [code]=await once(child,'close');
      if(code!==0||abort.aborted||out.length>1024)throw Error();
    }finally{abort.removeEventListener('abort',stop);}
    const {availableKiB,someAvg10,fullAvg10}=JSON.parse(out);
    if(!Number.isSafeInteger(availableKiB)||availableKiB<0||![someAvg10,fullAvg10].every(Number.isFinite)||
        fullAvg10<0||someAvg10<fullAvg10||someAvg10>100)throw Error();
    return {availableKiB,someAvg10,fullAvg10};
  }catch{throw Error('spark_image_memory_unavailable');}
}
