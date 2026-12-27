/** Match the approved text to observed pauses. Amplitude is never a transcription. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {join,dirname} from 'node:path';
import {independentNarration} from './short-video-overlays.mjs';

const run=promisify(execFile);
const script=fileURLToPath(new URL('./short-video-audit.py',import.meta.url));
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const round=v=>Math.round(v*1000)/1000;
const letters=s=>s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu,'');
const weight=s=>Math.max(1,[...letters(s)].length);

async function speechTool(mode,pcm,signal){
  const runtime=process.env.OPENNOVA_BIN_DIR;
  const python=process.env.OPENNOVA_PYTHON||(runtime&&join(runtime,'python3.11'));
  if(!python)return;
  const env={OPENNOVA_PACKAGED:'1',LANG:'en_US.UTF-8'};
  if(mode==='vad'){
    const model=process.env.OPENNOVA_VAD_MODEL||(runtime&&join(dirname(runtime),'models','silero_vad.onnx'));
    if(!model)return;
    env.OPENNOVA_VAD_MODEL=model;
  }else{
    if(process.env.OPENNOVA_PACKAGED!=='1'||!process.env.OPENNOVA_SECRETS_FILE||!process.env.OPENNOVA_APP_DATA)return;
    for(const key of ['OPENNOVA_SECRETS_FILE','OPENNOVA_APP_DATA','SSL_CERT_FILE','NO_PROXY','HTTP_PROXY','HTTPS_PROXY'])
      if(process.env[key])env[key]=process.env[key];
  }
  const task=run(python,['-I','-B',script,mode],{env,signal,maxBuffer:65536,timeout:mode==='vad'?8000:55000,killSignal:'SIGKILL'});
  task.child.stdin.on('error',()=>{});task.child.stdin.end(pcm);
  try{return JSON.parse((await task).stdout);}
  catch{signal.throwIfAborted();}
}

function intervals(values,seconds,threshold,step,gap=.16){
  const slices=[];
  for(let i=0;i<values.length;i++){
    if(values[i]<threshold||i*step>=seconds)continue;
    const tail=slices.at(-1),end=Math.min(seconds,(i+1)*step);
    if(tail&&i*step-tail.end<=gap)tail.end=end;
    else slices.push({start:i*step,end});
  }
  return slices.filter(s=>s.end-s.start>=.074);
}

function soundEnergy(pcm,seconds){
  // Relative floor catches quiet replies. Reject isolated clicks and encoder noise.
  const levels=[];
  for(let k=0;k+1<pcm.length;k+=640){
    let sum=0,n=0;
    for(let p=k;p<k+640&&p+1<pcm.length;p+=2){sum+=pcm.readInt16LE(p)**2;n++;}
    levels.push(10*Math.log10(Math.max(.001,sum/n)/32768**2));
  }
  const sorted=levels.toSorted((a,b)=>a-b);
  const q=p=>sorted[Math.floor(p*(sorted.length-1))]??-120;
  const peak=q(.98);
  const floor=Math.max(-60,Math.min(peak-13,Math.max(peak-36,q(.12)+9)));
  return intervals(levels,seconds,floor,.02);
}

function speechRegions(vad,energy,seconds){
  if(!Array.isArray(vad)||!vad.length||!vad.every(n=>Number.isFinite(n)&&n>=0&&n<=1))return [];
  const active=intervals(vad,seconds,.45,.032);
  // A neural speech gate can bridge a genuine between-line pause. Split it by
  // the measured room tone, keeping the soft consonants on either side.
  const result=[];
  for(const s of active){
    const near=energy.filter(x=>x.end>s.start-.10&&x.start<s.end+.10);
    if(!near.length){result.push(s);continue;}
    for(const x of near){
      const start=Math.max(0,x.start,s.start-.22),end=Math.min(seconds,x.end,s.end+.14);
      if(end-start<.06)continue;
      if(result.length&&start-result.at(-1).end<.13)result.at(-1).end=Math.max(end,result.at(-1).end);
      else result.push({start,end});
    }
  }
  return result;
}

// Time transcription and on-screen dialogue against the same approved
// utterances. Old boards can already include voice-over in lines/dialogue.
function approvedSpeech(shot){
  const narration=independentNarration(shot);
  if(!narration)return shot;
  const spoken=String(shot.dialogue??shot.lines?.map(l=>l.text).join('\n')??'').trim();
  const rows=spoken.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const lines=shot.lines?.map(l=>l.text).join('')===rows.join('')?shot.lines:rows.map(text=>({text}));
  const voice=narration.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  return {...shot,dialogue:[...rows,...voice].join('\n'),
    lines:[...lines,...voice.map(text=>({text,speaker:'旁白',offscreen:true}))]};
}

function phrases(shot){
  const lineText=shot.lines?.map(l=>l.text?.trim()).filter(Boolean)??[];
  const raw=String(shot.dialogue??lineText.join('\n')).trim();
  if(!raw)return [];
  const lines=raw.split(/\r?\n/u).map(s=>s.trim()).filter(Boolean);
  const trusted=lineText.join('')===lines.join('')?lineText:lines;
  const chunks=[];
  for(const line of trusted){
    for(const text of line.match(/[^，。！？；!?;,…]+[，。！？；!?;,…]*|[，。！？；!?;,…]+/gu)??[]){
      // Preserve every approved character, including the punctuation.
      if(!letters(text)&&chunks.length)chunks[chunks.length-1]+=text;
      else if(text.trim())chunks.push(text);
    }
  }
  return chunks;
}

// A trailing reaction can be classified as speech by a VAD. Keep it in
// the audio clip, but avoid shifting the last reply to the reaction when
// distinct turns already fit the script better than the whole recording.
function dialogueRegions(parts,events,shot){
  const turns=Math.max(shot.lines?.length??0,String(shot.dialogue??'').trim().split(/\r?\n/u).length);
  if(turns<2||events.length<=parts.length||parts.length<2)return events;
  const replies=events.slice(0,parts.length);
  const pauses=replies.slice(1).map((s,i)=>s.start-replies[i].end);
  if(Math.max(...pauses)<.35||events[parts.length].start-replies.at(-1).end<.20)return events;
  const pace=replies.map((s,i)=>(s.end-s.start)/weight(parts[i]));
  const min=Math.min(...pace),max=Math.max(...pace);
  const final=events.at(-1);
  const tail=(final.end-replies.at(-1).start)/weight(parts.at(-1));
  if(min<.1||max>.5||max>min*1.95||tail<1.65*max)return events;
  return replies;
}

function cueTiming(phrases,regions,duration,offset,rate){
  if(!phrases.length)return [];
  const chunks=[...phrases];
  while(chunks.length>Math.floor(duration*4)){
    let best=0;
    for(let j=1;j<chunks.length-1;j++)if(weight(chunks[j])+weight(chunks[j+1])<weight(chunks[best])+weight(chunks[best+1]))best=j;
    chunks.splice(best,2,chunks[best]+chunks[best+1]);
  }
  const active=regions.map(r=>({start:clamp((r.start-offset)/rate,0,duration),end:clamp((r.end-offset)/rate,0,duration)})).filter(r=>r.end>r.start);
  if(!active.length)active.push({start:0,end:duration});
  let start=Math.max(0,active[0].start-.075),end=Math.min(duration,active.at(-1).end+.16);
  if(end-start<.22*chunks.length){start=0;end=duration;}
  const minimum=Math.min(.33,(end-start)/chunks.length*.82);
  const span=active.reduce((sum,x)=>sum+x.end-x.start,0);
  const total=chunks.reduce((n,s)=>n+weight(s),0);
  const cues=[];
  let count=0,prior=start;
  for(const [i,text] of chunks.entries()){
    count+=weight(text);
    let stop=end,next=end;
    if(i+1<chunks.length){
      const goal=span*count/total;
      let t=0,error=Infinity,near;
      for(const [k,s] of active.entries()){
        if(t<=goal&&goal<=t+s.end-s.start)stop=s.start+(goal-t);
        t+=s.end-s.start;
        if(active[k+1]&&s.end>prior+minimum*.65&&Math.abs(t-goal)<error){
          error=Math.abs(t-goal);near=[s.end,active[k+1].start];
        }
      }
      const limit=end-minimum*(chunks.length-i-1);
      if(near&&error<=Math.max(.18,span*.43/chunks.length)&&near[1]-.08<=limit){
        stop=Math.min((near[0]+near[1])/2,near[0]+.15);
        next=Math.max(stop,near[1]-.075);
      }else next=stop;
      stop=clamp(stop,prior+minimum,limit);
      next=clamp(next,stop,limit);
    }
    cues.push({start:round(prior),end:round(stop),text});
    prior=next;
  }
  return cues;
}

export async function inspectSpeech({pcm,shot,duration,signal,asr,transcribe}){
  shot=approvedSpeech(shot);
  const warnings=[],parts=phrases(shot),seconds=shot.seconds;
  let offset=Math.min(Math.max(0,duration-seconds),Math.max(0,Number(shot.offset)||0));
  let rate=1,transcriptMatched=null,window={};
  const energy=pcm?soundEnergy(pcm,duration):[];
  const vad=energy.length&&parts.length?await speechTool('vad',pcm,signal):null;
  const speech=speechRegions(vad,energy,duration);
  const events=speech.length?speech:energy;
  const activity=speech.length?'vad':energy.length?'energy':pcm?'silent':'none';
  if(parts.length){
    if(!events.length)warnings.push(pcm?'未检测到有效声音，请核对对白。':'素材没有音轨，请核对对白。');
    else{
      const first=events[0].start,last=events.at(-1).end;
      if(!shot.offset&&!shot.manualOffset){
        if(last-first>seconds&&last-first<=1.18*seconds&&speech.length){
          offset=Math.max(0,first-.105);
          const end=Math.min(duration,last+.06);
          window={audioStart:round(offset),audioEnd:round(end)};
          rate=(window.audioEnd-window.audioStart)/seconds;
        }else{
          const ideal=(first+last-seconds)/2;
          offset=clamp(ideal,0,Math.max(0,duration-seconds));
        }
      }
      if(first+.03<offset||last-.03>offset+rate*seconds)warnings.push('声音超出剪辑区间，可能截断对白，请试听。');
      if(asr===true){
        signal.throwIfAborted();
        try{
          const text=transcribe?await transcribe({pcm,signal}):await speechTool('asr',pcm,signal);
          signal.throwIfAborted();
          if(typeof text==='string'&&text.length<=5000&&letters(text)){
            transcriptMatched=letters(parts.join(''))===letters(text);
            if(!transcriptMatched)warnings.push('转写与台词有差异，已保留原稿，请试听核对。');
          }
        }catch{signal.throwIfAborted();}
        if(transcriptMatched===null)warnings.push('转写未完成，请检查豆包语音服务或试听核对。');
      }
      if(!speech.length)warnings.push('仅按声音强弱估算字幕时点，环境声可能影响判断。');
    }
  }
  const turns=dialogueRegions(parts,events,shot);
  if(turns!==events)warnings.push('保留结尾发声，字幕按前段问答对时，请试听确认。');
  const cues=cueTiming(parts,turns,seconds,offset,rate);
  // Only associate a speaker when the original, unchanged text maps to unambiguous cues.
  const lines=shot.lines??[],script=lines.map(l=>l.text).join('');
  if(script&&script===cues.map(c=>c.text).join('')){
    let pos=0,index=0,boundary=lines[0].text.length;
    for(const c of cues){
      while(pos>=boundary&&index<lines.length-1)boundary+=lines[++index].text.length;
      pos+=c.text.length;
      if(pos<=boundary)Object.assign(c,{line:index,speaker:lines[index].speaker,offscreen:lines[index].offscreen});
    }
  }
  return {offset:round(offset),...window,cues,warnings,
    audioSource:transcriptMatched===null?activity:'asr',timingSource:activity,transcriptMatched};
}
