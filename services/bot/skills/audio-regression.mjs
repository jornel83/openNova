/** Re-run the unmodified stereo music → RGB24 light-show contract.
 * Treat both snapshots as untrusted. No shell, project mounts or inherited environment.
 * A missing isolation capability is an inconclusive trial, never a fallback to normal execution.
 */
import {spawn} from 'node:child_process';
import {closeSync,constants,existsSync,fstatSync,copyFileSync,mkdirSync,openSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,extname,isAbsolute,join} from 'node:path';

const MiB=1024*1024,rate=48000,fps=30,pixels=80*45,frameBytes=1920*1080*3;
const sandbox='/usr/bin/sandbox-exec';
const round=n=>Number(n.toFixed(5));
const quote=paths=>paths.map(path=>JSON.stringify(path)).join(' ');
const stageNames={prepare:'准备',decode:'音频解码',analysis:'音乐分析',compile:'渲染器编译',render:'渲染封装',verify:'自带校验',measure:'独立复核'};
const safeName=String.raw`[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.+ -]{0,99}`;

function regular(path,max){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size>max||stat.size===0)throw Error('invalid_file');
    const bytes=readFileSync(fd);
    if(bytes.length!==stat.size)throw Error('file_changed');
    return bytes;
  }finally{closeSync(fd);}
}
function literalName(text,pattern,fallback=null){
  const names=[...text.matchAll(new RegExp(pattern,'gu'))].map(match=>match[1]);
  if(!names.length)return fallback;
  return new Set(names).size===1?names[0]:null;
}

// An enumerating script sees a single staged track and the one host-encoded
// movie. Never run glob patterns from the script or choose from its outputs.
function enumeratesInputs(text,track){
  if(!track)return false;
  if(/\bos\.(?:listdir|scandir)\(\s*['"]inputs\/?['"]\s*\)/.test(text)||
     /\bPath\(\s*['"]inputs\/?['"]\s*\)\.iterdir\(\s*\)/.test(text))return true;
  const pattern=/(?:^|[^.\w])(?:(?:pathlib\.)?Path\(\s*['"]inputs\/?['"]\s*\)\.glob\(\s*['"]|(?:glob\.glob|glob)\(\s*['"]inputs\/)\*(\.(?:wav|mp3|\*))?['"]\s*\)/gm;
  return [...text.matchAll(pattern)].some(([,suffix])=>!suffix||suffix==='.*'||suffix===extname(track));
}
function enumeratesMovie(text){
  if(/\bPath(?:\.cwd\(\)|\(\s*(?:['"]\.['"])?\s*\))\.iterdir\(\s*\)/.test(text)&&
     /\.suffix(?:\.lower\(\))?\s*==\s*['"]\.mp4['"]/i.test(text))return true;
  return /(?:^|[^.\w])(?:glob\.glob|glob|(?:pathlib\.)?Path\(\s*(?:['"]\.['"])?\s*\)\.glob)\(\s*['"]\*\.mp4['"]\s*\)/m.test(text);
}

// Resolve a literal or its unambiguous local alias, without evaluating Python.
// No inferred path is ever opened. Only the fixed, staged analysis input is used.
function usesFloatInput(text){
  const literal=/^(?:(?:pathlib\.)?Path\(\s*['"]analysis\.f32['"]\s*\)|['"]analysis\.f32['"])$/;
  for(const match of text.matchAll(/\b(?:np|numpy)\.(?:fromfile|memmap)\(\s*([^,\n]+?)\s*(?=,|\)\s*(?:\.|$))/gm)){
    const arg=match[1];
    if(literal.test(arg))return true;
    if(!/^[a-zA-Z_]\w*$/.test(arg))continue;
    const names=[...text.matchAll(/(?:^|;)[ \t]*([a-zA-Z_]\w*)[ \t]*=(?!=)[ \t]*([^;\n#]+)/gm)].filter(m=>m[1]===arg);
    if(names.length===1&&names[0].index<match.index&&literal.test(names[0][2].trim()))return true;
  }
  return false;
}
// Extract *filenames*, never arguments or command lines, from a small known interface.
export function audioContract(analysis,verify,extension){
  analysis=analysis.replace(/^[ \t]*#.*$/gm,'');
  verify=verify.replace(/^[ \t]*#.*$/gm,'');
  const wave=literalName(analysis,String.raw`wave\.open\(\s*['"]inputs/(${safeName}\.wav)['"]`);
  const floats=usesFloatInput(analysis);
  const track=wave||(['.wav','.mp3'].includes(extension)?'source'+extension:null);
  const discover=enumeratesMovie(verify);
  const input=literalName(verify,String.raw`['"]inputs/(${safeName}\.(?:wav|mp3))['"]`,enumeratesInputs(verify,track)?track:null);
  const movie=literalName(verify,String.raw`['"](${safeName}\.mp4)['"]`,discover?'output.mp4':null);
  if(discover&&movie!=='output.mp4')return null;
  if(!input||!movie||!!wave===floats||wave&&wave!==input)return null;
  const frames=Number(/\bassert\s+len\(T\)\s*==\s*([1-9]\d{0,5})\b/.exec(analysis)?.[1]);
  return {input,movie,floats,...frames?{requiredFrames:frames}:{}};
}

// Error text and absolute paths stay local. Preserve only bounded locations
// from a known source and allowlisted error types in the test receipt.
function sourceDiagnostic(stderr,cwd,file){
  if(file==='show.cpp'){
    const loc=/^show\.cpp:([1-9]\d{0,5}):\d+: (?:fatal )?error:/m.exec(stderr);
    if(loc)return {file,line:Number(loc[1]),type:'CompileError'};
  }else if(file==='music.py'||file==='verify.py'){
    const loc=[...stderr.matchAll(/^  File "([^"\r\n]+)", line ([1-9]\d{0,5})\b/gm)]
      .findLast(m=>m[1]===file||m[1]===join(cwd,file));
    const type=/^(AssertionError|ValueError|NameError|SyntaxError|TypeError|IndexError|IndentationError|KeyError|ZeroDivisionError|FileNotFoundError|RuntimeError|UnboundLocalError|OverflowError|AttributeError|OSError|subprocess\.CalledProcessError)(?:$|:)/m.exec(stderr)?.[1];
    if(loc&&type)return {file,line:Number(loc[2]),type};
  }
}

function compiler(){
  const xcode='/Applications/Xcode.app/Contents/Developer',clt='/Library/Developer/CommandLineTools';
  return [
    {root:clt,bin:join(clt,'usr/bin'),sdk:join(clt,'SDKs/MacOSX.sdk')},
    {root:xcode,bin:join(xcode,'Toolchains/XcodeDefault.xctoolchain/usr/bin'),sdk:join(xcode,'Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk')}
  ].find(dev=>existsSync(dev.sdk)&&existsSync(join(dev.bin,'clang++'))&&existsSync(join(dev.bin,'ld')));
}

// Only the verifier and compiler may create subprocesses. Descendants stay in
// the same kill group. Writes are limited to named outputs or the compiler's
// empty private build dir. No interpreter gets write access to a script or input.
function sandboxed({cwd,runtime,dev,abort},exe,args,{write=[],compile=false,verify=false,stream=false,feed=false,limit=MiB}={}){
  abort.throwIfAborted();
  const build=join(cwd,'build'),bin=join(runtime,'bin');
  const execs=[exe,...compile?[join(dev.bin,'ld')]:[],...verify?[join(bin,'ffmpeg'),join(bin,'ffprobe')]:[]];
  // Path.resolve checks the metadata of each exact ancestor. Never grant
  // listing, content reads, or access to any of their other descendants.
  const parents=[];
  for(let path=dirname(cwd);path!==dirname(path);path=dirname(path))parents.push(path);
  const profile=`(version 1)(deny default)
    (import "dyld-support.sb")
    (allow sysctl-read)
    (allow file-read-metadata (literal ${quote(parents)}))
    (allow file-read* (subpath "/usr/lib" "/usr/share" "/System/Library" ${quote([runtime,cwd,...compile?[dev.root]:[]])})
      (literal "/dev/null" "/dev/urandom" "/dev/random"))
    (allow file-write* (literal "/dev/null" ${quote(write.map(file=>join(cwd,file)))}) ${compile?'(subpath '+quote([build])+')':''})
    (allow process-exec (literal ${quote(execs.map(path=>realpathSync(path)))}))
    ${compile||verify?'(allow process-fork)':''}
    (deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))`;
  const env={HOME:cwd,TMPDIR:build,PATH:compile?dev.bin:bin,LANG:'en_US.UTF-8',OPENBLAS_NUM_THREADS:'1',VECLIB_MAXIMUM_THREADS:'1'};
  // Set a hard per-file ceiling *inside* the sandbox before executing Python
  // source. The verifier's codec children inherit it too. Pipes are uncapped.
  const launch=exe===join(runtime,'python/bin/python3.11')?
    ['-I','-B','-S','-c','import os,resource,sys;resource.setrlimit(resource.RLIMIT_FSIZE,(16777216,16777216));os.execv(sys.argv[1],sys.argv[1:])',exe]:[];
  const child=spawn(sandbox,['-p',profile,exe,...launch,...args],{cwd,detached:true,env,stdio:[feed?'pipe':'ignore','pipe','pipe']});
  const kill=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{}};
  const out=[],err=[];
  let bytes=0,errorBytes=0,overflow=false,failed=false;
  const done=new Promise((resolve,reject)=>{
    abort.addEventListener('abort',kill,{once:true});
    child.once('error',()=>{failed=true;kill();});
    child.once('exit',kill);
    child.stdout.on('data',buffer=>{
      bytes+=buffer.length;
      if(bytes>limit){overflow=true;kill();}
      else if(!stream)out.push(buffer);
    });
    child.stderr.on('data',buffer=>{
      errorBytes+=buffer.length;
      if(errorBytes>128*1024){overflow=true;kill();}else err.push(buffer);
    });
    child.once('close',code=>{
      abort.removeEventListener('abort',kill);
      const error=Buffer.concat(err).toString();
      if(abort.aborted||failed||overflow||/sandbox-exec:|Operation not permitted|ModuleNotFoundError|PermissionError:/.test(error))return reject(Error('sandbox_unavailable'));
      const diagnostic=code===0?undefined:sourceDiagnostic(error,cwd,compile?'show.cpp':args.at(-1));
      resolve({ok:code===0,bytes,stdout:Buffer.concat(out),assertion:/^AssertionError\b/m.test(error),diagnostic});
    });
  });
  return {child,kill,done};
}

function correlation(count,left,right){
  let x=0,y=0,xx=0,yy=0,xy=0;
  for(let i=0;i<count;i++){
    const a=left(i),b=right(i);
    x+=a;y+=b;xx+=a*a;yy+=b*b;xy+=a*b;
  }
  const value=(count*xy-x*y)/Math.sqrt((count*xx-x*x)*(count*yy-y*y));
  return Number.isFinite(value)?round(value):0;
}

// Measure onsets from source PCM independently of the skill's cue list.
// Match each prominent 10 ms rise to at most one local brightness peak.
function beatMatches(pcm,light){
  const power=[],step=rate/100;
  for(let i=0;i+step*2<=pcm.length;i+=step*2){
    let energy=0;
    for(let j=i;j<i+step*2;j++)energy+=pcm[j]**2;
    power.push(Math.sqrt(energy/(step*2)));
  }
  const rises=power.map((p,i)=>({i,delta:p-(power[i-1]??p)})).sort((a,b)=>b.delta-a.delta);
  const onsets=[];
  for(const row of rises){
    if(row.delta<=0||row.delta<rises[0].delta*.25||onsets.length>=power.length/30)break;
    if(onsets.every(i=>Math.abs(i-row.i)>16))onsets.push(row.i);
  }
  const peaks=new Set(light.flatMap((v,i)=>v>light[i-1]&&v>=light[i+1]?[i]:[]));
  let hits=0;
  for(const onset of onsets){
    let distance=.100001,match;
    for(const i of peaks){const d=Math.abs(i/fps-onset/100);if(d<distance){match=i;distance=d;}}
    if(match!==undefined){peaks.delete(match);hits++;}
  }
  return {beats:onsets.length,beatHitRate:onsets.length?round(hits/onsets.length):0};
}

// Source/output PCM are 48 kHz stereo, and the luma sequence is decoded
// independently from the produced MP4. Never trust the program's own scores.
export function measureAudioReplay(source,decoded,light,pulse){
  const samples=source.length/2;
  const audioCorrelation=decoded.length<source.length||decoded.length-source.length>rate*.1?0:
    Math.min(...[0,1].map(c=>correlation(samples,i=>source[i*2+c],i=>decoded[i*2+c])));
  const lightCorrelation=light.length===pulse.length?correlation(light.length,i=>pulse[i],i=>light[i]):0;
  return {frames:light.length,audioCorrelation,lightCorrelation,lumaRange:light.length?round(Math.max(...light)-Math.min(...light)):0,...beatMatches(source,light)};
}

async function render(ctx,track,frames,cue){
  const output=join(ctx.cwd,'output.mp4'),renderer=join(ctx.cwd,'build','show');
  const encoder=sandboxed(ctx,join(ctx.runtime,'bin/ffmpeg'),['-nostdin','-v','error','-xerror','-f','rawvideo','-pix_fmt','rgb24','-s','1920x1080','-r',String(fps),'-i','pipe:0',
    '-i',track,'-map','0:v:0','-map','1:a:0','-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast','-crf','17','-c:a','aac','-b:a','256k','-fs',String(256*MiB),output],{feed:true,write:['output.mp4']});
  let raw;
  try{
    raw=sandboxed(ctx,renderer,[],{feed:true,stream:true,limit:(frames+1)*frameBytes});
    encoder.child.stdin.on('error',raw.kill);
    encoder.child.once('exit',raw.kill);
    raw.child.stdin.on('error',raw.kill);
    raw.child.stdout.pipe(encoder.child.stdin);
    raw.child.stdin.end(cue);
    const [rgb,mp4]=await Promise.all([raw.done,encoder.done]);
    return {frames:rgb.bytes/frameBytes,ok:rgb.ok&&mp4.ok&&rgb.bytes===frames*frameBytes};
  }finally{
    raw?.kill();encoder.kill();
    await Promise.allSettled([raw?.done,encoder.done]);
  }
}

function pulseColumn(cue){
  return cue.toString('utf8').trim().split(/\r?\n/).map((row,i)=>{
    const data=row.trim().split(/\s+/).map(Number);
    if(data.length!==6||!data.every(Number.isFinite)||Math.abs(data[0]-i/fps)>1e-5)throw Error('invalid_cue');
    return data[1];
  });
}

export async function replayAudio({directory,input,programs,signal,runtime=dirname(dirname(process.execPath))}){
  const started=Date.now(),adaptations=[],metrics={};
  const abort=AbortSignal.any([AbortSignal.timeout(300000),...signal?[signal]:[]]);
  let stage='prepare';
  const result=(status,reason)=>({passed:status==='passed',status,stage,reason,adaptations,metrics,durationMs:Date.now()-started});
  const blocked=reason=>result('blocked',reason);
  const failed=(reason,diagnostic)=>({...result('failed',reason),...(diagnostic?{diagnostic}:{})});
  try{
    abort.throwIfAborted();
    if(process.platform!=='darwin'||!existsSync(sandbox))return blocked('本机不具备隔离执行条件');
    const dev=compiler();
    if(!dev)return blocked('未安装可用的本地 C++ 工具链');
    if(![directory,input,programs,runtime].every(isAbsolute)||!(/\.(wav|mp3)$/i.test(input)))return blocked('需要本地 WAV 或 MP3 副本');
    const source=Object.fromEntries(['music.py','show.cpp','verify.py'].map(file=>[file,regular(join(programs,file),256*1024)]));
    const contract=audioContract(source['music.py'].toString(),source['verify.py'].toString(),extname(input).toLowerCase());
    if(!contract)return blocked('该程序没有支持的分析、渲染和校验输入接口');
    mkdirSync(directory,{mode:0o700});
    const cwd=realpathSync(directory),ctx={cwd,runtime:realpathSync(runtime),dev,abort};
    const put=(file,content)=>writeFileSync(join(cwd,file),content,{flag:'wx',mode:0o400});
    for(const [file,bytes] of Object.entries(source))put(file,bytes);
    mkdirSync(join(cwd,'inputs'));mkdirSync(join(cwd,'build'));
    const track='inputs/'+contract.input;
    const original='source'+extname(input).toLowerCase(),audio=regular(input,64*MiB);
    put(original,audio);
    const python=join(ctx.runtime,'python/bin/python3.11'),ffmpeg=join(ctx.runtime,'bin/ffmpeg');
    const run=async(exe,args,options)=>sandboxed(ctx,exe,args,options).done;
    const decode=async(file,args,options)=>{const r=await run(ffmpeg,['-v','error','-xerror','-nostdin','-i',file,...args],options);if(!r.ok)throw Error('decode_failed');return r.stdout;};
    const pcm=async(file)=>{
      const bytes=await decode(file,['-map','0:a:0','-ac','2','-ar',String(rate),'-f','s16le','pipe:1'],{limit:24*MiB});
      if(!bytes.length||bytes.length%4)throw Error('invalid_pcm');
      return new Int16Array(bytes.buffer,bytes.byteOffset,bytes.length/2);
    };
    stage='decode';
    const reference=await pcm(original);
    metrics.inputSeconds=round(reference.length/2/rate);
    metrics.expectedFrames=Math.ceil(reference.length/2*fps/rate);
    if(contract.requiredFrames)metrics.requiredFrames=contract.requiredFrames;
    if(contract.floats){
      put(track,audio);
      await decode(original,['-map','0:a:0','-ac','2','-ar',String(rate),'-f','f32le','analysis.f32'],{write:['analysis.f32']});
      adaptations.push('原声副本映射至校验文件名，另解码为 48 kHz 双声道浮点分析数据');
    }else{
      await decode(original,['-map','0:a:0','-ac','2','-ar','44100','-c:a','pcm_s16le',track],{write:[track]});
      adaptations.push('映射文件名并统一为 44.1 kHz 双声道 PCM WAV');
    }
    stage='analysis';
    const analysis=await run(python,['-I','-B','music.py'],{write:['cue.txt','strong.txt','hits.txt']});
    if(!analysis.ok){
      if(analysis.assertion&&metrics.requiredFrames&&metrics.expectedFrames!==metrics.requiredFrames)
        return failed('音乐分析断言失败，原曲对应 '+metrics.expectedFrames+' 帧，脚本固定要求 '+metrics.requiredFrames+' 帧',analysis.diagnostic);
      return failed(analysis.assertion?'音乐分析断言失败':'音乐分析程序执行失败',analysis.diagnostic);
    }
    const cue=regular(join(cwd,'cue.txt'),2*MiB),pulse=pulseColumn(cue);
    metrics.analysisFrames=pulse.length;
    if(pulse.length!==metrics.expectedFrames)return failed('分析时间轴和原曲时长不一致');
    stage='compile';
    const compile=await run(join(dev.bin,'clang++'),['-no-canonical-prefixes','-isysroot',dev.sdk,'-std=c++17','-O2','show.cpp','-o','build/show'],{compile:true});
    if(!compile.ok)return failed('渲染器未能编译',compile.diagnostic);
    stage='render';
    const rendered=await render(ctx,track,pulse.length,cue);
    metrics.renderFrames=rendered.frames;
    if(!rendered.ok)return failed('渲染或封装失败，预期 '+pulse.length+' 帧，实际输出 '+rendered.frames+' 帧');
    stage='verify';
    if(contract.movie!=='output.mp4')copyFileSync(join(cwd,'output.mp4'),join(cwd,contract.movie),constants.COPYFILE_FICLONE|constants.COPYFILE_EXCL);
    const preview=literalName(source['verify.py'].toString(),String.raw`\.save\(\s*['"](${safeName}\.png)['"]`);
    const verify=await run(python,['-I','-B','verify.py'],{verify:true,write:preview?[preview]:[]});
    stage='measure';
    const decoded=await pcm('output.mp4');
    const gray=await decode('output.mp4',['-map','0:v:0','-vf','scale=80:45:flags=area','-pix_fmt','gray','-f','rawvideo','pipe:1'],{limit:16*MiB});
    if(gray.length%pixels)throw Error('invalid_frames');
    const light=[];
    for(let offset=0;offset<gray.length;offset+=pixels){
      let sum=0;for(let i=offset;i<offset+pixels;i++)sum+=gray[i];
      light.push(sum/pixels);
    }
    Object.assign(metrics,measureAudioReplay(reference,decoded,light,pulse));
    if(!verify.ok){stage='verify';return failed('技能自带校验未通过',verify.diagnostic);}
    if(metrics.frames!==metrics.expectedFrames)return failed('成片帧数与原曲时长不一致');
    if(metrics.audioCorrelation<.98)return failed('原声双声道最低相关系数低于 0.98 或样本时长异常');
    if(metrics.lightCorrelation<.30||metrics.lumaRange<5)return failed('灯光与脉冲相关系数低于 0.30 或亮度跨度不足 5');
    if(metrics.beats<2)return blocked('原声可检测强起音不足，无法核对亮峰');
    if(metrics.beatHitRate<.4)return failed('原声强起音与灯光亮峰在 100 毫秒内的匹配率低于 40%');
    return result('passed','本轮按快照原样执行，分析、编译、渲染、自带校验与独立复核均通过');
  }catch{
    return blocked(abort.aborted?'回归已取消或超时':stageNames[stage]+'阶段无法完成，未取得可用的隔离测试证据');
  }
}
