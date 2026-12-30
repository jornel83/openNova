// Follow only evidence in this result's own confirmed inputs. A chat tool
// can suggest what a picture is for. It cannot name an upload from history.
import {createHash} from 'node:crypto';
import {ordinaryImageTurn} from './chat-image-drafts.mjs';
import {directoryProof,directoryError,historyError,requiresRemountProof,verifyHistoryFiles} from './chat-image-evidence.mjs';
import {validImageRoles} from '../projects/social-image-policy.mjs';
import {socialMentions} from './social-image-spec.mjs';
import {excludedSocialSource,missingSocialSlot} from './social-image-target.mjs';

const ensure=(ok,code='image_reference_changed')=>{if(!ok)throw Error(code);};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const original=/原图|原始(?:上传|参考|角色|人物|底)?图|最初(?:的|上传的?)?(?:图|角色)|最早(?:的|上传的?)?图|原(?:来上传的|角色|人物|定妆)图/u;
const current=/(?:上一?[张幅]|上图|上(?:一版|面那张)|这[张幅]|刚(?:才)?(?:生成|做|画|修改)的|(?:当前|刚才|最新|最近|返工后)(?:的)?(?:成图|图片?|照片|版本|作品))/u;
const fresh=/(?:全新|新的|另一个|另一位|不同的|换(?:一个|个|一位|成))的?(?:人物|角色|主角|模特)|从头(?:画|设计)|不(?:要|再)?(?:用|沿用|参考)(?:之前|上次|原来|历史)/u;
const fixed=/(?:不要?|不必|不用|别|无需)(?:再)?(?:更?换|改动?|改变|调整)(?:人物|角色|原来|原有|的)*(?:姿势|动作|姿态)|(?:动作|姿势|姿态)(?:保持)?不变|(?:保持|保留|沿用)(?:现在|现有|原来|原有|原|的)*(?:姿势|动作|姿态)/u;
const pose=/(?:换|改|调整|变|新|另|再|重新|设计|摆|做|呈现|不同|输出|生成|创作|画).{0,24}(?:动作|姿势|姿态|体态|站姿|坐姿|造型动作|pose)|(?:动作|姿势|姿态|pose).{0,6}(?:改|变|换|调整|不同)|(?:换|改|变)(?:成|为).{1,8}(?:姿|着|起来)|(?:different|new|change)\s+(?:the\s+)?pose/iu;
const negative=/(?:不要|不能|不许|不准|禁止|不用|别|不再|无需|不)(?:再)?(?:把|将|使用|用|参考|沿用|发送|上传|发给|提交|带上|引用|传给|传输|提供|拿|以|选|基于)?/u;
const deniedTarget=/(?:旧图|原图|原始图|之前的图|历史图|已上传的图|参考图|当前图|上次的图)/u;
const excluded=new RegExp(negative.source+'(?:'+current.source+'|'+original.source+'|'+deniedTarget.source+')|(?:'+
  current.source+'|'+original.source+'|'+deniedTarget.source+')(?:图片?)?(?:不要|禁止|不能|不用|别)(?:再)?(?:提交|发|传|用|参与|作为|参考)','u');
// Rejecting the previous *pose* leaves the reference permission intact.
// Rejecting the image itself must not be interpreted as selecting that image.
const rejectPose=new RegExp(negative.source+'(?:'+current.source+'|'+original.source+'|'+deniedTarget.source+
  ')(?:图片?)?(?:中的?|的)?(?:原有|原来|旧)?(?:姿势|动作|姿态)','gu');
const plain=(text='')=>text.normalize('NFKC').replace(/「[^」]*」|“[^”]*”|"[^"]*"/gu,' ').replace(/\s+/gu,'');
export function deniesPastPicture(text){
  return excluded.test(plain(text).replace(rejectPose,''));
}

// Routing cues for older callers without a structured continuity hint.
// They never rewrite a prompt, authorize a model or select a path.
export function pictureIntent(text,input={}){
  const t=plain(text);
  if(fresh.test(t.replace(rejectPose,'')))return 'new';
  if(fixed.test(t))return 'local';
  if(t.replace(rejectPose,'')!==t)return 'pose';
  if(input.continuity)return input.continuity;
  if(pose.test(t))return 'pose';
  return original.test(t)?'original':undefined;
}

function roleOf(value){
  if(/风格|画风|笔触|色调|配色/u.test(value))return '风格';
  if(/构图|布局|视角|景别/u.test(value))return '构图';
  if(/姿势|姿态|动作|肢体/u.test(value))return '动作';
  if(/角色|人物|主角|模特|外观|外形|长相|形象|装扮|服饰|脸型/u.test(value))return '角色外观';
  return '参考图';
}
function sourceRoles(text,count,suggested){
  if(validImageRoles(suggested,count))return [...suggested];
  const roles=Array(count).fill('参考图');
  for(const [,n,part] of text.matchAll(/图([1-4])(?:中|里|的|上|是|提供|参考|用于|作为|用作|负责|取自|为)*([^，,、。；;和与图\n]{1,12})/gu)){
    if(Number(n)<=count)roles[n-1]=roleOf(part);
  }
  if(count===1&&roles[0]==='参考图'&&/(?:角色|人物|模特|主角)/u.test(text))roles[0]='角色外观';
  return roles;
}

export function freshRoles(slot,turn,input){
  if(!slot.refs.length)return;
  const suggested=input.pictureRoles?.length&&turn.images?.length?
    slot.refs.map(f=>input.pictureRoles[turn.images.findIndex(image=>image.id===f.id)]):undefined;
  slot.roles=sourceRoles(slot.text,slot.refs.length,suggested||undefined);
  if(pictureIntent(slot.text,input)==='pose'){
    slot.poseChange=true;
    if(slot.roles.length===1&&slot.roles[0]==='参考图')slot.roles[0]='角色外观';
  }
}

// .107 already froze the ordered references, request ID and hash map. Read
// those in place, following repair/source links only, never by matching a
// basename, a previous prompt, or a coincidentally identical pixel hash.
function trace(ops,projects,slot,anchor){
  const turn=ops.request(slot.requestId);
  const live=directoryProof(slot.workspace);
  const audit={live,seen:new Set(),entries:[],remounted:requiresRemountProof(slot.directoryProof,live)};
  try{
    ensure(turn.sessionId&&ordinaryImageTurn(turn)&&turn.projectId===slot.projectId&&
      turn.binding.cwd===slot.workspace&&(!turn.binding.sessionId||turn.binding.sessionId===turn.sessionId)&&
      (!slot.sessionId||turn.sessionId===slot.sessionId));
    const value=follow(ops,slot,turn,anchor,audit);
    if(audit.remounted){
      verifyHistoryFiles(ops,projects,slot,audit.entries,live);
      if(value)value.remounted=true;
    }
    return value;
  }catch(error){
    if([directoryError,historyError,'image_reference_file_changed'].includes(error.message))throw error;
    throw Error(historyError);
  }
}

function follow(ops,slot,turn,anchor,audit){
  const {seen}=audit,chain=[],links=[];
  let id=anchor;
  for(;;){
    ensure(!seen.has(id)&&seen.size<64);
    seen.add(id);
    const row=ops.get(id),plan=ops.get('chat-image-plan-'+id);
    const request=ops.request(row.requestId),artifact=row.artifact;
    ensure(plan.workspace===slot.workspace&&row.workspace===slot.workspace&&request.binding?.cwd===slot.workspace,directoryError);
    if(requiresRemountProof(plan.directoryProof,audit.live))audit.remounted=true;
    ensure(row.id===id&&request.id===row.requestId&&row.kind==='tool'&&row.operation==='image_generate'&&row.status==='completed'&&
      !row.imagePlan?.revoked&&!row.imagePlan?.supersededBy&&!row.supersededBy&&row.projectId===slot.projectId&&
      artifact?.path===row.targetPath&&artifact?.sha256&&plan.kind==='chat_image_plan'&&
      plan.operationId===id&&plan.requestId===row.requestId&&!plan.revoked&&plan.projectId===slot.projectId&&
      plan.targetPath===artifact.path&&plan.original===request.input&&
      ordinaryImageTurn(request)&&request.sessionId===turn.sessionId&&request.status==='completed'&&
      request.projectId===slot.projectId&&(!request.binding.sessionId||request.binding.sessionId===turn.sessionId)&&
      (!plan.sessionId||plan.sessionId===turn.sessionId),historyError);
    const refs=plan.refs,envelope=plan.envelope,context=envelope?.context;
    ensure(Array.isArray(refs)&&(!plan.sourceId||refs.length===1)&&
      context?.operationId===id&&context.workspace===slot.workspace&&
      context.binding?.requestId===row.requestId&&context.binding?.projectId===slot.projectId,historyError);
    if(!refs.length||plan.method==='redraw'){
      // A text-only generation ends the lineage. A method label alone
      // cannot turn a historical image input into an unreferenced result.
      ensure(!plan.sourceId&&envelope.arguments?.mode==='create'&&envelope.arguments.references?.length===0&&
        row.inputs?.length===0&&row.imagePlan?.method===plan.method&&
        (plan.method==='redraw'?refs.length>0:!refs.length&&row.imagePlan.refs?.length===0),historyError);
      audit.entries.push({row,plan,request});
      return;
    }
    ensure(plan.allowVision===true&&row.imagePlan?.allowVision===true&&refs.length<=4&&
      envelope.arguments?.references?.length===refs.length&&row.imagePlan.refs?.length===refs.length&&
      refs.every((f,i)=>f.path===envelope.arguments.references[i]&&f.sha256&&
        context.expectedReferenceHashes?.[f.path]===f.sha256&&row.imagePlan.refs[i].sha256===f.sha256&&
        (!f.attachment||f.id===row.imagePlan.refs[i].id&&
          (f.sourceRequestId??row.requestId)===(row.imagePlan.refs[i].sourceRequestId??row.requestId))),historyError);
    audit.entries.push({row,plan,request});
    chain.push([id,row.requestId,artifact.sha256,plan.planRevision,plan.sourceId,
      refs.map(f=>[f.operationId,f.sourceRequestId,f.id,f.sha256,f.path])]);
    if(refs.length===1&&refs[0].operationId){
      const parent=ops.get(refs[0].operationId);
      ensure((!plan.sourceId||plan.sourceId===parent.id)&&parent.artifact?.path===refs[0].path&&
        parent.artifact.sha256===refs[0].sha256,historyError);
      if(plan.referenceChain){
        ensure(plan.referenceChoice==='current'&&plan.referenceChain.anchor===parent.id,historyError);
        links.push([chain.length,plan.referenceChain.proof]);
      }
      id=parent.id;
      continue;
    }
    const selection=request.binding.context?.kind==='file'?request.binding.context.file:null;
    ensure(!plan.sourceId,historyError);
    if(!refs.every(f=>f.attachment||f.referenceId||f.slot||
      selection?.path===f.path&&selection.sha256===f.sha256&&!selection.invalid&&!selection.imageOperationId)){
      ensure(!audit.remounted,historyError);
      return;
    }
    // .108 can stage the original upload anew. Its direct input is now an
    // attachment, but its saved selection still depends on the prior chain.
    if(plan.referenceChain)verifySelection(plan,follow(ops,slot,turn,plan.referenceChain.anchor,audit));
    for(const [start,proof] of links)ensure(proof===hash(chain.slice(start)),historyError);
    const origins=refs.map(f=>{
      if(!f.attachment)return f;
      const {path,version,...file}=f;
      return {...file,sourceRequestId:f.sourceRequestId??row.requestId};
    });
    const roles=sourceRoles(plan.text,origins.length,plan.roles);
    for(const [i,role] of roles.entries())if(role==='参考图'&&plan.report?.roles?.[i])
      roles[i]=roleOf(plan.report.roles[i]);
    if(roles.length===1&&roles[0]==='参考图'&&plan.route?.imageMode==='reference')roles[0]='角色外观';
    return {origins,roles,proof:hash(chain),anchor};
  }
}

function verifySelection(slot,value){
  ensure(value&&value.proof===slot.referenceChain.proof,historyError);
  if(slot.needsReferenceChoice&&!slot.refs.length)return;
  if(slot.referenceChoice==='current'){
    ensure(slot.refs.length===1&&slot.refs[0].operationId===value.anchor,historyError);
    return;
  }
  const expected=slot.referenceChoices?.find(c=>c.id===slot.referenceChoice);
  ensure(expected?.indices?.length===slot.refs.length&&expected.indices.every((n,i)=>{
    const f=value.origins[n],r=slot.refs[i];
    return f&&f.sha256===r.sha256&&(f.attachment?f.id===r.id&&f.sourceRequestId===r.sourceRequestId:f.path===r.path);
  }),historyError);
}

export function verifyContinuity(ops,projects,slot){
  if(!slot.referenceChain)return;
  verifySelection(slot,trace(ops,projects,slot,slot.referenceChain.anchor));
}

export function verifyCardDirectory(ops,projects,slot){
  if(!requiresRemountProof(slot.directoryProof,directoryProof(slot.workspace)))return;
  // Only a proved continuity card or an already completed source can
  // survive a changed device. Unrelated drafts and lookups stay strict.
  const row=ops.get(slot.operationId);
  if(slot.referenceChain&&row.status!=='completed')return verifyContinuity(ops,projects,slot);
  ensure(row.status==='completed',directoryError);
  ensure(trace(ops,projects,slot,row.id)?.remounted,historyError);
}

export function chooseReference(slot,id){
  const choice=slot.referenceChoices?.find(item=>item.id===id);
  ensure(choice,'image_plan_changed');
  slot.refs=structuredClone(choice.refs);
  slot.roles=[...choice.roles];
  slot.referenceChoice=id;
  delete slot.needsReferenceChoice;
  delete slot.methodChoice;
  slot.history=[];
  slot.method='auto';
  ensure(!missingSocialSlot(slot.text,slot.refs.length),'edit_reference_required');
}

// A choice is only a local proposal. No original preview or old action
// description is sent while preparing it. The card displays the exact bound
// inputs; changing the choice clears all grants via evaluateDraft.
export function proposeContinuity(ops,projects,slot,turn,input){
  const intent=pictureIntent(slot.text,input),t=plain(slot.text).replace(rejectPose,'');
  if(!turn.sessionId||!ordinaryImageTurn(turn)||slot.refs.length!==1||!slot.refs[0].operationId||intent==='new'){
    ensure(!missingSocialSlot(slot.text,slot.refs.length),'edit_reference_required');
    return;
  }
  const anchor=slot.refs[0].operationId;
  const changing=intent==='pose'||intent==='original'||original.test(t);
  if(excludedSocialSource(t))throw Error('image_authorization_required');
  const explicit=current.test(t)&&!original.test(t);
  const value=trace(ops,projects,slot,anchor);
  if(!value){
    ensure(!missingSocialSlot(slot.text,slot.refs.length),'edit_reference_required');
    return;
  }
  const {origins,roles,proof}=value;
  const choices=[{id:'current',name:'当前成图',refs:slot.refs,roles:[changing?'角色外观':'修改目标']}];
  const all=origins.map((_,i)=>i);
  const option=(id,name,indices)=>({id,name,indices,refs:indices.map(i=>origins[i]),roles:indices.map(i=>roles[i])});
  const name=origins.length>1?'原始参考图组':roles[0]==='角色外观'||intent==='pose'?'原始角色图':'原始参考图';
  choices.push(option('original',name,all));
  if(origins.length>1)for(const i of all)
    choices.push(option('original-'+(i+1),'原始图 '+(i+1)+' · '+roles[i], [i]));
  slot.referenceChain={anchor,proof};
  const {frame,quality}=ops.get(anchor).imagePlan;
  slot.previousFrame={frame,quality};
  slot.referenceChoices=choices;
  if(origins.length>1&&!explicit&&/(?:@?图[一二三四\d]|第[一二三四\d]张)/u.test(t)){
    ensure(!missingSocialSlot(slot.text,origins.length),'edit_reference_required');
    const {text,order}=socialMentions(slot.text,origins);
    slot.text=text;
    const exact=option('original','点名的原始参考图',order);
    // An explicitly ordered subset has its own numbering. Switching to
    // another set would silently change the referents of the user's words.
    slot.referenceChoices=[exact];
    if(intent==='pose')slot.poseChange=true;
    return chooseReference(slot,exact.id);
  }
  const characters=all.filter(i=>roles[i]==='角色外观');
  let selected='current';
  if(intent==='pose')slot.poseChange=true;
  if(!explicit&&changing){
    if(origins.length===1&&['修改目标','参考图'].includes(roles[0]))choices[1].roles[0]='角色外观';
    selected=origins.length===1?(choices[1].roles[0]==='角色外观'?'original':undefined):
      characters.length===1?'original-'+(characters[0]+1):undefined;
  }
  if(!explicit&&(intent==='unclear'||changing&&/(?:其中一|某一|任一|其中的一个)/u.test(t)))selected=undefined;
  if(selected)return chooseReference(slot,selected);
  slot.needsReferenceChoice=true;
  slot.refs=[];
  slot.method='auto';
  slot.roles=[];
}

export function updateRoles(slot,roles){
  ensure(slot.refs.length&&validImageRoles(roles,slot.refs.length),'image_action_invalid');
  slot.roles=[...roles];
}
