/** Sample only verified, local file copies. Frame IDs are chronological and the
 * labels are approximate times on a resampled clock, not exact scene boundaries. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const run=promisify(execFile);
const cell=48*32;
export function chooseMoments(pixels,duration,pageSeconds=45){
  const count=pixels.length/cell;
  if(!Number.isInteger(count)||count<3||count>1200)throw Error('sample');
  const scores=[0],distance=Math.max(1,Math.round(count/duration*.6));
  for(let n=1;n<count;n++){
    let change=0;
    for(let i=n*cell;i<(n+1)*cell;i++)change+=Math.abs(pixels[i]-pixels[i-cell]);
    scores.push(change/cell);
  }
  const order=scores.map((_,i)=>i).sort((a,b)=>scores[b]-scores[a]||a-b);
  const changes=order.filter(i=>scores[i]>16);
  const pages=Math.min(3,Math.max(1,Math.ceil(duration/pageSeconds),Math.ceil(changes.length/9)));
  const budget=Math.min(count,pages*9);
  const selected=new Set([0,count-1]);
  const anchors=Math.max(3,Math.ceil(budget*.55));
  for(let j=1;j<anchors-1;j++)selected.add(Math.round((count-1)*j/(anchors-1)));
  for(const i of changes){
    if(selected.size>=budget)break;
    if(![...selected].some(t=>Math.abs(t-i)<distance))selected.add(i);
  }
  // Fill the largest unsampled intervals rather than concentrating on one fast cut.
  while(selected.size<budget){
    const sorted=[...selected].sort((a,b)=>a-b);let best=1;
    for(let k=2;k<sorted.length;k++)if(sorted[k]-sorted[k-1]>sorted[best]-sorted[best-1])best=k;
    selected.add(Math.floor((sorted[best]+sorted[best-1])/2));
  }
  const indices=[...selected].sort((a,b)=>a-b);
  const details=order.filter(n=>selected.has(n)).slice(0,Math.min(3,pages)).sort((a,b)=>a-b);
  return {indices,details};
}
const frameLabel=(n,t)=>'F'+String(n+1).padStart(2,'0')+' '+t.toFixed(2)+'s';
const label=(text,enable='')=>'drawtext=fontfile=/System/Library/Fonts/Menlo.ttc:fontsize=18:fontcolor=white:x=7:y=6:text=\''+text+'\''+enable;
export async function localContactSheets({path,signal,duration,ffmpeg,args}){
  const rate=Math.min(4,1200/duration),clock='setpts=PTS-STARTPTS,fps='+rate.toFixed(8)+':start_time=0';
  const input=['-nostdin',...args,'-threads','2','-filter_threads','2','-max_pixels','40000000','-i',path,
    '-map','0:v:0','-an','-sn','-dn'];
  const options={signal,maxBuffer:2*1024*1024,timeout:25000,encoding:'buffer',killSignal:'SIGKILL'};
  const {stdout}=await run(ffmpeg,[...input,'-vf',clock+',scale=48:32:flags=fast_bilinear,format=gray',
    '-frames:v','1200','-f','rawvideo','pipe:1'],options);
  const {indices,details}=chooseMoments(stdout,duration);
  const times=indices.map((n,i)=>frameLabel(i,n/rate));
  const pages=Math.ceil(indices.length/9);
  const dir=await mkdtemp(join(tmpdir(),'opennova-sheets-'));
  try{
    const select="select='"+indices.map(n=>'eq(n,'+n+')').join('+')+"'";
    const images=await contactSheets({ffmpeg,input,dir,options,times,select:clock+','+select});
    const detailTimes=[];
    for(const index of details){
      const time=index/rate;
      const {stdout:bytes}=await run(ffmpeg,['-nostdin',...args,'-threads','2','-max_pixels','40000000',
        '-ss',String(time),'-i',path,'-map','0:v:0','-an','-sn','-dn','-vf','scale=864:864:force_original_aspect_ratio=decrease',
        '-frames:v','1','-q:v','3','-c:v','mjpeg','-f','image2pipe','pipe:1'],options);
      if(!bytes.length)continue;
      detailTimes.push(times[indices.indexOf(index)]);
      images.push({mime:'image/jpeg',bytes});
    }
    return {images,scope:'本地视频长约 '+duration.toFixed(1)+' 秒，按画面变化与间隔取 '+indices.length+
      ' 帧，按时间排列成 '+pages+' 页拼图。采样时码为近似值。'+(detailTimes.length?'另附这些时刻附近的放大帧 '+detailTimes.join('、')+'。':'')};
  }finally{await rm(dir,{recursive:true,force:true});}
}

async function contactSheets({ffmpeg,input,dir,options,times,select}){
  const pages=Math.ceil(times.length/9);
  const filter=[select,'scale=360:416:force_original_aspect_ratio=decrease',
    'pad=360:448:(ow-iw)/2:32+(416-ih)/2:color=0x111827','setsar=1',
    ...times.map((text,i)=>label(text,":enable='eq(n,"+i+")'")),
    'tile=3x3:margin=3:padding=3:color=0x28364a'].join(',');
  await run(ffmpeg,[...input,'-vf',filter,'-fps_mode','passthrough','-frames:v',String(pages),'-q:v','3',
    '-c:v','mjpeg','-f','image2','sheet-%d.jpg'],{...options,cwd:dir});
  const images=[];
  for(let i=1;i<=pages;i++){
    const bytes=await readFile(join(dir,'sheet-'+i+'.jpg'),{signal:options.signal});
    if(!bytes.length||bytes.length>2*1024*1024)throw Error('sample');
    images.push({mime:'image/jpeg',bytes});
  }
  return images;
}

// Decode only bounded, player-only JPEGs from our own Chrome. Reuse the local
// sampling clock, change detector and sheet layout with actual player times.
export async function browserContactSheets({frames,duration,signal}){
  if(frames.length<3||frames.length>45)throw Error('sample');
  const dir=await mkdtemp(join(tmpdir(),'opennova-player-frames-'));
  const ffmpeg=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
  const options={signal,cwd:dir,maxBuffer:1024*1024,timeout:12000,encoding:'buffer',killSignal:'SIGKILL'};
  try{
    for(const [i,{bytes,time}] of frames.entries()){
      if(!Number.isFinite(time)||time<0||time>duration+.15||(i&&time<=frames[i-1].time)||
        !bytes.length||bytes.length>2*1024*1024)throw Error('sample');
      await writeFile(join(dir,'frame-'+i+'.jpg'),bytes,{signal,flag:'wx',mode:0o600});
    }
    const input=['-nostdin','-v','error','-protocol_whitelist','file','-threads','1','-filter_threads','2',
      '-max_pixels','2000000','-f','image2','-c:v','mjpeg','-framerate','1','-i','frame-%d.jpg','-an','-sn','-dn'];
    const {stdout}=await run(ffmpeg,[...input,'-vf','scale=48:32,format=gray','-f','rawvideo','pipe:1'],options);
    if(stdout.length!==frames.length*cell)throw Error('sample');
    // A black player, static poster or tiny progress indicator isn't usable evidence.
    let changed=false;
    for(let n=1;n<frames.length&&!changed;n++){
      let different=0;
      for(let i=0;i<cell;i++)if(Math.abs(stdout[n*cell+i]-stdout[i])>12)different++;
      changed=different>cell*.015;
    }
    if(!changed)throw Error('static_video');
    // Web clips often cut every 1–2 seconds. Keep at least two sheets for a
    // 30-second reference even if most cuts use a similar camera angle.
    const {indices}=chooseMoments(stdout,duration,18);
    const times=indices.map((n,i)=>frameLabel(i,frames[n].time));
    const select="select='"+indices.map(n=>'eq(n,'+n+')').join('+')+"'";
    const images=await contactSheets({ffmpeg,input,dir,options,times,select});
    return {images,count:indices.length,duration};
  }finally{await rm(dir,{recursive:true,force:true});}
}
