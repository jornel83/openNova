import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {h3Quality} from './h3-native.mjs';
import {captureImageSources,directoryProof,verifyImageSources,withVisionSources} from './chat-image-sources.mjs';
import {draftable,evaluateDraft,forgetConsent,inheritDraft,interpretTurn,offlineDraft,ordinaryImageTurn,
  sameAttachments,updateDraftBrief,validBrief} from './chat-image-drafts.mjs';
import {socialMentions} from './social-image-spec.mjs';
import {missingSocialSlot} from './social-image-target.mjs';
import {chooseReference,freshRoles,pictureIntent,proposeContinuity,updateRoles,verifyCardDirectory} from './chat-image-lineage.mjs';
import {chatImageReferenceErrors} from './chat-image-messages.mjs';
import {sparkErrors} from '../spark-messages.mjs';

const check=(ok,code='image_plan_changed')=>{if(!ok)throw Error(code);};
const allowed=t=>ordinaryImageTurn(t)&&t.status==='completed';
const fresh=(turn,slot)=>turn.projectId===slot.projectId&&turn.binding?.cwd===slot.workspace&&allowed(turn)&&turn.input===slot.original;
const pick=slot=>({operationId:slot.operationId,text:slot.text,size:slot.route?.size,planRevision:slot.planRevision});
const sameDraft=(a,b)=>!!a&&a.operationId===b.operationId&&a.planRevision===b.planRevision;
const reason=code=>({
  ...sparkErrors,
  image_model_changed:'模型或账号已更新，请重新检查方案。',
  image_model_unavailable:'图片模型暂不可用，请检查媒体生成设置。',
  image_model_ambiguous:'请在需求中明确使用一个图片模型。',
  ...chatImageReferenceErrors,
  image_analysis_failed:'未能完整提取角色描述。可重新授权看图，尚未提交生成。',
  unsupported_spark_image_size:'当前尺寸不可用，请重新检查画幅。',
  unsupported_seedream_size:'当前尺寸不可用，请重新检查画幅。',
}[code]??'未完成检查，已保留草稿。请核对连接和原图后重试。');

export function createImageContinuations({ops,projects,pipeline,signal,load,save,slotId,makeRow,publicPlan,
  safeError,journal,verifyOwner,validateTarget,commit,active}){
  const interruptions=new Map();
  function record(slot,row,code){
    const failed=!!code;
    const next={...row,targetPath:slot.targetPath,status:failed?'failed':'awaiting_confirmation',phase:failed?'preparing':'confirmation',
      imagePlan:publicPlan(slot),generation:{provider:slot.route.provider,model:slot.route.model,size:slot.route.size}};
    delete next.finishedAt;delete next.error;
    if(failed)Object.assign(next,{error:code,finishedAt:Date.now()});
    const saved=save(slot,next);
    syncChoices(slot,true);
    return saved;
  }
  function revoke(slot,row,replacedBy){
    forgetConsent(slot);
    slot.revoked=true;
    slot.reason=replacedBy?'已由后续方案接替。':'草稿已撤销。';
    const imagePlan={...publicPlan(slot),draft:false,revoked:true};
    save(slot,{...row,status:'cancelled',phase:'cancelled',finishedAt:Date.now(),imagePlan});
    syncChoices(slot,false,replacedBy);
  }
  function syncChoices(slot,available,replacedBy){
    if(slot.method==='choose')return;
    // Every dependent choice refers to one exact revision. Refresh the
    // displayed summary and authority together, or retire just this item.
    const linked=ops.db.prepare("SELECT body FROM records WHERE kind='tool' AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.imagePlan.method')='choose'").all(slot.projectId);
    for(const {body} of linked){
      const other=JSON.parse(body);
      if(!draftable(other)||other.id===replacedBy)continue;
      const choice=load(other.id);
      if(!choice?.choices?.some(c=>c.operationId===slot.operationId))continue;
      choice.choices=available?choice.choices.map(c=>c.operationId===slot.operationId?pick(slot):c):
        choice.choices.filter(c=>c.operationId!==slot.operationId);
      if(!choice.choices.length)revoke(choice,other,replacedBy);
      else{
        choice.planRevision=randomUUID();
        save(choice,{...other,imagePlan:publicPlan(choice)});
      }
    }
  }
  function resumable(row,slot){
    return slot&&draftable(row)&&!slot.revoked&&!slot.sourceId&&!slot.envelope&&!journal(row)
      &&row.projectId===slot.projectId&&row.id===slot.operationId&&row.requestId===slot.requestId&&
      row.imagePlan?.planRevision===slot.planRevision;
  }

  // .105 persisted the failed tool and request but no plan. Derive a
  // reversible draft from the request, never from a path in the model text.
  // Startup does no network access, staging, vision work or generation.
  async function restore(row){
    if(row.status!=='failed'||row.phase!=='preparing'||row.imagePlan||row.artifact||row.generation||
       !/^image-[a-f0-9]{40}$/.test(row.id)||load(row.id)||journal(row))return;
    try{
      const turn=ops.request(row.requestId),project=projects.store.get(row.projectId);
      if(!allowed(turn)||turn.projectId!==row.projectId||project?.status!=='active'||
        row.workspace!==project.workspace||turn.binding?.cwd&&turn.binding.cwd!==row.workspace)return;
      const slot={id:slotId(row.id),kind:'chat_image_plan',operationId:row.id,projectId:row.projectId,
        requestId:row.requestId,original:turn.input,workspace:row.workspace,directoryProof:directoryProof(row.workspace),
        targetPath:join(row.workspace,'图片-'+row.id+'.png')};
      const live=()=>{signal.throwIfAborted();check(fresh(ops.request(turn.id),slot));};
      validBrief(turn.input);
      if(!turn.images?.length&&row.error!=='edit_reference_required')return;
      Object.assign(slot,turn.images?.length?await captureImageSources({ops,projects,turn,input:{mode:'edit'},signal,live,
        request:{binding:{cwd:row.workspace}}}):{text:turn.input,refs:[],history:[]});
      live();
      const earlier=pending(slot,true);
      if(!slot.refs.length&&!earlier.length)return;
      offlineDraft(slot,pipeline);
      const repeated=earlier.some(d=>sameAttachments(d.refs,slot.refs));
      if(earlier.length&&(!slot.refs.length||repeated)){
        slot.sameImage=repeated;
        slot.choices=earlier.map(pick);
        slot.method='choose';
        slot.reason=slot.sameImage?'重复上传了同一张图片，请选择要沿用的原需求。':'旧版未保存修改方案，请先选择要继续的任务。';
      }
      const current=ops.get(row.id);
      if(current.imagePlan||current.phase!=='preparing'||current.status!=='failed'||load(row.id)||journal(current))return;
      commit(()=>save(slot,{...current,targetPath:slot.targetPath,imagePlan:publicPlan(slot)}));
    }catch{/* No authority to recover an unavailable or invalid original. */}
  }

  function pending(slot,legacy=false){
    const list=[];
    const session=ops.request(slot.requestId).sessionId;
    if(!session)return list;
    const rows=ops.db.prepare("SELECT body FROM records WHERE kind='tool' AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.operation')='image_generate' ORDER BY rowid DESC");
    const seen=new Set();
    for(const {body} of rows.iterate(slot.projectId)){
      const row=JSON.parse(body);
      seen.add(row.requestId);
      for(const f of row.imagePlan?.refs??[])if(f?.sourceRequestId)seen.add(f.sourceRequestId);
      if(row.requestId===slot.requestId||!draftable(row)||row.imagePlan?.method==='choose'||row.imagePlan?.needsReferenceChoice)continue;
      const prior=load(row.id);
      if(!resumable(row,prior)||prior.workspace!==slot.workspace||legacy&&!prior.refs?.some(f=>f.attachment))continue;
      const turn=ops.request(row.requestId);
      if(!fresh(turn,prior)||turn.sessionId!==session)continue;
      list.push(prior);
      if(list.length===4)break;
    }
    if(list.length||legacy)return list;
    // A previous user message can carry an image without any tool call.
    // Only its metadata goes into the follow-up classifier.
    const requests=ops.db.prepare("SELECT body FROM records WHERE kind='request' AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.sessionId')=? AND json_array_length(body,'$.images')>0 ORDER BY rowid DESC LIMIT 8");
    for(const {body} of requests.all(slot.projectId,session)){
      const turn=JSON.parse(body);
      if(turn.id===slot.requestId||seen.has(turn.id)||turn.sessionId!==session||!allowed(turn)||turn.binding?.cwd!==slot.workspace)continue;
      try{
        validBrief(turn.input);
        list.push({historical:true,operationId:'attachment-'+turn.id,requestId:turn.id,original:turn.input,
          text:turn.input,refs:turn.images,projectId:turn.projectId,workspace:slot.workspace});
      }catch{continue;}
      if(list.length===4)break;
    }
    return list;
  }
  function verifyBase(slot,base){
    check(base.projectId===slot.projectId&&base.workspace===slot.workspace&&fresh(ops.request(base.requestId),base));
    check(ops.request(base.requestId).sessionId===ops.request(slot.requestId).sessionId);
    if(base.historical)return;
    const original=load(base.operationId);
    check(sameDraft(original,base)&&resumable(ops.get(base.operationId),original)&&!active.has(base.operationId));
    verifyCardDirectory(ops,projects,original);
  }
  async function inherit(slot,base,delta,guard,abort,input){
    verifyBase(slot,base);
    if(base.historical){
      const turn=ops.request(base.requestId);
      const captured=await captureImageSources({ops,projects,turn,input:{mode:'edit'},signal:abort,live:guard,
        request:{binding:{cwd:slot.workspace}}});
      Object.assign(base,captured);
    }
    const attached=!!ops.request(slot.requestId).images?.length;
    const refs=attached?slot.refs:base.refs;
    if(attached&&base.refs.length){
      // Do not collapse an existing multi-image brief into a single new
      // upload or reassign an old source to another role without a choice.
      check(refs.length>=base.refs.length&&refs.every((f,i)=>base.refs[i]?.sha256===f.sha256||
        !base.refs.some(old=>old.sha256===f.sha256)),'edit_reference_required');
    }
    // New attachments have already been numbered by captureImageSources.
    // Otherwise use the card's existing numbers, never the mention order
    // of this one sentence. The delta model cannot invent or reorder IDs.
    const text=attached?slot.text:slot.original;
    check(!missingSocialSlot(text,refs.length),'edit_reference_required');
    const mapped=socialMentions(text,refs,[],{bound:true});
    if(mapped.addressed||delta.change&&socialMentions(delta.change,refs,[],{bound:true}).addressed)
      delta={...delta,change:mapped.text};
    inheritDraft(slot,base,delta);
    if(!attached){
      for(const key of ['referenceChain','referenceChoices','referenceChoice','previousFrame','roles','poseChange'])
        if(base[key]!==undefined)slot[key]=base[key];
    }
    // A replacement pose supersedes the old action, even when the last
    // local edit was still a draft. No old action is sent for generation.
    if(pictureIntent(mapped.text,input)==='pose'){
      slot.text=validBrief(mapped.text);
      slot.poseChange=true;
      if(!attached&&slot.referenceChoice==='current'&&slot.refs[0]?.operationId)
        proposeContinuity(ops,projects,slot,ops.request(slot.requestId),input);
    }
    if(!slot.roles)freshRoles(slot,ops.request(slot.requestId),input??{});
    if(!base.historical&&!slot.sameImage&&slot.refs.some(f=>!f.attachment))verifyImageSources(ops,projects,base);
    guard();verifyBase(slot,base);
    if(!slot.needsReferenceChoice)verifyImageSources(ops,projects,slot);
  }

  async function prepare(slot,{turn,request,input,callId,signal:abort,live}){
    const args={ops,projects,turn,request,input,signal:abort,live};
    const candidates=input.references?.length||!ordinaryImageTurn(turn)||pictureIntent(turn.input,input)==='new'?[]:pending(slot);
    let base;
    if(candidates.length){
      const delta=await interpretTurn({turn,drafts:candidates,signal:abort,guard:live,pipeline});
      if(delta.intent!=='new'){
        Object.assign(slot,turn.images?.length?await captureImageSources(args):{refs:[],text:validBrief(turn.input),history:[]});
        if(delta.intent==='unclear'){
          const current=pending(slot);
          check(candidates.every(base=>current.some(d=>sameDraft(d,base))));
          offlineDraft(slot,pipeline);
          slot.method='choose';
          slot.choices=candidates.map(pick);
          slot.reason='请先选择要继续的图片草稿。';
          return commit(()=>record(slot,{...makeRow(slot),callId}));
        }
        base=candidates[0];
        await inherit(slot,base,delta,live,abort,input);
      }
    }
    if(!base)Object.assign(slot,await captureImageSources(args));
    if(!base||turn.images?.length){
      freshRoles(slot,turn,input);
      if(slot.lineage){
        proposeContinuity(ops,projects,slot,turn,input);
        if(!slot.needsReferenceChoice&&slot.referenceChain)verifyImageSources(ops,projects,slot);
      }
      delete slot.lineage;
    }
    live();
    offlineDraft(slot,pipeline);
    if(slot.needsReferenceChoice){
      delete slot.referenceChoice;
      slot.reason='请先选择本轮使用的图片，确定角色后再继续。';
      return commit(()=>record(slot,{...makeRow(slot),callId}));
    }
    const row={...makeRow(slot),callId,status:'running',phase:'preparing'};
    commit(()=>{
      if(base){
        verifyBase(slot,base);
        if(!base.historical)revoke(base,ops.get(base.operationId),slot.operationId);
      }
      save(slot,row);
    });
    let code;
    try{
      code=await evaluateDraft(slot,pipeline,{guard:live,signal:abort,...(!base&&{input})});
      live();verifyImageSources(ops,projects,slot);
    }catch(error){
      code=safeError(error);
      offlineDraft(slot,pipeline);
      slot.reason=reason(code);
    }
    if(!base&&!code&&!slot.draft)slot.initialPlan=true;
    check(!load(slot.operationId)?.revoked);
    return commit(()=>record(slot,row,code));
  }


  // All transitions compare the version that was actually rendered. A
  // second click can read the same response, never reuse an older grant.
  function modify(slot,row,body,key,signature){
    const {action,operationId,expectedProject,planRevision,method,size,text,sourceId,referenceChoice,roles}=body;
    const prior=interruptions.get(operationId);
    if(prior?.key===key){
      check(signature===prior.signature,'command_id_conflict');
      return active.get(operationId);
    }
    check(resumable(row,slot)&&slot.planRevision===planRevision&&!!planRevision);
    check(!active.has(operationId)||action==='discard'&&prior);
    const stamp=()=>ops.put({id:key,kind:'chat_image_action',signature,operationId,projectId:slot.projectId});
    const ok={ok:true,operationId};
    if(action==='discard'){
      commit(()=>{stamp();revoke(slot,row);});
      prior?.cancel.abort();
      return ok;
    }
    check((slot.method==='choose')===(action==='choose'));
    check(!slot.needsReferenceChoice||referenceChoice!==undefined);
    if(referenceChoice!==undefined)check(action==='configure'&&typeof referenceChoice==='string'&&
      roles===undefined&&method===undefined&&size===undefined&&text===undefined,'image_action_invalid');
    check(method===undefined||['auto','reference','edit','redraw','create'].includes(method),'image_action_invalid');
    check(size===undefined||!!h3Quality(size),'image_action_invalid');
    if(action==='describe'){
      check(slot.method==='redraw'&&slot.draft&&slot.route?.size&&slot.sizes.includes(slot.route.size)&&
        !slot.description&&body.allowVision===true&&body.modelRevision===slot.route.modelRevision,'image_authorization_required');
    }
    const cancel=new AbortController(),abort=AbortSignal.any([signal,cancel.signal]);
    const guard=()=>{
      abort.throwIfAborted();
      verifyOwner(slot,expectedProject);
      const current=load(operationId);
      check(current?.planRevision===planRevision&&!current.revoked&&resumable(ops.get(operationId),current));
    };
    guard();
    const work=Promise.resolve().then(async()=>{
      guard();
      let code,base;
      delete slot.initialPlan;
      if(action==='describe'){
        const verify=()=>{guard();pipeline.assert(slot.route);verifyImageSources(ops,projects,slot);};
        verify();
        try{
          await pipeline.verify(slot.route,[],abort);
          verify();
          const result=await withVisionSources(ops,slot,refs=>pipeline.describe({route:slot.route,refs,text:slot.text,
            allowVision:true,signal:abort,verify}));
          verify();
          await pipeline.verify(slot.route,[],abort);
          verify();
          check(result?.description?.trim()&&result?.prompt?.trim(),'image_analysis_failed');
          const {sizes,editSizes,referenceSizes,autoSizes}=slot;
          forgetConsent(slot);
          slot.description=result.description;
          slot.report={prompts:[result.prompt],summary:result.description};
          Object.assign(slot,{draft:false,methodChoice:'redraw',sizes,editSizes,referenceSizes,autoSizes,redrawSizes:sizes});
          slot.reason='请核对角色描述、动作和实际提示词，确认后只按文字生成。';
        }catch(error){
          guard();
          code=safeError(error);
          if(['unsupported_spark_image_size','unsupported_seedream_size','image_model_changed','image_model_unavailable',
            'spark_image_capabilities_unavailable'].includes(code))offlineDraft(slot,pipeline);
          slot.planRevision=randomUUID();
          slot.reason=reason(code);
        }
      }else{
        if(referenceChoice!==undefined)chooseReference(slot,referenceChoice);
        if(roles!==undefined)updateRoles(slot,roles);
        if(action==='choose'){
          const selected=slot.choices?.find(c=>c.operationId===sourceId);
          base=pending(slot).find(c=>sameDraft(c,selected??{}));
          check(base);
          // Legacy cards contain no model delta. Present the complete
          // follow-up for editing instead of guessing which words matter.
          await inherit(slot,base,{change:slot.original},guard,abort);
          delete slot.choices;
          check(!slot.needsReferenceChoice,'edit_reference_required');
        }
        if(text!==undefined){
          const userText=validBrief(text);
          check(!missingSocialSlot(userText,slot.refs.length),'edit_reference_required');
          const mapped=socialMentions(userText,slot.refs,[],{bound:true});
          updateDraftBrief(slot,mapped.text);
          slot.poseChange=pictureIntent(mapped.text)==='pose';
        }
        verifyImageSources(ops,projects,slot);
        validateTarget(slot.workspace,slot.targetPath);
        try{
          code=await evaluateDraft(slot,pipeline,{signal:abort,guard,size,method});
        }catch(error){
          if(['image_action_invalid','image_plan_changed'].includes(error.message))throw error;
          code=safeError(error);
          offlineDraft(slot,pipeline);
          slot.reason=reason(code);
        }
        guard();verifyImageSources(ops,projects,slot);
      }
      guard();
      commit(()=>{
        if(base){
          verifyBase(slot,base);
          if(!base.historical)revoke(base,ops.get(base.operationId),operationId);
        }
        stamp();record(slot,row,code);
      });
      return ok;
    }).finally(()=>{interruptions.delete(operationId);active.delete(operationId);});
    interruptions.set(operationId,{key,signature,cancel});
    active.set(operationId,work);
    return work;
  }
  return {prepare,modify,restore,syncChoices};
}
