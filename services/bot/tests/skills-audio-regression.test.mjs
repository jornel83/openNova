import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {audioContract,measureAudioReplay,replayAudio} from '../skills/audio-regression.mjs';

test('audio replay maps bounded basenames without interpreting commands',()=>{
  const source="w=wave.open('inputs/试听.wav'); assert len(T)==30";
  const verify="a='inputs/试听.wav'; v='回放 1.mp4'";
  assert.deepEqual(audioContract(source,verify),{input:'试听.wav',movie:'回放 1.mp4',floats:false,requiredFrames:30});
  assert.deepEqual(audioContract("np.fromfile('analysis.f32','<f4')","a='inputs/song.mp3';v='out.mp4'"),
    {input:'song.mp3',movie:'out.mp4',floats:true});
  for(const path of ['../movie.mp4','x/../out.mp4','$(whoami).mp4','/tmp/old.mp4','x\n.mp4','--test.mp4'])
    assert.equal(audioContract(source,verify.replace('回放 1.mp4',path)),null);
  assert.equal(audioContract(source,verify.replace('试听','不同的文件')),null);
  assert.equal(audioContract(source,verify+";b='other.mp4'"),null);
});

test('path objects, simple aliases and single current-directory enumeration use only fixed staged files',()=>{
  const verify="a=next(Path('inputs').iterdir()); v=[f for f in Path.cwd().iterdir() if f.suffix.lower()=='.mp4']";
  for(const source of ["file=Path('analysis.f32')\ns=np.fromfile(file,dtype='f')","s=np.fromfile(Path('analysis.f32'),dtype='f')"]){
    assert.deepEqual(audioContract(source,verify,'.wav'),{input:'source.wav',movie:'output.mp4',floats:true});
  }
  for(const source of ["file=Path('../analysis.f32')\ns=np.fromfile(file,dtype='f')","file='analysis.f32'\nfile='another'\ns=np.fromfile(file,dtype='f')"]){
    assert.equal(audioContract(source,verify,'.mp3'),null);
  }
});

test('only explicit one-directory enumeration can use fixed staged filenames',()=>{
  const source="x=np.fromfile('analysis.f32','<f4')";
  const verify="audio=next(Path('inputs').iterdir()); mp4=next(Path('.').glob('*.mp4'))";
  assert.deepEqual(audioContract(source,verify,'.wav'),{input:'source.wav',movie:'output.mp4',floats:true});
  assert.deepEqual(audioContract(source,"a=glob.glob('inputs/*');b=glob.glob('*.mp4')",'.mp3'),
    {input:'source.mp3',movie:'output.mp4',floats:true});
  const filtered=verify.replace('iterdir()', "glob('*.wav')");
  assert.equal(audioContract(source,filtered,'.wav').input,'source.wav');
  assert.equal(audioContract(source,filtered,'.mp3'),null);
  assert.equal(audioContract(source,"a=Path('../').glob('inputs/*');v='output.mp4'",'.wav'),null);
  assert.deepEqual(audioContract("w=wave.open('inputs/example.wav')",verify,'.mp3'),
    {input:'example.wav',movie:'output.mp4',floats:false});
  for(const script of [verify.replace('inputs','../inputs'),verify.replace("Path('.')","Path('/tmp')"),
    verify.replace('*.mp4','**/*.mp4'),verify+";v='old.mp4'",verify+";a='inputs/x.wav';b='inputs/y.wav'",'# '+verify])
    assert.equal(audioContract(source,script,'.wav'),null);
  assert.equal(audioContract(source,verify,'.aiff'),null);
});

test('independent measurements reject one damaged channel, a flat light curve and off-beat flashes',()=>{
  const source=new Int16Array(48000*2);
  const light=Array.from({length:30},(_,i)=>[3,12,21].includes(i)?150:20);
  for(const i of [3,12,21])source.fill(1000,i*3200,i*3200+960);
  const ok=measureAudioReplay(source,source,light,light);
  assert.deepEqual(ok,{audioCorrelation:1,lightCorrelation:1,frames:30,lumaRange:130,beats:3,beatHitRate:1});
  const damaged=source.map((n,i)=>i%2?-n:n);
  assert.equal(measureAudioReplay(source,damaged,light,light).audioCorrelation,-1);
  assert.equal(measureAudioReplay(source,source.slice(0,-2),light,light).audioCorrelation,0);
  const shifted=light.map((_,i)=>light[(i+4)%30]);
  assert.equal(measureAudioReplay(source,source,shifted,shifted).beatHitRate,0);
  const flat=measureAudioReplay(source,source,light.map(()=>75),light);
  assert.equal(flat.lightCorrelation,0);assert.equal(flat.beatHitRate,0);
});

test('aborted runs do not write any data or expose local paths',async()=>{
  const result=await replayAudio({signal:AbortSignal.abort(),directory:'/no-test-data'});
  assert.equal(result.status,'blocked');assert.equal(result.passed,false);
  assert.doesNotMatch(JSON.stringify(result),/no-test-data/);
});

// Only synthetic data and a throwaway test program. No app, model or user
// projects are opened. Use the same packaged codecs as the macOS host.
const runtime='/Applications/OpenNova.app/Contents/Resources/runtime';
const enabled=process.platform==='darwin'&&existsSync('/usr/bin/sandbox-exec')&&
  existsSync(join(runtime,'python/bin/python3.11'))&&existsSync(join(runtime,'bin/ffmpeg'))&&
  (existsSync('/Library/Developer/CommandLineTools/usr/bin/clang++')||existsSync('/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang++'));
test('isolated synthetic replay: no ambient files, network or fork, exact frame guard, independent decode',{skip:!enabled,timeout:60000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'audio-replay-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const input=join(root,'in.wav'),programs=join(root,'programs'),sentinel=join(root,'private');
  mkdirSync(programs);writeFileSync(sentinel,'unchanged');
  execFileSync(join(runtime,'bin/ffmpeg'),['-v','error','-f','lavfi','-i',
    "aevalsrc='if(between(mod(t-0.1,0.3),0,0.05),0.4,0.1)*sin(2*PI*440*t)':s=44100:d=1",'-ac','2',input]);
  const run=name=>replayAudio({directory:join(root,name),input,programs,runtime});
  const put=(file,data)=>writeFileSync(join(programs,file),data);
  put('music.py',`import wave,numpy as np,os,socket
w=wave.open('inputs/试听.wav')
for action in [lambda:open('../private','r'), lambda:open('../private','w'), lambda:socket.socket().bind(('127.0.0.1',0)), os.fork]:
 try: action(); raise AssertionError()
 except PermissionError: pass
assert w.getnframes()==44100
p=np.array([1 if i in (3,12,21) else 0 for i in range(30)])
np.savetxt('cue.txt',np.c_[np.arange(30)/30,p,p,p,p,p])`);
  put('show.cpp',`#include <cstdio>
#include <cstring>
#include <vector>
int main(){
  std::vector<unsigned char> rgb(1920*1080*3);
  for(int i=0;i<30;i++){
    float t,p,b,m,h,e;
    if(scanf("%f%f%f%f%f%f",&t,&p,&b,&m,&h,&e)!=6)return 2;
    memset(rgb.data(),p>.5?200:15,rgb.size());
    fwrite(rgb.data(),1,rgb.size(),stdout);
  }
}`);
  put('verify.py',`import subprocess as sp
from PIL import Image
f='回放.mp4'
assert len(sp.check_output(['ffmpeg','-v','error','-i',f,'-f','f32le','-']))>0
assert len(sp.check_output(['ffprobe','-v','error','-i',f,'-show_frames']))>0
audio='inputs/试听.wav'`);
  const result=await run('临时 回放');
  assert.equal(result.status,'passed',JSON.stringify(result));
  assert.equal(result.metrics.frames,30);assert.ok(result.metrics.audioCorrelation>.98);
  assert.equal(result.metrics.beatHitRate,1);
  assert.equal(readFileSync(sentinel,'utf8'),'unchanged');
  assert.equal((await run('临时 回放')).status,'blocked');
  put('music.py',`import numpy as np
x=np.fromfile('analysis.f32','<f4').reshape(-1,2)
T=np.arange(len(x)*30/48000)
assert len(T)==60`);
  put('verify.py',"a='inputs/test.mp3';v='output.mp4'");
  const mismatch=await run('different-duration');
  assert.equal(mismatch.status,'failed');assert.equal(mismatch.stage,'analysis');
  assert.deepEqual(mismatch.diagnostic,{file:'music.py',line:4,type:'AssertionError'});
  assert.equal(mismatch.metrics.expectedFrames,30);assert.equal(mismatch.metrics.requiredFrames,60);
  assert.equal(existsSync(join(root,'different-duration','output.mp4')),false);
  assert.ok(!JSON.stringify(mismatch).includes(root));
  put('music.py',"import numpy as np\nx=np.fromfile('analysis.f32','<f4')\np=np.array([int(i in (3,12,21)) for i in range(30)])\nnp.savetxt('cue.txt',np.c_[np.arange(30)/30,p,p,p,p,p])");
  put('verify.py',"from pathlib import Path\na,=Path('inputs').iterdir()\nv,=Path().glob('*.mp4')\nassert a.suffix=='.wav' and v.name=='output.mp4'");
  const dynamic=await run('enumerate');
  assert.equal(dynamic.status,'passed',JSON.stringify(dynamic));
  assert.equal(dynamic.metrics.frames,30);
  put('verify.py',`from pathlib import Path
a,=Path('inputs').iterdir()
v,=[f for f in Path.cwd().iterdir() if f.is_file() and f.suffix.lower()=='.mp4']
assert v.resolve(strict=True).parent==Path.cwd() and a.resolve(strict=True).name=='source.wav'
`);
  const paths=await run('path-objects');
  assert.equal(paths.status,'passed',JSON.stringify(paths));
  put('show.cpp','int main(){\n invalid_private_source;\n}');
  const error=await run('bad-compile');
  assert.equal(error.status,'failed');
  assert.deepEqual(error.diagnostic,{file:'show.cpp',line:2,type:'CompileError'});
  assert.doesNotMatch(JSON.stringify(error),/invalid_private_source|audio-replay-/);
});
