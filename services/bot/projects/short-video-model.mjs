/** Short-video data shared by the planning, rendering and review steps. */
import {createHash} from 'node:crypto';
import {scriptFields,scriptSpeech,cleanVisual,productionPrompt} from './short-video-script.mjs';
import {independentNarration,normalizeOverlays} from './short-video-overlays.mjs';
export const digest=value=>createHash('sha256').update(JSON.stringify(value)??'undefined').digest('hex');
export function ensure(ok,code='short_video_invalid'){if(!ok)throw Error(code);}
export function identifier(id){ensure(typeof id==='string'&&/^[\w-]{1,128}$/.test(id));return id;}
export function text(value,limit,optional=false){
  ensure(typeof value==='string'&&value.isWellFormed()&&!value.includes('\0')&&value.length<=limit&&(optional||value.trim()));
  return value.trim();
}
export function seconds(n,max=300){ensure(Number.isSafeInteger(n)&&n>=1&&n<=max);return n;}
export function creation(input,register){
  const {ratio,quality,refs=[],main}=input;
  ensure(['9:16','16:9'].includes(ratio)&&[720,1080].includes(quality)&&Array.isArray(refs)&&refs.length<=12);
  const topic=text(input.topic??'',6000,true),url=text(input.url??'',2048,true);
  if(url)ensure(/^https?:\/\/\S+$/i.test(url));
  const observations=input.observations??[];
  ensure(Array.isArray(observations)&&observations.length<=3&&new Set(observations).size===observations.length);
  ensure(topic||url||main||refs.length||observations.length);
  const numbers=new Set();
  const files=refs.map(({id,number})=>{
    ensure(Number.isSafeInteger(number)&&number>0&&number<=999&&!numbers.has(number));
    numbers.add(number);
    return {...register(id,true),number};
  });
  if(main)files.unshift({...register(main,false),number:null});
  for(const id of observations){
    ensure(!files.some(f=>f.id===id));
    const page=register(id,true);ensure(page.type==='image/jpeg');
    files.push({...page,observation:true});
  }
  return {topic,url,ratio,quality,seconds:input.seconds==null?null:seconds(input.seconds),files};
}
export function selectedResearch(current,{summary,selected}){
  ensure(Array.isArray(selected)&&selected.every(i=>Number.isInteger(i)&&current.sources[i]));
  return {...current,summary:text(summary,2400,current.needsVideo===true),sources:current.sources.filter((_,i)=>selected.includes(i))};
}
export function direction(input){
  return {title:text(input.title,100),format:text(input.format,100),synopsis:text(input.synopsis,1000),hook:text(input.hook,600,true)};
}
export function shotPatch(input){
  const offset=input.offset??0;
  ensure(Number.isFinite(offset)&&offset>=0&&offset<=86400);
  return {title:text(input.title,80),prompt:text(input.prompt??input.visual,1200),dialogue:text(input.dialogue??'',500,true),
    seconds:seconds(input.seconds,15),offset};
}
export const lengthOf=shots=>seconds(shots.reduce((total,s)=>total+s.seconds,0));
const videoModels=new Set(['h3','happywan','seedance']);
export const isGeneratedShot=s=>videoModels.has(s.method);
export const supportsKeyframe=s=>s.method==='h3'||s.method==='seedance';
// Old projects may still reference local cuts. Preserve them on load and save.
// Only a confirmed retake of such a shot converts it to the local H3 model.
export const retakeMethod=s=>isGeneratedShot(s)?s.method:'h3';
export function method(value,brief){
  const main=brief.files.find(f=>f.number===null);
  ensure(videoModels.has(value)||['motion','still'].includes(value)||(value==='source'&&/^(image|video)\//.test(main?.type)));
  return value;
}
export function clearClip(s,{frame=false}={}){
  for(const key of ['media','raw','audit','insert','manualOffset','fixText','textRepair','timing','useEmbedded','timingPlan'])delete s[key];
  if(frame&&!s.keyframe?.locked)delete s.keyframe;
}
function details(source,count){
  const data={};
  for(const [key,max] of Object.entries({visual:1200,camera:500,sound:500,narration:500})){
    if(source[key]!==undefined)data[key]=text(source[key],max,key!=='visual');
  }
  if(source.overlays!==undefined)data.overlays=normalizeOverlays(source.overlays,source.seconds);
  if(source.cast!==undefined){
    ensure(Array.isArray(source.cast)&&source.cast.every(i=>Number.isInteger(i)&&i>=0&&i<count));
    data.cast=[...new Set(source.cast)];
  }
  if(source.actions!==undefined){
    ensure(Array.isArray(source.actions)&&source.actions.length<=5);
    data.actions=source.actions.map(v=>text(v,160,true)).filter(Boolean);
  }
  if(source.lines!==undefined){
    ensure(Array.isArray(source.lines)&&source.lines.length<=30);
    const lines=source.lines.map(l=>({speaker:text(l.speaker??'',64,true),text:text(l.text,500),offscreen:l.offscreen===true}));
    if(lines.map(l=>l.text).join('')===(source.dialogue||'').trim().replace(/\r?\n/g,''))data.lines=lines;
  }
  if(source.generationSeconds!==undefined){
    data.generationSeconds=Math.max(4,source.seconds,seconds(source.generationSeconds,15));
  }
  return data;
}
export function createBoard(output,brief){
  ensure(Array.isArray(output.roles)&&output.roles.length<=6&&output.shots?.length&&output.shots.length<=60);
  const shots=output.shots.map(s=>({...shotPatch(s),...details(s,output.roles.length),method:'h3',locked:false}));
  lengthOf(shots);
  const looks={};
  function add(key,source,name,index){
    const ref=brief.files.find(f=>f.number&&f.number===source.ref);
    looks[key]={name,description:text(source.description,2600),index,history:[],...(ref?{image:ref.id,number:ref.number}:{})};
  }
  if(output.roles.length){
    output.roles.forEach((role,i)=>add('role'+i,role,text(role.name,64)));
    add('scene',output.scene,'场景');
  }else{
    for(const i of new Set([0,Math.floor(shots.length/2),shots.length-1])){
      const shot=shots[i],name=i===0?'开场':i===shots.length-1?'收尾':'主体';
      add('frame'+i,{description:shot.visual??shot.prompt,ref:i===0?output.scene?.ref:null},name,i);
    }
  }
  return {shots,looks};
}
export function reviseBoard(w,input){
  ensure(w.board&&Array.isArray(input)&&input.length===w.board.shots.length);
  const shots=input.map((value,i)=>{
    const old=w.board.shots[i];
    const row=old.locked&&value.locked?{...old}:{...old,...shotPatch(value),method:method(value.method,w.brief)};
    if(!(old.locked&&value.locked)){
      const info=details({...old,...value},Object.keys(w.board.looks).filter(k=>k.startsWith('role')).length);
      if(!info.lines)delete row.lines;
      Object.assign(row,info);
    }
    // Existing footage can always be retrimmed without implicitly authorizing a new shoot.
    if(row.media&&old.generationSeconds!==undefined&&old.generationSeconds===value.generationSeconds)
      row.generationSeconds=old.generationSeconds;
    // Overlay-only changes never invalidate locked images, audio or generated material.
    if(old.prompt!==row.prompt&&row.visual===old.visual)delete row.visual;
    const visual=old.prompt!==row.prompt||row.visual!==old.visual||digest(row.cast)!==digest(old.cast);
    const sourceTiming=row.method==='source'&&(row.seconds!==old.seconds||row.offset!==old.offset);
    if(row.method!==old.method||row.dialogue!==old.dialogue||row.sound!==old.sound||row.narration!==old.narration||row.camera!==old.camera||visual||sourceTiming||
      row.generationSeconds!==old.generationSeconds||digest(row.lines)!==digest(old.lines)||digest(row.actions)!==digest(old.actions)){
      clearClip(row,{frame:visual});
      if(row.dialogue!==old.dialogue)delete row.subtitle;
      if(w.board.looks['frame'+i]&&(old.prompt!==row.prompt||old.visual!==row.visual)){
        const frame=w.board.looks['frame'+i];
        frame.description=row.visual??row.prompt;
        if(frame.image&&!w.assets[frame.image]?.upload){
          frame.history.push({image:frame.image,request:frame.request});
          delete frame.image;delete frame.request;
        }
      }
    }
    if(row.media&&(row.seconds!==old.seconds||row.offset!==old.offset)){
      if(row.offset!==old.offset)row.manualOffset=true;
      delete row.audit;delete row.fixText;delete row.textRepair;delete row.useEmbedded;delete row.timingPlan;
      if(row.insert)ensure(row.insert.at+row.insert.duration<=row.seconds+.00001);
    }
    row.locked=value.locked===true;
    return row;
  });
  lengthOf(shots);
  w.board.shots=shots;
}
export function requireLook(w,key){
  ensure(typeof key==='string'&&w.board&&Object.hasOwn(w.board.looks,key));
  return w.board.looks[key];
}
export function applyImage(w,key,entry){
  const look=requireLook(w,key);
  if(look.image)look.history.push({image:look.image,request:look.request,number:look.number});
  delete look.visualReview;
  look.image=entry.image;
  look.request=entry.request;
  look.number=entry.number;
  for(const [i,s] of w.board.shots.entries()){
    if(!s.locked&&!s.keyframe?.locked&&s.method!=='source'&&shotLooks(w.board,i).includes(look))clearClip(s,{frame:true});
  }
}
export function frameFor(board,i){
  return Object.values(board.looks).filter(v=>v.index!=null&&v.index<=i).at(-1);
}
// Pre-upgrade receipts must use their original signature when polling. All
// new invocations are cleaned, including a new stage after an old reservation.
const frozen=w=>!!w.job?.receipt&&!w.job.cleanPrompts;
export function imagePrompt(w,key,request){
  const prompt=lookPrompt(w,key,request);
  return frozen(w)?prompt:productionPrompt(prompt,'image');
}
function lookPrompt(w,key,request){
  const look=requireLook(w,key);
  const purpose=key==='scene'?'画面环境设计，展示场景布局、陈设和光线':key.startsWith('role')?
    '角色定妆照，单独展示人物的五官、发型和服装':'无人出镜的分镜关键帧';
  const base=`${purpose}。${look.name}。${look.description}。不要生成标题、字幕、水印。`;
  if(!look.image)return request?base+'\n补充要求：'+request:base;
  return request?`请在当前参考图上局部修改。仅按下列要求调整，未提到的细节、身份、构图和画风均保持不变。以新要求为准。\n${request}`:
    `以当前图为参考，保持主体身份和画面风格，按照当前设计重新生成。\n${base}\n${look.request||''}`;
}
export function shotLooks(board,i){
  const frame=frameFor(board,i),shot=board.shots[i];
  if(frame)return [frame];
  if(!shot.cast)return Object.values(board.looks);
  return [...shot.cast.map(n=>board.looks['role'+n]),board.looks.scene].filter(Boolean);
}
export function frameSpec(w,i,request=''){
  const s=w.board.shots[i],looks=shotLooks(w.board,i);
  const refs=s.keyframe?.image?[s.keyframe.image]:looks.map(l=>l.image);
  const context=s.keyframe?.image?'以当前首帧为基础，除修改要求外保持不变。':
    looks.map((l,n)=>'图'+(n+1)+'是'+l.name+'。'+l.description).join('\n');
  const legacy=frozen(w);
  const prompt=['为短片设计单一连续画面的起始帧，严格沿用参考图身份、服装和环境。'+(legacy?'不加字幕、水印、标题或分格。':''),
    s.cast?.length===0||!w.board.looks.scene?'无人出镜，只画场景和物件。':'',context,
    legacy?s.prompt:visualFor(s),request].filter(Boolean).join('\n');
  return {prompt:legacy?prompt:productionPrompt(prompt,'image'),references:refs};
}
function visualFor(shot){
  const fields=scriptFields(shot);
  // Redo appends the latest request to the authored prompt on structured boards.
  const note=shot.visual&&shot.prompt?.split('\n本镜头修改要求：').slice(1).join('\n');
  return [cleanVisual(fields.visual),note&&cleanVisual(note)].filter(Boolean).join('\n');
}

function capturePrompt(shot,refs,frame,scene,ark){
  const fields=scriptFields(shot);
  const context=shot.keyframe?.image?'从确认的首帧开始，保持构图和人物身份。':
    refs.map((l,k)=>'图'+(k+1)+'为'+l.name+'，'+l.description+(l.request?'，最新修改优先：'+l.request:'')).join('\n');
  const dialogue=scriptSpeech(shot);
  const speech=shot.lines?.length?shot.lines.map(l=>(l.speaker||'旁白')+(l.offscreen?'（画外音）':'')+
    (ark?'：“'+l.text+'”':'：<d>[Chinese] '+l.text+'</d>')):[dialogue];
  const narration=independentNarration({...shot,dialogue,narration:fields.narration});
  const actions=shot.actions?.map(cleanVisual).filter(Boolean);
  return productionPrompt([context,refs.some(r=>r!==frame&&r!==scene)?'保持出镜人物外貌、发型、服饰一致。':'无人出镜，画外音不入画。',
    visualFor(shot),fields.camera&&'运镜：'+fields.camera,actions?.length?'按顺序完成：'+actions.join('，'):'',
    fields.sound&&'声音：'+fields.sound,
    dialogue||narration?'自然普通话，依次只说原文，不朗读角色名，只有说话的出镜角色动嘴，句尾留半拍。':'仅保留环境声，无对白。',
    ...speech.filter(Boolean).flatMap(s=>s.split(/\r?\n/u).map(v=>'对白原文：'+v)),
    narration&&'旁白原文：'+narration.replace(/\r?\n/gu,' '),
    '不加配乐。'].filter(Boolean).join('\n'));
}
export function shotSpec(w,i){
  const {looks,shots}=w.board,shot=shots[i];
  const frame=frameFor(w.board,i);
  const refs=shotLooks(w.board,i);
  const ark=shot.method==='seedance';
  const capture=frozen(w)?null:capturePrompt(shot,refs,frame,looks.scene,ark);
  if(ark||shot.keyframe?.image||shot.cast||shot.lines||shot.actions||shot.generationSeconds){
    const people=refs.filter(l=>l!==looks.scene&&l!==frame);
    const voice=shot.lines?.length?shot.lines.map(l=>(l.speaker||'旁白')+(l.offscreen?'（画外音）':'')+
      (ark?'：“'+l.text+'”':'：<d>[Chinese] '+l.text+'</d>')).join('\n'):shot.dialogue;
    const prompt=[shot.keyframe?.image?'从确认的首帧开始，保持构图和人物身份。':refs.map((l,k)=>'图'+(k+1)+'为'+l.name).join('，'),
      !people.length?'本镜无人出镜，画外音不入画。':'仅出镜 '+people.map(l=>l.name).join('、')+'。保持外貌发型服饰一致。',
      shot.prompt,shot.actions?.length?'按顺序完成：'+shot.actions.join('，'):'',
      voice?'自然普通话。依次只说以下原文，不朗读角色名。只有正在说话的出镜角色动嘴，句尾留半拍。\n'+voice:'仅保留环境声，无对白。',
      '不加配乐、字幕、文字或水印。'].filter(Boolean).join('\n');
    const refsUsed=shot.keyframe?.image?[shot.keyframe.image]:refs.map(l=>l.image);
    const seconds=ark?Math.max(4,shot.generationSeconds??0,shot.seconds):
      shot.method==='h3'?Math.max(shot.generationSeconds??0,shot.seconds):shot.seconds;
    return {prompt:capture??prompt,references:refsUsed,seconds,method:shot.method,quality:w.brief.quality,
      ...(ark&&shot.keyframe?.image?{firstFrame:true}:{}),
      ...(!shot.keyframe?.image&&looks.scene&&refs.length===1&&shot.method==='h3'?{composeFrame:true}:{})};
  }
  const prompt=[frame?'无人出镜。':'按顺序使用参考图。'+refs.map((l,n)=>`图${n+1}是${l.name}`).join('，')+'。保持角色外貌、发型、服饰与参考图一致。'+refs.map(l=>l.name+'：'+l.description+(l.request?'，最新修改优先：'+l.request:'')).join('。'),
    shot.prompt,shot.dialogue?`原声对白或旁白，普通话自然发音，口型和动作与以下内容同步：${shot.dialogue}`:'保留环境声，无对白。',
    '不要在画面中加入文字或字幕。'].join('\n');
  return {prompt:capture??prompt,references:refs.map(v=>v.image),seconds:shot.seconds,method:shot.method,quality:w.brief.quality};
}
export function editProposal(w,result,request){
  const original=w.board.shots;
  ensure(result.shots?.length===original.length);
  const changed=[];
  const shots=original.map((source,i)=>{
    if(source.locked)return source;
    const shot={...source,...shotPatch(result.shots[i])};
    if(source.prompt!==shot.prompt||source.dialogue!==shot.dialogue||result.changed?.includes(i)){
      if(source.prompt!==shot.prompt)delete shot.visual;
      shot.method=retakeMethod(source);clearClip(shot,{frame:source.prompt!==shot.prompt});
      if(source.dialogue!==shot.dialogue){delete shot.lines;delete shot.subtitle;}
      shot.offset=0;changed.push(i);
    }
    if(result.shots[i].timingPlan){
      shot.timingPlan=result.shots[i].timingPlan;delete shot.textRepair;
      if(shot.fixText){delete shot.fixText;delete shot.useEmbedded;}
    }
    if(!changed.includes(i)&&(shot.seconds!==source.seconds||shot.offset!==source.offset)){
      if(shot.offset!==source.offset)shot.manualOffset=true;
      delete shot.audit;delete shot.fixText;delete shot.textRepair;delete shot.timingPlan;
    }
    if(shot.insert)ensure(shot.insert.at+shot.insert.duration<=shot.seconds+.00001);
    return shot;
  });
  lengthOf(shots);
  return {shots,request,changed,summary:text(result.summary||'按要求调整剪辑',1200),
    captions:result.captions??w.captions,music:result.music??w.music};
}

