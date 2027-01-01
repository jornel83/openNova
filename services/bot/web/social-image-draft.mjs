import {sensitiveBrief,socialConfig,socialMentions,socialScenes,socialSceneRatio,socialOptions,socialFrame} from '../images/social-image-spec.mjs';
import {h3Capabilities,h3NativeSizes,h3Quality,h3ReferenceGrid,sameRatio} from '../images/h3-native.mjs';
import {arkCanvases,requestedDimensions,requestedProvider,requestedQuality} from '../images/static-image-spec.mjs';
import {ambiguousSocialSources,excludedSocialSource,missingSocialSlot,socialEditRequest,suggestSocialTarget} from '../images/social-image-target.mjs';
export const {maxRefs,maxPrompt,looks}=socialConfig;

// The scene and look indices are part of the persisted request format.
export const scenes=[
 ['柔和的窗光落在素色衣衫上，勾勒出细腻的东方古典人像。','画一组国风人像。长发女子身穿月白色衣衫，侧身低头，窗外的阳光洒进书房，安静自然。','#76513d'],
 ['用新鲜果切和透明气泡衬托产品，留住夏日的清凉感。','给柚子气泡水做一张夏日海报。易拉罐悬在空中，周围是新鲜柚子切片、绿叶和透明气泡，清爽明亮。','#167d8e'],
 ['用满幅风景搭配手写大标题，做一张有故事的旅行封面。','用秋日旅行的风景做一张笔记封面。明亮的黄花、远山和湖光，配米白色手写大标题「秋日来信」。','#a36c24'],
 ['把窗边小猫、手边的书和咖啡画成一组温暖的插画头像。','画一组旧书店主题的方形头像。窗台上打盹的橘猫、咖啡和书页，复古印刷质感。','#9b4c32'],
 ['以夜色山水做背景，用醒目的文字标出直播主题。','做一张周五晚八点的直播预告，静谧月光和层叠山水，主题是「山野夜谈」。','#274464'],
 ['把小物件放进真实的生活场景，用自然光突出材质。','为 OpenNova 智能挂件拍一组生活方式配图。柔和的侧光，暖木色桌面、咖啡和书，突出金属质感。','#7a573d']
].map(([caption,prompt,color],scene)=>({title:socialScenes[scene],caption,prompt,color,
  ratio:socialSceneRatio(scene)}));
export const lookTitles={camera:'相机',tone:'配色',style:'风格'};
export const ratioLabel=value=>value==='auto'?'智能比例':value;
export const promptHint='上传参考图、输入文字或 @ 主体，描述你想生成的图片。';
export const referencePrompt='保留参考图主体与主要构图，优化画面细节和光影。';
export const creationPrompt='参考图片中的主体和风格，按所选画幅重新构图。';
export const referenceLabels={auto:'AI 判断',edit:'原图修改',reference:'参考创作'};
export const referenceNote='参考创作会重新构图，透明区域按白底处理。';
export const imageAnalysisNote='会将所选图片的预览发给当前模型分析，用于规划画面，可能使用云端服务。预览会压缩并移除元数据。';
export function previewNotice(target){
  if(!target)return imageAnalysisNote;
  if(!target.vision)return '当前分析模型不支持看图。请在模型设置中选择支持图片的模型。';
  return imageAnalysisNote.replace('当前模型',' '+target.model+' ');
}
export const lookKeys=Object.keys(looks);
export const selectedLooks=draft=>lookKeys.filter(key=>draft[key] && looks[key][draft[key]]);
export const reviewing=item=>item.visualReview?.status==='pending';
export const running=item=>item.status==='pending'||item.status==='running'||reviewing(item);

export function newDraft(mode){
  const draft={scene:-1,prompt:'',refs:[],ratio:'1:1',quality:'1K',count:1,camera:0,tone:0,style:0};
  // The dedicated legacy cover shortcut keeps its original preset.
  return mode==='cover'?useExample({...draft,ratio:scenes[2].ratio,quality:'2K'},2):draft;
}

export function useExample(draft,scene){
  const item=scenes[scene];
  const custom=draft.prompt.trim() && ![referencePrompt,creationPrompt].includes(draft.prompt) && !scenes.some(s=>s.prompt===draft.prompt);
  if(!item || (draft.scene===scene && draft.prompt===item.prompt)){
    return {...draft,scene:-1,prompt:custom?draft.prompt:''};
  }
  return {...draft,scene,prompt:custom?draft.prompt:item.prompt};
}

export function restoredDraft(round){
  const {scene,prompt,refs,ratio,quality,count,camera,tone,style}=round;
  return {scene,prompt,refs:[...refs],ratio:round.frame||ratio,quality,count:count===1?1:2,camera,tone,style,
    ...refs.length&&{referenceMode:round.referenceMode??round.imageMode??'edit'},
    modelChoice:round.provider??'spark',chosen:{ratio:round.frame||ratio,quality},
    detached:!refs.length};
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

export function withHistoryImage(draft,file){
  const {chosen={}}=draft;
  // New edits follow the referenced file's oriented pixels. Existing
  // explicit selections belong to this draft, not its source round.
  return {...draft,refs:[file],originalId:file.id,detached:false,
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
  return {...draft,refs,originalId,detached:!refs.length,
    ...!refs.length&&{referenceMode:undefined,chosen:draft.chosen&&{...draft.chosen,referenceMode:undefined}},
    prompt:!refs.length&&[referencePrompt,creationPrompt].includes(prompt)?'':prompt};
}

// Preserve the original numbers for editing. The service resolves the same
// first-mention order when constructing the request to the image provider.
export function effectiveReferences({prompt,refs},rounds){
  return socialMentions(prompt,refs,rounds).order.map(i=>refs[i]);
}

// Old servers never receive an extra field. A user's explicit reference
// request, however, must not turn into a same-aspect edit when support drops.
function modeFor(draft,caps){
  if(!draft.refs.length)return;
  if(draft.referenceMode==='reference')return 'reference';
  if(caps?.reference?.length)return draft.referenceMode||'auto';
}

// An explicit selection (including one restored from history) must never
// silently move to another canvas. Auto uses only the service's verified list.
export function nativeSelection(draft,h3Image,rounds){
  let refs;
  try{refs=effectiveReferences(draft,rounds);}
  catch{return {options:[],issue:'请先核对图片编号。'};}
  const referenceMode=modeFor(draft,h3Image);
  const options=socialOptions(h3Image,refs,referenceMode);
  if(!options.length){
    const issue=referenceMode==='reference'&&h3Image===arkCanvases?'当前模型未开放独立参考创作，请切回 Spark 或改用原图修改。':
      referenceMode==='edit'?'原图修改需要匹配首图比例，请改用参考创作或更换图片。':
      referenceMode&&refs.some(f=>!h3ReferenceGrid(f.width,f.height))?'当前参考图无法完整编码，请更换图片。':
      referenceMode==='reference'?'当前服务未开放可用的参考创作画幅。':
      refs.length?'当前服务不支持这组参考图的原始比例，请更换图片或移除参考图。':
      '当前服务没有已验证的文生图尺寸。';
    return {options,issue};
  }
  // A square default does not lock the aspect of an edit or a written request.
  // Controls and historical selections always take precedence over the text.
  const first=refs[0];
  const implicit=!draft.chosen?.ratio&&(draft.ratio==='auto'||draft.ratio==='1:1');
  const dims=requestedDimensions(draft.prompt);
  let ratio=draft.ratio;
  if(implicit&&dims.length)ratio=options.find(o=>dims.every(([w,h])=>sameRatio(w,h,o.size)))?.frame;
  else if(first&&implicit){
    const original=Object.keys(socialConfig.sizes).find(frame=>sameRatio(first.width,first.height,socialConfig.sizes[frame][0].join('x')));
    ratio=original??'auto';
  }
  if(!ratio)return {options,issue:'描述中的画幅与当前可用比例不符，请核对尺寸或手动选择。'};
  const ark=h3Image===arkCanvases;
  const chosen=ark?draft.chosen?.arkQuality||draft.chosen?.quality:draft.chosen?.quality||draft.chosen?.sparkQuality;
  const tier=chosen||requestedQuality(draft.prompt,dims);
  if(tier===null)return {options,issue:'请在「比例与清晰度」中明确选择一个可用档位。'};
  const resolve=quality=>{
    const match=socialFrame({...draft,ratio,quality,referenceMode},refs[0],h3Image,refs.length,refs);
    return options.find(item=>item.size===match?.size&&item.quality===quality);
  };
  const native=first?.id&&h3Quality(first.width+'x'+first.height);
  const inherited=native&&rounds?.some(r=>r.quality===native&&r.candidates?.some(c=>c.file?.id===first.id));
  const preferred=tier||(ark?'2K':inherited?native:draft.quality);
  let size=resolve(preferred);
  // Only an untouched default can adapt to a 1K-only service. Keep an
  // explicit selection (including a restored draft) through config changes.
  if(!inherited&&!tier&&draft.quality==='2K'&&!ark){
    const fallback=resolve('1K');
    if(!size||ratio==='auto'&&first&&fallback&&sameRatio(first.width,first.height,fallback.size)&&
      !sameRatio(first.width,first.height,size.size))size=fallback;
  }
  const issue=size?'':'当前比例的 '+preferred+' 尺寸不可用，请重新选择原生画幅。';
  return {options,size,issue,preferred,ratio};
}

export function suggestedPrompt(draft,caps,rounds){
  const mode=modeFor(draft,caps);
  if(mode==='reference')return creationPrompt;
  if(mode!=='auto')return referencePrompt;
  const target=nativeSelection(draft,caps,rounds).size;
  return target&&!socialOptions(caps,effectiveReferences(draft,rounds)).some(o=>o.size===target.size)?creationPrompt:referencePrompt;
}

// The picker is local. Neither this catalogue nor a previous successful
// read may authorize generation, including retries of saved rounds.
const sparkMenu=Object.freeze({version:1,create:h3NativeSizes,edit:h3NativeSizes,multi:h3NativeSizes});
const referenceMenu=Object.freeze({...sparkMenu,reference:h3NativeSizes});
export function composerCanvas(draft,route,rounds,previous){
  const prior=previous?.provider===route.provider&&previous.modelRevision===route.modelRevision?previous.caps:null;
  const useReference=draft.refs.length&&
    (draft.referenceMode==='reference'||route.provider==='spark'&&(route.caps??prior)?.reference?.length);
  const menu=route.provider==='spark'?(useReference?referenceMenu:sparkMenu):route.provider==='ark'?arkCanvases:null;
  if(!menu)return {options:[],supported:false};
  const local=nativeSelection(draft,menu,rounds);
  const live=route.caps&&nativeSelection(draft,route.caps,rounds);
  const cached=!live&&prior&&nativeSelection(draft,prior,rounds);
  // Preserve the smart default on a limited service through a failed
  // refresh. Explicit choices stay visible even when support disappears.
  const size=live?.size||cached?.size||local.size;
  // Offline drafts can use the catalogue. A verified empty mode, however,
  // has no selectable size until the service advertises one.
  const available=live?new Set(live.options.map(o=>o.size)):null;
  const issue=local.issue||(live&&!available.size?(useReference?live.issue:'当前服务暂无匹配的画幅，请稍后刷新连接。'):
    live&&!live.size?'当前服务不支持所选尺寸'+(size?'（'+size.frame+' · '+size.quality+'）':'')+'，请重新选择画幅。':'');
  let modes;
  if(useReference){
    try{
      const refs=effectiveReferences(draft,rounds);
      const caps=route.caps||menu;
      modes={auto:!!caps.reference?.length,edit:socialOptions(caps,refs,'edit'),reference:socialOptions(caps,refs,'reference')};
    }catch{/* A missing @ slot is reported above. */}
  }
  return {...local,size,issue,available,supported:!!live?.size,modes};
}

export function imageRoute(config,prompt,frozen,modelChoice){
  const explicit=frozen?null:requestedProvider(prompt);
  const provider=frozen||modelChoice||explicit||config?.provider||'spark';
  const modelRevision=config?.revision;
  const route={provider,modelRevision,explicit,...config?.analysisTarget&&{analysisTarget:config.analysisTarget}};
  if(config?.provider&&(!modelRevision||typeof modelRevision!=='string'))return {...route,error:'image_model_invalid'};
  if(!frozen&&(explicit==='ambiguous'||modelChoice&&explicit&&explicit!==modelChoice))
    return {...route,error:'image_model_ambiguous'};
  if(!['ark','spark'].includes(provider))return {...route,error:'image_model_invalid'};
  if(provider==='spark'&&config?.sparkError)return {...route,error:config.sparkError};
  if(config?.available?config.available[provider]!==true:provider==='ark')
    return {...route,error:'image_model_unavailable'};
  if(provider==='ark')return {...route,caps:arkCanvases};
  if(!config?.available&&config?.configured===false)return {...route,error:'spark_api_disconnected'};
  const caps=config?.available||config?.configured===true?h3Capabilities(config.h3Image):null;
  return caps?{...route,caps}:{...route,error:'spark_image_capabilities_unavailable'};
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
export async function submitImageAction({api,session,selectProject,revision,fields,draft,progress,planning,sending,active,rounds,requested,route}){
  if(draft && invalidDraft(draft,rounds))throw Error('social_image_invalid');
  const resumes=fields&&['retry','direct','confirmPlan','reanalyze','repair'].includes(fields.action);
  let canvas,authorization,referenceMode;
  if(draft||resumes){
    progress('正在核对图片模型和原生画幅…');
    let config;
    try{config=await api.call('social-image-config',{});}
    catch{throw Error('spark_image_capabilities_unavailable');}
    if(!active())return;
    const round=resumes&&rounds?.find(item=>item.id===fields.roundId);
    const {provider,modelRevision,caps,error}=imageRoute(config,draft?.prompt,resumes&&(round?.provider||'spark'),draft?.modelChoice);
    if(route&&(route.provider!==provider||route.modelRevision!==modelRevision))throw Error('image_model_changed');
    if(error)throw Error(error);
    // A previous review grant never authorizes sending a new result. Source
    // previews used to plan edits have their own permission (allowVision).
    authorization={provider,modelRevision,...draft?.modelChoice&&{modelChoice:draft.modelChoice},allowReview:false};
    if(draft?.refs.length||fields?.allowVision){
      const target=config.analysisTarget;
      if(route&&route.analysisTarget?.key!==target?.key)throw Error('image_model_changed');
      if(target)authorization.analysisKey=target.key;
    }
    if(draft){
      referenceMode=modeFor(draft,caps);
      if(route&&modeFor(draft,route.caps)!==referenceMode)throw Error('unsupported_spark_image_size');
      // Pin the pixels displayed before the await. Even an auto selection
      // must not silently follow a service change during the click.
      const pinned=requested?{...draft,ratio:requested.frame,quality:requested.quality,chosen:requested}:draft;
      canvas=nativeSelection(pinned,caps,rounds).size;
      if(!canvas||requested&&requested.size!==canvas.size)throw Error(provider==='ark'?'unsupported_seedream_size':'unsupported_spark_image_size');
    }else{
      if(!round)throw Error('social_image_changed');
      let refs=round.order?.map(index=>round.refs[index])??round.refs;
      if(fields.action==='repair'){
        const item=round.candidates?.find(c=>c.index===fields.index);
        if(!item?.file||item.canRepair===false||!['failed','uncertain'].includes(item.visualReview?.status)||fields.confirmed!==true||fields.allowVision!==true)
          throw Error('image_repair_unavailable');
        refs=[item.file];
      }
      // Repairs are edits of the reviewed result; retries use the initial
      // ordered references. Recovering a receipt bypasses this new-job path.
      const mode=fields.action==='repair'?'edit':fields.action==='reanalyze'?round.referenceMode:round.imageMode??round.referenceMode;
      canvas=socialOptions(caps,refs,mode).find(o=>o.frame===(round.frame||round.ratio)&&o.quality===round.quality);
      if(!canvas)throw Error(provider==='ark'?'unsupported_seedream_size':'unsupported_spark_image_size');
    }
  }
  if(!session.projectId){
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
    const {scene,prompt,refs,count,camera,tone,style}=draft;
    const {frame:ratio,quality}=canvas;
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
    payload={action:'generate',scene,prompt:prompt.trim()?prompt:suggestedPrompt(draft,route?.caps,rounds),refs:ids,ratio,quality,count,camera,tone,style,
      ...ids.length&&{allowVision:true},...referenceMode&&{referenceMode},...draft.detached&&!ids.length&&{detached:true}};
  }
  // When polling advanced after a lost receipt, never convert a repeated click
  // into a fresh paid request. Leave the draft intact for manual confirmation.
  // An auto and an explicit pick may describe the same pixels. Compare the
  // resolved canvas below, so neither a config refresh nor choosing the
  // displayed tier again can turn a lost reply into a second job.
  const key=JSON.stringify(draft?{...payload,ratio:undefined,quality:undefined,referenceMode:undefined}:{...payload,allowReview:undefined});
  const prior=session.pending.get(key),modelKey=JSON.stringify([authorization,referenceMode]);
  if(prior&&(revision!==prior.revision||canvas?.size!==prior.size||prior.modelKey!==modelKey)){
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
  session.pending.set(key,{actionId,revision,size:canvas?.size,modelKey});
  session.submitted=true;
  if(draft||['reanalyze','repair'].includes(payload.action))planning?.({projectId:id,id:actionId,startedAt:Date.now(),
    ...payload.action==='reanalyze'&&{retryRoundId:payload.roundId},
    stage:payload.action==='reanalyze'?'等待重新分析，暂不生成图片':'等待分析进度'});
  if(['generate','repair','confirmPlan','direct','retry'].includes(payload.action))sending?.(id,actionId);
  const response=await api.call('social-image-action',{...payload,...authorization,actionId,expectedProject,revision});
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
