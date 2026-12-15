import {createHash} from 'node:crypto';
import {extname} from 'node:path';
import {CHAT_IMAGE_MAX_BYTES,CHAT_IMAGE_MAX_COUNT,CHAT_IMAGE_TOTAL_BYTES} from '../chat-image-spec.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const projectIdOk=id=>typeof id==='string'&&/^[\w-]{1,128}$/.test(id);
const imageIdOk=id=>typeof id==='string'&&/^img-[a-f0-9]{64}$/.test(id);
const mimeByExt={'.png':'image/png','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp'};
const metadata='id,project_id AS projectId,name,mime AS contentType,size AS bytes,sha256';

export function initChatImages(db){
  db.exec(`CREATE TABLE IF NOT EXISTS project_chat_image (
    id TEXT PRIMARY KEY,project_id TEXT NOT NULL,name TEXT NOT NULL,mime TEXT NOT NULL,
    size INTEGER NOT NULL,sha256 TEXT NOT NULL,data BLOB NOT NULL,staged_at INTEGER);
    CREATE INDEX IF NOT EXISTS chat_image_staged ON project_chat_image(staged_at) WHERE staged_at IS NOT NULL`);
}

function imageType(b){
  if(b.length>=33&&b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))&&
      b.readUInt32BE(8)===13&&b.toString('ascii',12,16)==='IHDR'&&b.includes(Buffer.from('IEND')))return 'image/png';
  if(b.length>=4&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff&&b.includes(Buffer.from([0xff,0xd9]),3))return 'image/jpeg';
  if(b.length>=20&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'&&
      ['VP8 ','VP8L','VP8X'].includes(b.toString('ascii',12,16))&&b.readUInt32LE(4)+8<=b.length)return 'image/webp';
  throw Error('invalid_chat_image');
}

function requireProject(projects,projectId){
  const state=projects?.state();
  if(!projectIdOk(projectId)||state?.focus!=='work'||state.projectId!==projectId)throw Error('project_state_changed');
}

export async function uploadChatImage(ops,projects,{projectId,filename,stream},validateChatImage){
  requireProject(projects,projectId);
  if(typeof filename!=='string'||!filename.trim()||filename.length>240||/[\/\\\p{Cc}]/u.test(filename))throw Error('invalid_chat_image_name');
  if(!stream||typeof stream[Symbol.asyncIterator]!=='function')throw Error('invalid_chat_image');
  const name=filename.trim().normalize('NFC'),parts=[];
  let size=0;
  for await(const chunk of stream){
    const part=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    size+=part.length;
    if(size>CHAT_IMAGE_MAX_BYTES)throw Error('chat_image_too_large');
    parts.push(part);
  }
  requireProject(projects,projectId);
  const data=Buffer.concat(parts,size),contentType=imageType(data),extension=extname(name).toLowerCase();
  if(extension&&mimeByExt[extension]!==contentType)throw Error('invalid_chat_image');
  if(validateChatImage){
    try{await validateChatImage({data,mediaType:contentType,name});}catch{throw Error('invalid_chat_image');}
    requireProject(projects,projectId);
  }
  const sha256=digest(data),id='img-'+digest(JSON.stringify([projectId,name,sha256])),now=Date.now();
  // Successful sends retain their originals. An abandoned upload may be retried
  // or discarded later; a lost response never creates another copy.
  ops.db.prepare(`DELETE FROM project_chat_image WHERE staged_at<? AND NOT EXISTS (
    SELECT 1 FROM records r, json_each(r.body,'$.images') im
    WHERE r.kind='request' AND json_extract(im.value,'$.id')=project_chat_image.id
  )`).run(now-7*24*3600000);
  ops.db.prepare(`INSERT INTO project_chat_image VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id)
    DO UPDATE SET staged_at=excluded.staged_at WHERE project_chat_image.staged_at IS NOT NULL`).run(id,projectId,name,contentType,size,sha256,data,now);
  return {id,projectId,name,contentType,bytes:size,sha256};
}

export function readChatImage(ops,projectId,id){
  if(!projectIdOk(projectId)||!imageIdOk(id))throw Error('chat_image_not_found');
  const image=ops.db.prepare('SELECT mime,data,sha256 FROM project_chat_image WHERE id=? AND project_id=?').get(id,projectId);
  if(!image)throw Error('chat_image_not_found');
  const bytes=Buffer.from(image.data);
  if(digest(bytes)!==image.sha256)throw Error('chat_image_changed');
  return {contentType:image.mime,bytes};
}

export function requestChatImages(ops,projects,expectedProject,ids,prior){
  if(!Array.isArray(ids)||ids.length<1||ids.length>CHAT_IMAGE_MAX_COUNT||
      !ids.every(imageIdOk)||new Set(ids).size!==ids.length)throw Error('invalid_chat_image_selection');
  const projectId=expectedProject?.projectId;
  requireProject(projects,projectId);
  if(prior){
    if(prior.entryProject?.projectId!==projectId||JSON.stringify(prior.images?.map(i=>i.id))!==JSON.stringify(ids))throw Error('request_conflict');
    return prior.images;
  }
  projects.validateExpected(expectedProject);
  const query=ops.db.prepare('SELECT '+metadata+' FROM project_chat_image WHERE id=? AND project_id=?');
  const images=ids.map(id=>{
    const image=query.get(id,projectId);
    if(!image)throw Error('chat_image_not_found');
    return {...image};
  });
  if(images.reduce((bytes,image)=>bytes+image.bytes,0)>CHAT_IMAGE_TOTAL_BYTES)throw Error('chat_images_too_large');
  return images;
}
