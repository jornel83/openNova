import {createHash} from 'node:crypto';
import {openSync,readSync,fstatSync,closeSync,constants} from 'node:fs';
export const signature=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
export function fileHash(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const before=fstatSync(fd);if(!before.isFile())throw Error('artifact_path_invalid');
    const digest=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);let length;
    while((length=readSync(fd,buffer,0,buffer.length,null))>0)digest.update(buffer.subarray(0,length));
    if(signature(before)!==signature(fstatSync(fd)))throw Error('artifact_changed_during_capture');
    return digest.digest('hex');
  }finally{closeSync(fd);}
}
