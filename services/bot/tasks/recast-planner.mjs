// A new template is described once in the project conversation. The host decides
// which images and clips are actually needed. Nothing here submits a video.
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {saveJson,readJson} from './agent-files.mjs';
import {filmProjectPath} from './film-production.mjs';
import {runRecastScript,validateRecastShot} from './recast-frames.mjs';
import {customTemplateContext} from './recast-preparation.mjs';
import {layoutHint,stageLayout,previousLayout} from './recast-layouts.mjs';
import {recastStoryboard} from './recast-storyboard.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const invalid=()=>{throw Error('invalid_recast_plan');};
const canonical='analysis/recast-storyboard.json';
const shotParameters={
  id:{type:'string',required:true},label:{type:'string',required:true},
  type:{type:'string',required:true,enum:['portrait','wardrobe','state','animation','operation','source','compare']},
  endFrame:{type:'integer',required:true,description:'从零起算，不含本帧；首镜从 0 开始，末镜填 totalFrames。'},
  frameIndex:{type:'integer',description:'本镜代表帧序号，默认中间帧。'},
  portrait:{type:'string',enum:['before','after']},
  motion:{type:'string',description:'普通动态人物必填。换装与造型镜默认按模板拟词。人物定帧但图形运动时，明确写出仅图形动。'},
  still:{type:'boolean',description:'整镜完全静止才为 true。人物静止但有标记动效时填 false。'},
  independent:{type:'boolean',description:'有标记动效，或表演、场景、图形及时序不同，设 true 禁止复用。'},
  layout:{type:'string',enum:['stack','side'],description:'对照的上下或左右布局。'},
  first:{type:'string',description:'上格或左格，填 before、after 或较早的单人镜号。'},
  second:{type:'string',description:'下格或右格，填另一状态对应的原照或镜号。'},
  divider:{type:'integer',description:'对照的分割位置，偶数像素，默认近似等分。'},
  templateBelow:{type:'integer',description:'9:16 人物镜需保留下栏原片时，填上栏高度，偶数像素。'},
  caption:{type:'string',description:'原片有且本格复用内容尚未包含的单行字幕，剪辑时添加。'},
  transitionFrames:{type:'integer',description:'从上一镜叠化进入本镜的帧数。'},
};

export function publishRecastDraft(root,board,previous) {
  const bytes=readFileSync(filmProjectPath({sourceWorkspace:root},'analysis/'+board.version+'/storyboard.json'));
  if(sha(bytes)!==board.draftDigest)throw Error('recast_storyboard_changed');
  publishRecastBytes(root,bytes,previous);
}

export function publishRecastBytes(root,bytes,previous) {
  const path=name=>filmProjectPath({sourceWorkspace:root},name);
  const file=path(canonical);
  const current=existsSync(file)?readFileSync(file):null;
  if(current?.equals(bytes))return;
  if((current&&sha(current))!==previous)throw Error('recast_storyboard_changed');
  if(current){
    const copy=path('analysis/.recast-history/'+previous+'.json');
    mkdirSync(dirname(copy),{recursive:true,mode:0o700});
    if(!existsSync(copy))writeFileSync(copy,current,{flag:'wx',mode:0o600});
    else if(sha(readFileSync(copy))!==previous)throw Error('recast_storyboard_changed');
  }
  const temp=file+'.'+randomUUID()+'.tmp';
  try{
    writeFileSync(temp,bytes,{flag:'wx',mode:0o600});
    renameSync(temp,file);
  }finally{rmSync(temp,{force:true});}
}

export function createRecastPlanTool(context,run=runRecastScript) {
  const {tasks,projects}=context;
  const drafts=new Map(),scans=new Map();
  return ['recast_plan','新模板先 inspect 核对带帧号的抽帧图，按实际镜序 prepare 自动路由、复用和制作首帧。pending 原参数继续。逐镜检查 review 返回的预览后 publish 展示整版，等待用户确认。',{
    action:{type:'string',required:true,enum:['inspect','prepare','publish']},
    shots:{type:'array',items:{type:'object',additionalProperties:false,properties:shotParameters}},
    version:{type:'string',description:'仅 publish 使用 review 返回的版次。'},
  },async (args,exec)=>{
    const {selected,signal,binding,check}=customTemplateContext(context,exec);
    const {root,projectId,key}=selected;
    const {action,shots,version}=args;
    const draftFile=tasks.home&&join(tasks.home,'recast-planning','draft-'+sha(JSON.stringify([projectId,key]))+'.json');
    const latestDraft=()=>drafts.get(projectId)??(draftFile&&readJson(draftFile));
    const file=filmProjectPath({sourceWorkspace:root},canonical);
    const runPlan=async extra=>{
      check();
      const result=await run(selected,extra,'plan_storyboard.py');
      check();
      return result;
    };
    const review=async draftVersion=>{
      const result=await recastStoryboard(tasks,projects,{expectedProject:binding},{draftVersion});
      check();
      if(result.stage!=='review')throw Error('recast_storyboard_changed');
      return result;
    };
    if(action==='inspect'&&Object.keys(args).length===1){
      const {signature,...report}=await runPlan([]);
      scans.set(projectId,{key,signature});
      const layout=previousLayout(tasks,signature);
      return layout?{...report,previousLayout:layout}:report;
    }
    if(action==='publish'&&Object.keys(args).length===2){
      const draft=latestDraft();
      if(!draft||draft.key!==key||draft.version!==version)throw Error('recast_draft_missing');
      const board=await review(version);
      if(latestDraft()?.hash!==draft.hash||board.manifestSha256!==draft.hash)throw Error('recast_storyboard_changed');
      publishRecastDraft(root,board,draft.previous);
      stageLayout(tasks,projectId,board.manifestSha256,draft.signature,draft.shots);
      return {stage:'ready',version,manifestPath:canonical,generateShots:board.generateShots};
    }
    if(action!=='prepare'||Object.keys(args).length!==2||!Array.isArray(shots)||!shots.length||shots.length>50)invalid();
    const json=JSON.stringify(shots);
    if(Buffer.byteLength(json)>96000)invalid();
    const previous=existsSync(file)?sha(readFileSync(file)):null;
    const params=['--shots-json',json];
    const draft=await runPlan(params);
    let result=draft;
    if(draft.stage==='needs_images'){
      const images=[];
      const deadline=Date.now()+85000;
      for(const shot of draft.shots){
        validateRecastShot(shot);
        check();
        const geometry=shots.find(s=>s.id===shot.shotId)?.still?'still':'video';
        const frame=await tasks.recastFrame(selected,shot,{signal,check,geometry,waitMs:Math.max(0,deadline-Date.now())});
        check();
        if(frame.stage==='pending')return frame;
        if(frame.stage!=='ready')invalid();
        const {stage,...receipt}=frame;
        images.push(receipt);
      }
      result=await runPlan([...params,'--images-json',JSON.stringify(images)]);
    }
    if(result.stage!=='review'||!result.version)invalid();
    const board=await review(result.version);
    const scan=scans.get(projectId);
    drafts.set(projectId,{key,version:board.version,hash:board.manifestSha256,previous,
      signature:scan?.key===key?scan.signature:undefined,shots:layoutHint(shots)});
    if(draftFile)saveJson(draftFile,drafts.get(projectId));
    return result;
  }];
}
