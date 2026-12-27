import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {composeShortVideo} from '../projects/short-video-cut.mjs';

const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const ff=(...args)=>execFileSync(bin('ffmpeg'),['-nostdin','-v','error','-xerror',...args],{maxBuffer:4*1024*1024});
const probe=path=>JSON.parse(execFileSync(bin('ffprobe'),['-v','error','-show_streams','-of','json',path])).streams;
function fixtures(t){
  const dir=mkdtempSync(join(tmpdir(),"插入镜头 ' -"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return name=>join(dir,name);
}
function clip(path,video,audio){
  ff('-f','lavfi','-i',video,...(audio?['-f','lavfi','-i',audio,'-c:a','pcm_s16le']:[]),'-c:v','libx264',path);
}
const color=name=>'color='+name+':s=90x160:r=24:d=4';
const tone=(hz,gain=0)=>'sine=f='+hz+':d=4:r=48000,volume='+gain+'dB';
const frame=(path,time,filter)=>ff(...(time?['-ss',String(time)]:[]),'-i',path,'-vf',filter,'-frames:v','1','-threads','1','-pix_fmt','rgb24','-f','rawvideo','-');
const sample=(path,time)=>ff('-ss',String(time),'-i',path,'-map','0:a:0','-t','0.25','-ac','1','-ar','16000','-f','s16le','-');
const power=(p,t)=>{
  const data=sample(p,t);
  let sum=0;
  for(let i=0;i<data.length;i+=2)sum+=data.readInt16LE(i)**2;
  return Math.sqrt(sum/(data.length/2));
};
const base={ratio:'9:16',quality:720,fps:24,normalizeAudio:true,dual:true};

test('insert alternate takes at exact boundaries, retain lead voice, timed subtitles, and matching AAC',async t=>{
  const f=fixtures(t);
  clip(f('primary.mov'),color('blue'),'aevalsrc=if(lt(t\\,1)\\,0\\,0.13*sin(2*PI*700*t)):d=4:s=48000');
  clip(f('pickup.mov'),color('red'),tone(1800));
  clip(f('extra.mov'),color('green'));
  const input=[{path:f('primary.mov'),seconds:4,audioStart:1,audioEnd:4,segments:[
    {path:f('pickup.mov'),start:.375,end:3.2,frames:32},
    {path:f('primary.mov'),start:1.5,end:3.8,frames:64},
  ],cues:[{start:.31,end:1.51,text:'第一句？'},{start:2.17,end:3.5,text:'第二句！'}]},{
    path:f('primary.mov'),seconds:4,segments:[
      {path:f('pickup.mov'),start:0,end:20/24,frames:11},
      {path:f('pickup.mov'),start:26/24,end:47/24,frames:11},
      {path:f('extra.mov'),start:57/24,end:91/24,frames:22},
      {path:f('primary.mov'),start:0,end:52/24,frames:52},
    ],suppressBurn:true,cues:[{start:.1,end:1.5,text:'已有文字'}],
  }];
  const saved=structuredClone(input);
  const result=await composeShortVideo({...base,shots:input,coverAt:5.2,output:f('story.mp4')});
  assert.deepEqual(input,saved);
  assert.equal(result.cleanPath,f('story.clean.mp4'));
  const sound=path=>ff('-i',path,'-map','0:a:0','-c:a','copy','-f','adts','-');
  assert.deepEqual(sound(result.path),sound(result.cleanPath));
  for(const p of [result.path,result.cleanPath]){
    const [v,a]=probe(p);
    assert.equal(v.avg_frame_rate,'24/1');
    assert.equal(+v.nb_frames,192);
    assert.equal(+a.duration,8);
    assert.equal(a.channels,2);
    ff('-i',p,'-map','0:v','-map','0:a','-f','null','-');
    const data=ff('-i',p,'-vf','crop=8:8:(iw-8)/2:(ih-8)/2','-pix_fmt','rgb24','-f','rawvideo','-');
    assert.equal(data.length,192*8*8*3);
    const labels=Array.from({length:192},(_,n)=>{
      const i=n*8*8*3;
      return data[i]>180?'R':data[i+1]>80?'G':data[i+2]>180?'B':'?';
    }).join('');
    assert.equal(labels,'R'.repeat(32)+'B'.repeat(64)+'R'.repeat(22)+'G'.repeat(22)+'B'.repeat(52));
  }
  const cover=frame(result.coverPath,0,'crop=16:16:(iw-16)/2:(ih-16)/2');
  assert.ok(cover[1]>80&&cover[0]<20&&cover[2]<20,String(cover.slice(0,4).toJSON().data));
  const textPixels=(path,time)=>{
    const pixels=frame(path,time,'crop=640:160:40:990');
    for(let i=0;i<pixels.length;i+=3)if(Math.min(pixels[i],pixels[i+1],pixels[i+2])>185)return true;
    return false;
  };
  assert.ok(textPixels(result.path,.8)&&textPixels(result.path,2.5));
  assert.ok(!textPixels(result.path,.1)&&!textPixels(result.path,1.85));
  assert.ok(!textPixels(result.path,4.8)&&!textPixels(result.cleanPath,.8));
  assert.equal(readFileSync(result.subtitlePath,'utf8'),
    '1\n00:00:00,310 --> 00:00:01,510\n第一句？\n\n2\n00:00:02,170 --> 00:00:03,500\n第二句！\n\n3\n00:00:04,100 --> 00:00:05,500\n已有文字\n');
  // Independent audio trim skips the first silent second. A 700 Hz signal
  // should cross zero about 350 times in 250 ms even after retiming.
  for(const time of [.3,2.9]){
    const data=sample(result.path,time);
    let count=0;
    for(let i=2;i<data.length;i+=2)if(data.readInt16LE(i-2)*data.readInt16LE(i)<=0)count++;
    assert.ok(Math.abs(count-350)<8,String(count));
    assert.ok(power(result.path,time)>1000);
  }
  assert.ok(power(result.path,4.4)<3);
});

test('normalize measured loudness without raising silent shots, interpolate only the selected region and time',async t=>{
  const f=fixtures(t);
  const visual=color('black')+',drawbox=x=32:y=110:w=26:h=8:color=white:t=fill';
  clip(f('soft.mov'),visual,tone(550,-14));
  clip(f('loud.mov'),visual,tone(550,10));
  clip(f('empty.mov'),color('black'),'anullsrc=d=2');
  const result=await composeShortVideo({...base,output:f('mixed.mp4'),shots:[
    {seconds:2,path:f('soft.mov'),repairs:[{start:0,end:1,x:.28,y:.65,w:.44,h:.15}]},
    {seconds:2,path:f('loud.mov')},{seconds:1,path:f('empty.mov')},
  ]});
  const low=power(result.path,.4),high=power(result.path,2.4);
  assert.ok(Math.abs(20*Math.log10(low/high))<.6,low+' '+high);
  assert.ok(low>1500&&high>1500);
  assert.ok(power(result.path,4.3)<5);
  for(const p of [result.path,result.cleanPath]){
    assert.ok(frame(p,.5,'crop=16:16:352:900').every(v=>v<25));
    assert.ok(frame(p,1.5,'crop=16:16:352:900').every(v=>v>200));
  }
});

test('validate shot clocks, media and subtitle boundaries, never overwrite either variant',async t=>{
  const f=fixtures(t),path=f('source.mov'),output=f('out.mp4');
  clip(path,color('black'));
  const seg={path,start:0,end:1,frames:24};
  const attempt=(shot={},opts={})=>composeShortVideo({...base,output,...opts,shots:[{path,seconds:1,...shot}]});
  for(const opts of [{fps:25},{fps:'24'},{coverAt:1},{coverAt:-1},{dual:1},{normalizeAudio:'true'}])
    await assert.rejects(attempt({},opts),/short_video_cut_invalid/);
  for(const shot of [
    {segments:[]},{segments:[{...seg,path:'https://example.com/b.mp4'}]},
    {segments:[{...seg,frames:23}]},{segments:[{...seg,end:0}]},{segments:[{...seg,end:7}]},
    {segments:[{...seg,start:'0.5'}]},{audioStart:.8,audioEnd:.6},{gainDb:90},{pitchRatio:4},
    {ambience:[{path,start:0,end:1,at:1}]},{ambience:[{path,start:0,end:1,at:0,gainDb:25}]},
    {cues:[{start:0,end:1.1,text:'overrun'}]},{cues:[{start:0,end:.7,text:'x'},{start:.4,end:1,text:'y'}]},
    {cues:[null]},{repairs:[{start:0,end:1,x:0,y:0,w:1,h:1}]},
  ])await assert.rejects(attempt(shot),/short_video_cut_(invalid|duration|offset|dialogue)/);
  writeFileSync(f('out.clean.mp4'),'untouched');
  await assert.rejects(attempt(),/short_video_cut_exists/);
  assert.equal(readFileSync(f('out.clean.mp4'),'utf8'),'untouched');
  assert.deepEqual(readdirSync(f('.')).sort(),['out.clean.mp4','source.mov']);
});

function amplitude(path,time,freq){
  const data=sample(path,time);
  let x=0,y=0;
  for(let i=0;i<data.length/2;i++){
    const wave=2*Math.PI*freq*i/16000,val=data.readInt16LE(2*i);
    x+=Math.cos(wave)*val;
    y+=Math.sin(wave)*val;
  }
  return 4*Math.hypot(x,y)/data.length;
}

test('keep pitch adjustments on the lead track only and place selected ambience on the shot clock',async t=>{
  const f=fixtures(t);
  clip(f('voice.mov'),color('blue'),tone(600));
  clip(f('sound.mov'),color('green'),tone(1300));
  const result=await composeShortVideo({...base,output:f('both.mp4'),shots:[{
    path:f('voice.mov'),seconds:2,pitchRatio:.9,
    ambience:[{path:f('sound.mov'),start:1.9,end:2.65,at:.55,gainDb:-6}],
    segments:[{path:f('sound.mov'),start:1,end:4,frames:48}],dialogue:'环境声与对白独立。',
  }]});
  for(const path of [result.path,result.cleanPath]){
    for(const start of [.15,.75,1.45]){
      const shifted=amplitude(path,start,540);
      assert.ok(shifted>1000&&amplitude(path,start,600)<shifted*.05);
      const ambient=amplitude(path,start,1300);
      assert.ok(start===.75?ambient>500:ambient<60,String(ambient));
    }
  }
});

test('single-frame splice, fast and slow source intervals stay on one clock at 30 fps',async t=>{
  const f=fixtures(t);
  const path=f('rush.mov');
  clip(path,color('black')+",drawbox=x=0:y=0:w=90:h=160:color=white:t=fill:enable='eq(n,24)+between(n,36,47)'");
  const result=await composeShortVideo({...base,fps:30,captions:false,output:f('edl.mp4'),shots:[
    {path,seconds:1,segments:[{path,start:1,end:2,frames:1},
      {path,start:2,end:3,frames:9},{path,start:1.5,end:2,frames:20}]},
  ]});
  assert.equal(result.cleanPath,undefined);
  const scan=ff('-i',result.path,'-vf','crop=4:4:4:4','-pix_fmt','gray','-f','rawvideo','-');
  assert.equal(scan.length,30*16);
  const binary=Array.from({length:30},(_,n)=>scan[n*16]>128?'1':'0').join('');
  assert.equal(binary,'1'+'0'.repeat(9)+'1'.repeat(20));
});

test('H3 temporal repair preserves the voice and saves frame decisions without filesystem paths',async t=>{
  const f=fixtures(t);
  const raw=f('take.mov');
  clip(raw,"color=black:s=576x1024:r=24:d=1,drawbox=x=175:y=783:w=210:h=22:color=white:t=fill:enable='between(n,6,15)'",
    'sine=f=440:d=1:r=48000');
  const result=await composeShortVideo({...base,output:f('cut.mp4'),recordDecisions:true,
    shots:[{path:raw,media:'shot-1',method:'h3',seconds:1,repairs:[{start:.25,end:16/24,x:.27,y:.74,w:.45,h:.08}]}]});
  const [row]=result.decisions;
  assert.equal(row.picture[0].asset,'shot-1');
  assert.deepEqual(row.picture[0].sourceFrames,[0,24]);assert.deepEqual(row.picture[0].outputFrames,[0,24]);
  assert.ok(!JSON.stringify(row).includes(raw));assert.ok(Number.isFinite(row.voice.inputLUFS));
  assert.ok(['temporal','spatial'].includes(row.repair));
  assert.ok(frame(result.path,.4,'crop=16:16:338:982').every(v=>v<25));
  assert.ok(power(result.path,.4)>1200);
  assert.ok(frame(raw,.4,'crop=16:16:270:784').every(v=>v>220));
  assert.ok(!readdirSync(f('')).some(n=>n.includes('repair')||n.startsWith('.short-video-')));
});

test('post-production: independently render three timed tracks and preserve the same clean picture and AAC',async t=>{
  const f=fixtures(t);
  clip(f('raw.mov'),color('black'),tone(440));
  const source=readFileSync(f('raw.mov'));
  const shot={path:f('raw.mov'),media:'raw',seconds:3,dialogue:'忽略原对白',overlays:[
    {kind:'dialogue',text:'Dialogue',start:.25,end:1.75,position:'bottom'},
    {kind:'title',text:'Title',start:0,end:1,position:'top'},
    {kind:'teaching',text:'Step 1',start:.5,end:1.5,position:'middle'},
    {kind:'teaching',text:'DISABLED',start:1,end:3,position:'middle',enabled:false},
    {kind:'teaching',text:'Step 2',start:2,end:3,position:'top'},
  ]};
  const result=await composeShortVideo({...base,output:f('tracks.mp4'),shots:[shot],recordDecisions:true});
  const mask=(path,offset)=>{
    const bytes=frame(path,offset,'scale=180:320');
    return [0,1,2].map(i=>bytes.subarray(i*180*106*3,(i+1)*180*106*3).some(n=>n>118));
  };
  assert.deepEqual(mask(result.path,.75),[true,true,true]);
  assert.deepEqual(mask(result.path,1),[false,true,true]);
  assert.deepEqual(mask(result.path,1.5),[false,false,true]);
  assert.deepEqual(mask(result.path,2.5),[true,false,false]);
  assert.deepEqual(mask(result.cleanPath,.75),[false,false,false]);
  assert.equal(result.decisions[0].overlays.length,4);
  assert.ok(!JSON.stringify(result.decisions).includes(f('raw.mov')));
  const srt=readFileSync(result.subtitlePath,'utf8');
  assert.doesNotMatch(srt,/忽略原对白|DISABLED/);
  assert.match(srt,/00:00:00,500 --> 00:00:01,500\nStep 1/);
  assert.match(srt,/00:00:02,000 --> 00:00:03,000\nStep 2/);
  const muted=await composeShortVideo({...base,output:f('no-dialogue.mp4'),shots:[shot],captions:false});
  assert.deepEqual(mask(muted.path,.75),[true,true,false]);
  assert.deepEqual(mask(muted.cleanPath,.75),[false,false,false]);
  assert.equal(readFileSync(muted.subtitlePath,'utf8'),srt);
  const audio=path=>ff('-i',path,'-map','0:a:0','-c:a','copy','-f','adts','-');
  assert.deepEqual(audio(muted.path),audio(result.cleanPath));
  assert.deepEqual(audio(muted.cleanPath),audio(muted.path));
  assert.deepEqual(readFileSync(shot.path),source);
});

test('post-production: a suspected band mutes only its time window and stops at the shot boundary',async t=>{
  const f=fixtures(t);
  const path=f('raw.mov');clip(path,color('black'));
  const eighth={path,seconds:3,dialogue:'Add a third',audit:{captionCandidates:[{start:2,end:2.67}],embeddedText:'suspect'}};
  const ninth={path,seconds:1,dialogue:'Next'};
  const result=await composeShortVideo({...base,output:f('intervals.mp4'),shots:[eighth,ninth],recordDecisions:true});
  const lit=time=>frame(result.path,time,'crop=640:160:40:990').some(n=>n>180);
  assert.ok(lit(1.5));assert.ok(!lit(2));assert.ok(!lit(2.5));assert.ok(lit(2.8));assert.ok(lit(3));
  assert.deepEqual(result.decisions[0].overlays.map(({start,end})=>[start,end]),[[0,2],[2.67,3]]);
  assert.deepEqual(result.decisions[1].overlays.map(({start,end})=>[start,end]),[[0,1]]);
  assert.equal(readFileSync(result.subtitlePath,'utf8'),
    '1\n00:00:00,000 --> 00:00:03,000\nAdd a third\n\n2\n00:00:03,000 --> 00:00:04,000\nNext\n');
});
