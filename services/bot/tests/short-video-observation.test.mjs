import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {chooseMoments,localContactSheets} from '../projects/short-video-sampling.mjs';

const fixture=t=>{
  const dir=mkdtempSync(join(tmpdir(),'opennova-observe-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;
};
const hash=data=>createHash('sha256').update(data).digest('hex');
const ffmpeg=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';

test('sample boundaries, strongest changes and chronological end of a two-minute clip',()=>{
  const pixels=Buffer.alloc(480*48*32);
  pixels.fill(255,19*48*32,61*48*32);
  const {indices,details}=chooseMoments(pixels,120);
  assert.equal(indices.length,27);assert.equal(indices[0],0);assert.equal(indices.at(-1),479);
  assert(indices.includes(19));assert(indices.includes(61));assert(details.includes(19));
  assert.deepEqual(indices,[...new Set(indices)].sort((a,b)=>a-b));
});
test('timed nine-up sheets and selected detail frames decode from a private local clip',async t=>{
  const path=join(fixture(t),'test.mp4');
  try{execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=s=128x96:r=8:d=95','-c:v','mpeg4',path]);}
  catch(e){if(e.code==='ENOENT')return t.skip('ffmpeg unavailable');throw e;}
  const result=await localContactSheets({path,duration:95,ffmpeg,args:['-v','error','-protocol_whitelist','file,pipe']});
  assert.match(result.scope,/27 帧.*3 页.*放大帧/);assert.equal(result.images.length,6);
  for(const img of result.images){assert.equal(img.mime,'image/jpeg');assert.equal(img.bytes[0],255);assert.equal(img.bytes[1],216);}
});

import {shortVideoEvidence} from '../projects/short-video-plan-sources.mjs';
import {linkedIdea,ideaTitle} from '../web/short-video-reference.mjs';
test('a pasted idea separates the source link and keeps share parameters out of titles',()=>{
  const raw='图1和图2，参考 https://example.org/watch?xsec_token=abc=&ref=1，创作原创故事';
  const item=linkedIdea(raw);
  assert.equal(item.url,'https://example.org/watch?xsec_token=abc=&ref=1');
  assert.equal(item.host,'example.org');assert.equal(item.topic,'图1和图2，参考 ，创作原创故事');
  assert.doesNotMatch(ideaTitle(raw),/https|abc|xsec/);
  assert.equal(linkedIdea('file:///private'),undefined);
  assert.equal(linkedIdea('https://user:pass@example.org/post'),undefined);
});
test('blocked page + observation sheets: one vision call, no paths, no speech claims or role numbers',async t=>{
  const dir=fixture(t),queries=[],input=[];
  const files=[1,2,3].map(i=>{
    const name='internal-page-'+i+'.jpg',path=join(dir,name);
    const data=Buffer.from('simulated-'+i);writeFileSync(path,data);
    return {id:'image-'+i,path,name,type:'image/jpeg',observation:true,sha256:hash(data)};
  });
  const opts={brief:{url:'https://example.org/watch?secret=123',topic:'原创短片'},files,
    signal:AbortSignal.timeout(5000),webConfig:{available:true,httpAvailable:true},
    fetchPage:async()=>{throw Error('blocked');},
    search:async({query})=>{queries.push(query);throw Error('unavailable');},
    readNative:async d=>{input.push(d);return {status:'partial',content:'F01 开场提问，F12 出现反转。',limitation:'不含声音'};}};
  const result=await shortVideoEvidence(opts);
  assert.deepEqual(queries,['原创短片']);
  assert.equal(input.length,1);assert.equal(input[0].filename,'frame.jpg');
  assert.equal(input[0].referenceImages.length,2);
  assert.match(input[0].question,/未分析原声/);assert.match(input[0].question,/仅依据画面/);
  assert.equal(result.materials[0].id,'参考观察');assert.match(result.materials[0].text,/F12/);
  assert.match(result.webNotes.join(''),/主题搜索失败/);
  assert.doesNotMatch(JSON.stringify(result),/internal-page|example.org|secret|simulated/);
  input.length=0;
  writeFileSync(files[1].path,'tampered');
  await assert.rejects(shortVideoEvidence(opts),/unreadable/);assert.equal(input.length,0);
});
test('no fallback from a reference observation to guessing with a text-only model',async()=>{
  await assert.rejects(shortVideoEvidence({brief:{topic:'参考画面'},files:[{type:'image/jpeg',observation:true}],
    signal:AbortSignal.timeout(5000)}),/vision/);
});
test('verified local video enters planning as timed sheets and detail images',async t=>{
  const path=join(fixture(t),'demo.mp4');
  try{execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=s=192x144:r=12:d=16','-c:v','mpeg4',path]);}
  catch(e){if(e.code==='ENOENT')return t.skip('ffmpeg unavailable');throw e;}
  const calls=[];
  const result=await shortVideoEvidence({brief:{topic:'动作'},signal:AbortSignal.timeout(10000),
    files:[{name:'private.mp4',type:'video/mp4',number:null,path,sha256:hash(readFileSync(path))}],
    readNative:async d=>{calls.push(d);return {status:'read',content:'F02 切换主角'};}});
  assert.equal(calls.length,1);assert.match(calls[0].question,/(9|18|27) 帧.*拼图.*放大帧/);
  assert.doesNotMatch(calls[0].question,/private/);
  assert.match(result.webNotes.join(''),/未分析原声/);
});
