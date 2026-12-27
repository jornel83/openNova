import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,extname} from 'node:path';
import {tmpdir} from 'node:os';
import {lstat,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {fileHash,signature} from '../tasks/artifact-hash.mjs';
import {inspectVideoText,compareVideoFrames} from '../projects/short-video-proof.mjs';
import {sampledRegions} from '../projects/short-video-audit-vision.mjs';

const binary=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
const ffmpeg=(...args)=>promisify(execFile)(binary,['-nostdin','-v','error',...args]);
const draw=(text,y,enable='1',color='white',x='(w-text_w)/2')=>
  "drawtext=text='"+text+"':x="+x+":y="+y+":fontsize=18:fontcolor="+color+":borderw=2:bordercolor=black:enable='"+enable+"'";
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'opennova-proof-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const make=async(name,filters=[],duration=1)=>{
    const path=join(dir,name),picture=extname(name)==='.png';
    await ffmpeg('-f','lavfi','-i','color=0x916e34:s=288x512:r=24:d='+duration,
      ...(filters.length?['-vf',filters.join(',')]:[]),'-threads','1',
      ...(picture?['-frames:v','1']:['-c:v','libx264','-pix_fmt','yuv420p']),path);
    return {path,type:picture?'image/png':'video/mp4',sha256:fileHash(path),signature:signature(await lstat(path))};
  };
  return {dir,make};
}

test('first frames with title and step text are flagged without speech or a model',async t=>{
  const {make}=await fixture(t);
  const clean=await make('clean.png');
  const marked=await make('title.png',[draw('Mapo Tofu',32,'1','yellow',12),draw('Add the third spoon',236)]);
  const plain=await inspectVideoText({asset:clean});
  assert.equal(plain.status,'clear',JSON.stringify(plain));
  const result=await inspectVideoText({asset:marked});
  assert.equal(result.status,'suspect',JSON.stringify(result));
  assert.equal(result.samples,1);
  assert.ok(result.regions.some(r=>r.y<.1&&r.x<.1));
  assert.ok(result.regions.some(r=>r.y>.4&&r.y<.5));
  for(const {x,y,w,h,start,end} of result.regions){
    assert.ok(x>=0&&x+w<=1&&y>=0&&y+h<=1);
    assert.equal(start,undefined);assert.equal(end,undefined);
  }
});

test('silent video: local sampling separates duplicate lines in shots 4 and 8 and excludes the next shot',async t=>{
  const {make}=await fixture(t);
  const asset=await make('source.mp4',[
    draw('Seasoning',315,'gte(t,8)*lt(t,11)'),draw('Seasoning',375,'gte(t,8)*lt(t,11)'),
    draw('3rd spoon',312,'gte(t,21)*lt(t,21.667)'),draw('3rd spoon',376,'gte(t,21)*lt(t,21.667)'),
  ],23);
  for(const [start,end,from,until] of [[8,11,8,11],[19,22,21,21.67]]){
    const info=await inspectVideoText({asset,start,end});
    assert.equal(info.status,'suspect',JSON.stringify(info));
    assert.ok(info.regions.length>=2,JSON.stringify(info));
    assert.ok(info.regions.some(r=>r.y<.65)&&info.regions.some(r=>r.y>.7));
    for(const row of info.regions){
      assert.ok(row.start>=start&&row.end<=end,JSON.stringify(row));
      assert.ok(Math.abs(row.start-from)<.12&&Math.abs(row.end-until)<.12,JSON.stringify(row));
    }
  }
  for(const [start,end] of [[7,8],[11,12],[19,21],[22,23]]){
    const info=await inspectVideoText({asset,start,end});
    assert.equal(info.status,'clear',JSON.stringify(info));
  }
});

test('target and cut checks use displayed frames, not the next decoded frame',async t=>{
  const {make}=await fixture(t);
  const before=await make('before.mp4',[draw('STEP 3',396,'gte(t,21)*lt(t,21.667)'),
    "drawbox=t=fill:c=red:enable='gte(t,22)'"],23);
  const after=await make('after.mp4',["drawbox=t=fill:c=blue:enable='gte(t,22)'"],23);
  const samples=[20.99,21,21.3,21.999,22,22.25,23].map(time=>({before:time,after:time}));
  const proof=await compareVideoFrames({before,after,samples});
  assert.deepEqual(proof.results.map(s=>s.changed),[false,true,true,false,true,true,null],JSON.stringify(proof));
  assert.ok(proof.results[2].beforeRegions.length);
  assert.deepEqual(proof.results[2].afterRegions,[]);
  assert.ok(proof.warnings.length);
});

test('re-encoding a static clip does not count as a verified correction',async t=>{
  const {make,dir}=await fixture(t);
  const before=await make('original.mp4',[draw('3rd spoon',375)]);
  const target=join(dir,'recoded.mp4');
  await ffmpeg('-i',before.path,'-c:v','libx264','-crf','25','-threads','1',target);
  const after={path:target,type:'video/mp4',sha256:fileHash(target)};
  assert.notEqual(after.sha256,before.sha256);
  for(const other of [before,after]){
    const proof=await compareVideoFrames({before,after:other,samples:[{before:.5,after:.5}]});
    assert.equal(proof.results[0].changed,false,JSON.stringify(proof));
    assert.ok(proof.results[0].afterRegions.length);
  }
});

test('invalid input remains uncertain; rebinding, altered bytes and abort are never treated as clean',async t=>{
  const {make,dir}=await fixture(t);
  const asset=await make('test.mp4');
  const bad={path:join(dir,'bad.mp4'),type:'video/mp4'};
  for(const bytes of ['','malformed']){
    await writeFile(bad.path,bytes);bad.sha256=fileHash(bad.path);
    const result=await inspectVideoText({asset:bad});
    assert.equal(result.status,'unknown');
    assert.ok(!JSON.stringify(result).includes(dir));
    const proof=await compareVideoFrames({before:bad,after:asset,samples:[{before:0,after:0}]});
    assert.equal(proof.results[0].changed,null);
  }
  for(const [start,end] of [[0,2],[.7,.5],[0,0],[-1,.05],[NaN,.5]]){
    assert.equal((await inspectVideoText({asset,start,end})).status,'unknown');
  }
  const link=join(dir,'link.mp4');
  await symlink(asset.path,link);
  for(const altered of [{...asset,path:link},{...asset,signature:'changed'},{...asset,sha256:'0'.repeat(64)}]){
    await assert.rejects(inspectVideoText({asset:altered}),/project_asset_changed/);
    await assert.rejects(compareVideoFrames({before:asset,after:altered,samples:[{before:0,after:0}]}),/project_asset_changed/);
  }
  const signal=AbortSignal.abort();
  await assert.rejects(inspectVideoText({asset,signal}),{name:'AbortError'});
  await assert.rejects(compareVideoFrames({before:asset,after:asset,samples:[],signal}),{name:'AbortError'});
});

test('longer local checks yield for cancellation and never confirm out-of-bound comparison rates',async t=>{
  const controller=new AbortController();
  setImmediate(()=>controller.abort());
  await assert.rejects(sampledRegions(Buffer.alloc(288*512*24),288,512,2,12,controller.signal),{name:'AbortError'});
  const {dir}=await fixture(t);
  const path=join(dir,'high-rate.mp4');
  await ffmpeg('-f','lavfi','-i','color=s=96x128:r=200:d=0.5','-threads','1',path);
  const asset={path,type:'video/mp4',sha256:fileHash(path)};
  const report=await compareVideoFrames({before:asset,after:asset,samples:[{before:.49,after:.49}]});
  assert.equal(report.results[0].changed,null);
  assert.ok(report.warnings.length);
});

test('720p stacked Chinese instruction lines are separate local candidates at the requested interval',async t=>{
  const {dir}=await fixture(t);
  const path=join(dir,'step.mp4');
  const font=process.platform==='darwin'?"fontfile='/System/Library/Fonts/Hiragino Sans GB.ttc':":'';
  const lines=[840,886].map(y=>"drawtext="+font+"text='少量补入第三份':x=(w-text_w)/2:y="+y+
    ":fontsize=40:fontcolor=white:borderw=3:bordercolor=black:enable='gte(t,2)*lt(t,2.6666)'");
  await ffmpeg('-f','lavfi','-i','color=c=0x916e34:s=720x1280:r=24:d=3',
    '-vf',lines.join(','),'-c:v','libx264','-threads','1',path);
  const asset={path,type:'video/mp4',sha256:fileHash(path)};
  const report=await inspectVideoText({asset,start:2,end:3});
  assert.equal(report.status,'suspect',JSON.stringify(report));
  assert.ok(report.regions.length>=2,JSON.stringify(report));
  assert.ok(report.regions[0].y<report.regions[1].y);
  for(const b of report.regions){
    assert.ok(b.start>=2&&b.start<2.15&&b.end<=2.76,JSON.stringify(b));
    assert.ok(b.x<.5&&b.x+b.w>.5);
  }
});
