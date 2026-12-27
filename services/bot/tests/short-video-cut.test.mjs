import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {composeShortVideo} from '../projects/short-video-cut.mjs';
const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const ff=(...args)=>execFileSync(bin('ffmpeg'),['-nostdin','-v','error','-xerror',...args],{maxBuffer:8*1024*1024});
function fixtures(t){
  const dir=mkdtempSync(join(tmpdir(),"短视频 ' 导出-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return name=>join(dir,name);
}
function inspect(path,width,height,seconds){
  const {streams}=JSON.parse(execFileSync(bin('ffprobe'),['-v','error','-show_streams','-of','json',path]));
  const [video,audio]=streams;
  assert.equal(video.codec_name,'h264');
  assert.equal(video.width,width);assert.equal(video.height,height);
  assert.equal(video.pix_fmt,'yuv420p');assert.equal(video.avg_frame_rate,'30/1');
  assert.equal(+video.nb_frames,seconds*30);
  assert.equal(audio.codec_name,'aac');
  assert.equal(audio.channels,2);
  assert.equal(+audio.sample_rate,48000);
  for(const s of streams)assert.ok(Math.abs(+s.duration-seconds)<1/30);
  ff('-i',path,'-map','0:v:0','-map','0:a:0','-f','null','-');
}
function inspectCover(path,width,height){
  const {streams}=JSON.parse(execFileSync(bin('ffprobe'),['-v','error','-show_streams','-of','json',path]));
  assert.equal(streams.length,1);
  assert.equal(streams[0].codec_name,'mjpeg');
  assert.equal(streams[0].width,width);
  assert.equal(streams[0].height,height);
  return ff('-i',path,'-frames:v','1','-threads','1','-pix_fmt','rgb24','-f','rawvideo','-');
}
function level(path,time){
  const data=ff('-ss',String(time),'-i',path,'-t','0.08','-ac','1','-ar','16000','-f','s16le','-');
  let peak=0;
  for(let i=0;i<data.length;i+=2)peak=Math.max(peak,Math.abs(data.readInt16LE(i)));
  assert.ok(data.length>1500);
  return peak;
}
function frame(path,time,filter){
  return ff('-ss',String(time),'-i',path,'-vf',filter,'-frames:v','1','-threads','1','-pix_fmt','rgb24','-f','rawvideo','-');
}
function still(path){
  ff('-f','lavfi','-i','color=black:s=108x192','-frames:v','1','-threads','1',path);
}

test('portrait MP4: source offset, tail padding, audio, silent shots, still, Chinese ASS and SRT',async t=>{
  const f=fixtures(t);
  ff('-f','lavfi','-i','color=red:r=24:s=160x90:d=0.5','-f','lavfi','-i','color=blue:r=24:s=160x90:d=0.5',
    '-f','lavfi','-i','sine=frequency=1100:duration=0.8','-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map','[v]','-map','2:a','-c:v','libx264','-c:a','aac',f('有声.mp4'));
  ff('-f','lavfi','-i','color=green:s=90x160:d=0.2:r=25','-an','-c:v','libx264',f('无声.mp4'));
  still(f('图片.png'));
  const shots=[
    {path:f('有声.mp4'),seconds:1,offset:.5,dialogue:'小蓝，你好。'},
    {path:f('无声.mp4'),seconds:1},
    {path:f('图片.png'),seconds:1,dialogue:'字幕测试'},
  ];
  const result=await composeShortVideo({shots,output:f('审阅.mp4'),ratio:'9:16',quality:720,captions:true});
  assert.deepEqual(result,{seconds:3,width:720,height:1280,path:f('审阅.mp4'),subtitlePath:f('审阅.srt'),coverPath:f('审阅.jpg')});
  inspect(result.path,720,1280,3);
  const cover=inspectCover(result.coverPath,720,1280);
  assert.ok(cover[3*(720*640+360)+2]>220);
  assert.ok(cover.subarray(3*720*960,3*720*1160).every(value=>value<10));
  assert.ok(level(result.path,.1)>1000);
  for(const time of [.65,1.3,2.2])assert.ok(level(result.path,time)<5);
  const center='crop=16:16:(iw-16)/2:(ih-16)/2';
  for(const time of [.05,.92])assert.ok(frame(result.path,time,center)[2]>220);
  assert.ok(frame(result.path,1.86,center)[1]>95);
  const text=frame(result.path,2.5,'crop=720:200:0:960');
  assert.ok(text.filter(value=>value>220).length>200);
  assert.equal(readFileSync(result.subtitlePath,'utf8'),
    '1\n00:00:00,000 --> 00:00:01,000\n小蓝，你好。\n\n2\n00:00:02,000 --> 00:00:03,000\n字幕测试\n');
});

test('landscape 1080p: short local audio loops under a still, subtitles can be exported without burning',async t=>{
  const f=fixtures(t);
  still(f('image.jpg'));
  ff('-f','lavfi','-i','sine=frequency=450:duration=0.25','-ar','22050',f('audio.wav'));
  const dialogue='这是一段测试字幕。'.repeat(10);
  const result=await composeShortVideo({output:f('export.mp4'),ratio:'16:9',quality:1080,captions:false,
    shots:[{path:f('image.jpg'),seconds:2,dialogue}],musicPath:f('audio.wav')});
  inspect(result.path,1920,1080,2);
  assert.ok(inspectCover(result.coverPath,1920,1080).every(v=>v<10));
  assert.ok(level(result.path,1.3)>100);
  assert.ok(frame(result.path,1,'scale=256:-2').every(value=>value<10));
  const srt=readFileSync(result.subtitlePath,'utf8');
  assert.match(srt,/00:00:00,000 --> /);
  assert.match(srt,/ --> 00:00:02,000/);
  assert.equal(srt.split('\n').filter(line=>/[\u4e00-\u9fff]/u.test(line)).join(''),dialogue);
});

test('invalid durations, local file restrictions, offsets, existing artifacts, abort and cleanup',async t=>{
  const f=fixtures(t),shot={path:f('still.png'),seconds:1};
  still(shot.path);
  const input={output:f('test.mp4'),ratio:'9:16',quality:720,shots:[shot]};
  for(const values of [{seconds:0},{seconds:16},{seconds:1.2},{subtitle:42},{path:'https://example.com/image.png'}])
    await assert.rejects(composeShortVideo({...input,shots:[{...shot,...values}]}),/short_video_cut_invalid/);
  await assert.rejects(composeShortVideo({...input,shots:Array(21).fill({...shot,seconds:15})}),/short_video_cut_invalid/);
  for(const offset of [-1,Infinity,.3])await assert.rejects(composeShortVideo({...input,shots:[{...shot,offset}]}),/short_video_cut_offset/);
  writeFileSync(f('bad.mp4'),'not a video');
  await assert.rejects(composeShortVideo({...input,shots:[{...shot,path:f('bad.mp4')}]}),/short_video_cut_media/);
  const controller=new AbortController();
  const pending=composeShortVideo({...input,shots:[{...shot,seconds:15}],signal:controller.signal});
  setTimeout(()=>controller.abort(),40);
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(existsSync(input.output),false);
  assert.equal(existsSync(f('test.srt')),false);
  assert.equal(existsSync(f('test.jpg')),false);
  writeFileSync(f('reserved.jpg'),'old-cover');
  await assert.rejects(composeShortVideo({...input,output:f('reserved.mp4')}),/short_video_cut_exists/);
  assert.equal(readFileSync(f('reserved.jpg'),'utf8'),'old-cover');
  assert.equal(existsSync(f('reserved.srt')),false);
  assert.equal(existsSync(f('reserved.mp4')),false);
  assert.ok(!readdirSync(f('.')).some(name=>name.startsWith('.short-video-')));
  writeFileSync(f('test.srt'),'old');
  await assert.rejects(composeShortVideo(input),/short_video_cut_exists/);
  assert.equal(readFileSync(f('test.srt'),'utf8'),'old');
  assert.equal(existsSync(input.output),false);
  writeFileSync(f('a.mp4'),'older');
  await assert.rejects(composeShortVideo({...input,output:f('a.mp4')}),/short_video_cut_exists/);
  assert.equal(readFileSync(f('a.mp4'),'utf8'),'older');
});
test('seek within the last frame after source audio ends, and guard concurrent publication',async t=>{
  const f=fixtures(t);
  ff('-f','lavfi','-i','color=yellow:s=96x64:r=24:d=3','-f','lavfi','-i','sine=frequency=800:duration=0.3',
    '-c:v','libx264','-c:a','aac',f('shot.mp4'));
  const shot={path:f('shot.mp4'),seconds:1,offset:2.99};
  const input={output:f('short.mp4'),shots:[shot],ratio:'16:9',quality:720};
  await assert.rejects(composeShortVideo({...input,shots:[{...shot,offset:3}]}),/short_video_cut_offset/);
  const results=await Promise.allSettled([composeShortVideo(input),composeShortVideo(input)]);
  assert.equal(results.filter(row=>row.status==='fulfilled').length,1);
  assert.equal(results.find(row=>row.status==='rejected').reason.message,'short_video_cut_exists');
  inspect(input.output,1280,720,1);
  inspectCover(f('short.jpg'),1280,720);
  assert.equal(readFileSync(f('short.srt'),'utf8'),'');
  assert.ok(level(input.output,.8)<5);
  assert.ok(frame(input.output,.86,'crop=16:16')[0]>205);
  assert.ok(!readdirSync(f('.')).some(name=>name.startsWith('.short-video-')));
});

test('music mixes with original speech and does not replace its audio stream',async t=>{
  const f=fixtures(t);
  ff('-f','lavfi','-i','color=black:s=160x90:d=1','-f','lavfi','-i','sine=frequency=1000:duration=1',
    '-c:v','libx264','-c:a','aac',f('source.mp4'));
  ff('-f','lavfi','-i','sine=frequency=400:duration=1','-ar','44100',f('score.wav'));
  const result=await composeShortVideo({output:f('review.mp4'),shots:[{path:f('source.mp4'),seconds:1}],
    ratio:'16:9',quality:720,captions:false,musicPath:f('score.wav')});
  const data=ff('-ss','0.3','-i',result.path,'-t','0.15','-ac','1','-ar','16000','-f','s16le','-');
  const amplitude=freq=>{
    let real=0,imaginary=0;
    for(let i=0;i<data.length/2;i++){
      const phase=2*Math.PI*freq*i/16000,value=data.readInt16LE(2*i);
      real+=value*Math.cos(phase);
      imaginary+=value*Math.sin(phase);
    }
    return 4*Math.hypot(real,imaginary)/data.length;
  };
  assert.ok(amplitude(400)>150);
  assert.ok(amplitude(1000)>3*amplitude(400));
});

test('cover skips captioned black shots and blank frames, custom subtitles override or suppress dialogue',async t=>{
  const f=fixtures(t);
  still(f('black.png'));
  ff('-f','lavfi','-i','color=black:s=160x90:r=30:d=0.4','-f','lavfi','-i','color=red:s=160x90:r=30:d=0.6',
    '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]','-map','[v]','-c:v','libx264',f('red.mp4'));
  const shots=[
    {path:f('black.png'),seconds:1,subtitle:'黑场开头',dialogue:'原对白'},
    {path:f('red.mp4'),seconds:1,subtitle:'正式字幕',dialogue:'不采用'},
    {path:f('black.png'),seconds:1,subtitle:'',dialogue:'不要打字幕'},
  ];
  const result=await composeShortVideo({output:f('red-cut.mp4'),shots,ratio:'16:9',quality:720,captions:true});
  const cover=inspectCover(result.coverPath,1280,720);
  assert.ok(cover[0]>220);
  for(let i=1;i<cover.length;i+=3)assert.ok(cover[i]<25);
  assert.equal(readFileSync(result.subtitlePath,'utf8'),
    '1\n00:00:00,000 --> 00:00:01,000\n黑场开头\n\n2\n00:00:01,000 --> 00:00:02,000\n正式字幕\n');
  assert.ok(frame(result.path,.5,'crop=600:160:(iw-600)/2:540').some(v=>v>200));
  assert.ok(frame(result.path,2.5,'crop=600:160:(iw-600)/2:540').every(v=>v<15));
  await assert.rejects(composeShortVideo({output:f('bad.mp4'),ratio:'16:9',quality:720,
    shots:[{...shots[1],method:'motion'}]}),/short_video_cut_media/);
});

test('motion uses a centered eased push on a single image, with no motion on a regular still',async t=>{
  const f=fixtures(t);
  ff('-f','lavfi','-i','color=black:s=320x180,drawbox=x=80:y=45:w=160:h=90:color=white:t=fill',
    '-frames:v','1','-threads','1',f('chart.png'));
  const shot={path:f('chart.png'),seconds:1};
  const result=await composeShortVideo({output:f('push.mp4'),ratio:'16:9',quality:720,
    shots:[{...shot,method:'motion'},{...shot,method:'still'}]});
  inspect(result.path,1280,720,2);
  const row=ff('-i',result.path,'-vf','crop=1280:2:0:360','-pix_fmt','gray','-f','rawvideo','-');
  const width=n=>{
    const scan=row.subarray(n*2560,n*2560+1280);
    const left=scan.findIndex(v=>v>127),right=scan.findLastIndex(v=>v>127);
    assert.ok(Math.abs(1279-left-right)<4);
    return right-left+1;
  };
  const start=width(0),mid=width(15),end=width(29);
  assert.ok(start>=638&&start<=642);
  assert.ok(mid>start+18&&end>mid+18);
  assert.ok(width(3)-start<6&&end-width(26)<6);
  for(let n=30;n<60;n++)assert.ok(Math.abs(width(n)-start)<=2);
  assert.ok(level(result.path,1.2)<5);
});

test('a late MP4 name collision rolls back the JPEG and SRT without replacing another export',async t=>{
  const f=fixtures(t);
  still(f('still.png'));
  const output=f('final.mp4');
  // Wait for the private working directory, after all destination checks have
  // passed. Reserve the movie's name while the external encoder is working.
  let reserved=false;
  const watcher=setInterval(()=>{
    if(readdirSync(f('.')).some(name=>name.startsWith('.short-video-'))){
      clearInterval(watcher);
      writeFileSync(output,'another export',{flag:'wx'});
      reserved=true;
    }
  },5);
  try{
    await assert.rejects(composeShortVideo({output,shots:[{path:f('still.png'),seconds:1}],ratio:'9:16',quality:720}),
      /short_video_cut_exists/);
  }finally{clearInterval(watcher);}
  assert.ok(reserved);
  assert.equal(readFileSync(output,'utf8'),'another export');
  assert.deepEqual(readdirSync(f('.')).sort(),['final.mp4','still.png']);
});
