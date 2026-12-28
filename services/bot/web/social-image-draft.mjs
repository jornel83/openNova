import {sensitiveBrief, socialConfig, socialMentions, socialScenes, socialFrame} from '../images/social-image-spec.mjs';
import {ambiguousSocialSources,excludedSocialSource,missingSocialSlot,socialEditRequest,suggestSocialTarget} from '../images/social-image-target.mjs';
export const {maxRefs,maxPrompt,ratios,looks}=socialConfig;

// The scene and look indices are part of the persisted request format.
export const scenes=[
 ['柔和的窗光落在素色衣衫上，勾勒出细腻的东方古典人像。','画一组国风人像。长发女子身穿月白色衣衫，侧身低头，窗外的阳光洒进书房，安静自然。','#76513d'],
 ['用新鲜果切和透明气泡衬托产品，留住夏日的清凉感。','给柚子气泡水做一张夏日海报。易拉罐悬在空中，周围是新鲜柚子切片、绿叶和透明气泡，清爽明亮。','#167d8e'],
 ['用满幅风景搭配手写大标题，做一张有故事的旅行封面。','用秋日旅行的风景做一张笔记封面。明亮的黄花、远山和湖光，配米白色手写大标题「秋日来信」。','#a36c24'],
 ['把窗边小猫、手边的书和咖啡画成一组温暖的插画头像。','画一组旧书店主题的方形头像。窗台上打盹的橘猫、咖啡和书页，复古印刷质感。','#9b4c32'],
 ['以夜色山水做背景，用醒目的文字标出直播主题。','做一张周五晚八点的直播预告，静谧月光和层叠山水，主题是「山野夜谈」。','#274464'],
 ['把小物件放进真实的生活场景，用自然光突出材质。','为 OpenNova 智能挂件拍一组生活方式配图。柔和的侧光，暖木色桌面、咖啡和书，突出金属质感。','#7a573d']
].map(([caption,prompt,color],scene)=>({title:socialScenes[scene],caption,prompt,color,
  ratio:socialFrame({scene,ratio:'auto',quality:'1K'}).frame}));
export const lookTitles={camera:'相机',tone:'配色',style:'风格'};
export const ratioLabel=value=>value==='auto'?'智能比例':value;
export const promptHint='上传参考图、输入文字或 @ 主体，描述你想生成的图片。';
export const referencePrompt='保留参考图主体与主要构图，优化画面细节和光影。';
export const imageAnalysisNote='会将所选图片的预览发给当前模型分析，可能使用云端服务。';
export const lookKeys=Object.keys(looks);
export const selectedLooks=draft=>lookKeys.filter(key=>draft[key] && looks[key][draft[key]]);
export const running=({status})=>status==='pending'||status==='running';

export function newDraft(mode){
  const draft={scene:-1,prompt:'',refs:[],ratio:'auto',quality:'1K',count:2,camera:0,tone:0,style:0};
  return mode==='cover'?useExample(draft,2):draft;
}

export function useExample(draft,scene){
  const item=scenes[scene];
  const custom=draft.prompt.trim() && draft.prompt!==referencePrompt && !scenes.some(s=>s.prompt===draft.prompt);
  if(!item || (draft.scene===scene && draft.prompt===item.prompt)){
    return {...draft,scene:-1,ratio:'auto',prompt:custom?draft.prompt:''};
  }
  return {...draft,scene,ratio:item.ratio,prompt:custom?draft.prompt:item.prompt};
}

export function restoredDraft(round){
  const {scene,prompt,refs,ratio,quality,count,camera,tone,style}=round;
  return {scene,prompt,refs:[...refs],ratio,quality,count:count===1?1:2,camera,tone,style,detached:!refs.length};
}

// Keep inferred references out of the user's draft while typing. A different
// subject can start a new creation without retaining a previous portrait.
export function historySuggestion(draft,rounds,choices){
  // @图N refers to a slot added in this composer, never to a previous round.
  if(draft.refs.length||!draft.prompt.trim()||/@图\d/.test(draft.prompt))return null;
  if(choices)return {choices};
  if(!draft.detached&&rounds.length){
    const match=suggestSocialTarget(draft.prompt,rounds);
    if(match)return match;
  }
  return socialEditRequest(draft.prompt)?{choices:[]}:null;
}

export function withHistoryImage(draft,file,round){
  const {chosen={}}=draft;
  return {...draft,refs:[file],originalId:file.id,detached:false,
    ratio:chosen.ratio?draft.ratio:round?.frame||round?.ratio||'auto',
    quality:chosen.quality?draft.quality:round?.quality||draft.quality,
    count:chosen.count?draft.count:1};
}

// The first @ switches the provider from implicit references to a list.
// Include a previously chosen original once, following its slot after a drag.
// Ordinary uploads and an explicit list keep the user's exact ordering.
export function insertImageMention({prompt,refs,originalId},at,number){
  const slot=originalId?refs.findIndex(ref=>ref.id===originalId)+1:0;
  const base=slot&&slot!==number&&!/@图\d/.test(prompt)?'@图'+slot+' ':'';
  const prefix=base+prompt.slice(0,at)+'@图'+number+' ';
  return {prompt:prefix+prompt.slice(at+(prompt[at]==='@'?1:0)),caret:prefix.length};
}

export function moveReference(draft,from,to){
  const refs=[...draft.refs];
  if(!refs[from]||!refs[to]||from===to)return draft;
  refs.splice(to,0,refs.splice(from,1)[0]);
  const prompt=draft.prompt.replace(/@图([1-4])(?!\d)/g,(token,n)=>{
    const index=refs.indexOf(draft.refs[n-1]);
    return index<0?token:'@图'+(index+1);
  });
  return {...draft,refs,prompt};
}

export function removeReference(draft,index){
  const refs=draft.refs.filter((_,i)=>i!==index);
  const prompt=draft.prompt.replace(/@图(\d+)/g,(token,n)=>
    Number(n)===index+1?'':Number(n)>index+1 && n<=draft.refs.length?'@图'+(n-1):token);
  const originalId=draft.refs[index]?.id===draft.originalId?undefined:draft.originalId;
  return {...draft,refs,originalId,detached:!refs.length,prompt:!refs.length && prompt===referencePrompt?'':prompt};
}

// Preserve the original numbers for editing. The service resolves the same
// first-mention order when constructing the request to the image provider.
export function effectiveReferences({prompt,refs}){
  return socialMentions(prompt,refs).order.map(i=>refs[i]);
}

export function referenceOrder({prompt,refs,order}){
  if(!refs.length)return '';
  const selected=order??socialMentions(prompt,refs).order;
  return selected.map(i=>'图'+(i+1)).join('、');
}

export function invalidDraft(draft,rounds=[]){
  if(![1,2].includes(draft.count))return '每轮只能生成 1 或 2 张图片。';
  if(draft.refs.length>maxRefs)return '最多可添加 4 张参考图。';
  if(draft.prompt.length>maxPrompt)return '图片描述最多 1400 字，请精简后再试。';
  if(sensitiveBrief.test(draft.prompt))return '请先移除图片描述中的密钥、链接或文件路径。';
  try{
    const {text,order}=socialMentions(draft.prompt,draft.refs,rounds);
    if(draft.refs.length&&excludedSocialSource(text))return '要求中有不允许发送或引用的图片。请移除不参与的图片，并更新描述中的图号。';
    if(draft.refs.length&&missingSocialSlot(text,order.length))return '图号与所选图片不符，请核对图号或补充图片。';
    if(draft.refs.length&&ambiguousSocialSources(text,order.length))return '请核对本轮引用的图片和组别。批量修改请分次提交。';
  }
  catch{ return '找不到引用的参考图，请重新输入 @ 选择主体。'; }
  if(!draft.prompt.trim()&&!draft.refs.length)return '请添加描述或参考图。';
  return '';
}

export function imageSession(projectId){
  return {projectId,uploads:new WeakMap(),pending:new Map()};
}

// The create, each individual file and the generation have distinct replay
// keys. A second click after a lost response may only replay the same payload.
export async function submitImageAction({api,session,selectProject,revision,fields,draft,progress,planning,active,rounds}){
  if(draft && invalidDraft(draft,rounds))throw Error('social_image_invalid');
  if(!session.projectId){
    progress('正在检查 Spark 连接…');
    const config=await api.call('social-image-config',{});
    if(!active())return;
    if(config.configured===false)throw Error('spark_api_disconnected');
    const idea=draft.prompt.trim()||draft.refs[0]?.name||'参考图';
    session.creation??={action:'create',sceneId:'social',socialImage:true,actionId:crypto.randomUUID(),
      name:'图片创作 · '+Array.from(idea.split(/\r?\n/)[0]).slice(0,24).join(''),
      goal:'[图片创作] '+idea};
    progress('正在创建项目…');
    session.projectId=(await api.call('project-action',session.creation)).result.id;
  }
  const id=session.projectId;
  if(!active())return;
  if(session.creation && session.submitted){
    const {workflow}=await api.call('social-image-state',{projectId:id});
    if(!active())return;
    if(workflow?.projectId===id && workflow.rounds.length)return workflow;
  }
  let payload=fields;
  if(draft){
    const {scene,prompt,refs,ratio,quality,count,camera,tone,style}=draft;
    const ids=[];
    for(const ref of refs){
      if(!ref.file){ids.push(ref.id);continue;}
      const upload=session.uploads.get(ref.file)||{actionId:crypto.randomUUID()};
      session.uploads.set(ref.file,upload);
      if(!upload.id){
        progress('正在保存参考图 '+(ids.length+1)+' / '+refs.length);
        const result=await api.uploadProjectAsset({projectId:id,slot:'social-image',actionId:upload.actionId,file:ref.file});
        upload.id=result.reference.id;
        if(!active())return;
      }
      ids.push(upload.id);
    }
    payload={action:'generate',scene,prompt:prompt.trim()?prompt:referencePrompt,refs:ids,ratio,quality,count,camera,tone,style,
      ...ids.length&&{allowVision:true},...draft.detached&&!ids.length&&{detached:true}};
  }
  // When polling advanced after a lost receipt, never convert a repeated click
  // into a fresh paid request. Leave the draft intact for manual confirmation.
  const key=JSON.stringify(payload),prior=session.pending.get(key);
  if(prior&&revision!==prior.revision){
    session.pending.delete(key);
    throw Error('social_image_recheck');
  }
  progress('正在同步项目…');
  const {state}=await api.call('projects',{});
  if(!active())return;
  const expectedProject=await selectProject(id,state);
  if(!active())return;
  if(expectedProject?.projectId!==id)throw Error('project_state_changed');
  const actionId=prior?.actionId||crypto.randomUUID();
  session.pending.set(key,{actionId,revision});
  session.submitted=true;
  if(draft||payload.action==='reanalyze')planning?.({projectId:id,id:actionId,startedAt:Date.now(),
    ...payload.action==='reanalyze'&&{retryRoundId:payload.roundId},
    stage:payload.action==='reanalyze'?'等待重新分析，暂不生成图片':'等待分析进度'});
  const response=await api.call('social-image-action',{...payload,actionId,expectedProject,revision});
  if((draft||payload.action==='reanalyze')&&response?.needsReference===true){
    if(response.workflow&&response.workflow.projectId!==id)throw Error('social_image_changed');
    // The planner requested clarification and has not started a generation.
    session.pending.delete(key);
    return {needsReference:true,choices:response.choices??[]};
  }
  if(response?.workflow?.projectId!==id)throw Error('social_image_changed');
  session.pending.delete(key);
  return response.workflow;
}
