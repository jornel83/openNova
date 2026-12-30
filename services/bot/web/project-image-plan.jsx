import React,{useEffect,useRef,useState} from 'react';
import {api} from './workbench-data.mjs';
import {errorText,imageReferenceNotice} from './api.mjs';
import {downloadBytes,imageDownload} from './project-image-download.mjs';
import {imageModelName} from '../images/static-image-spec.mjs';
import {socialSizes} from '../images/social-image-spec.mjs';
import {h3Quality} from '../images/h3-native.mjs';
import {imageReferenceRoles,validImageRoles} from '../projects/social-image-policy.mjs';
import {ImageReview,ImageRoute,ReviewPermission} from './image-review.jsx';

const methods={auto:'智能判断',reference:'参考创作',edit:'原图修改',redraw:'按描述重绘',create:'文字生成'};
const pixels=size=>size?.replace('x',' × ');
function sizeLabel(size){
  const frame=Object.keys(socialSizes).find(key=>socialSizes[key].some(pair=>pair.join('x')===size));
  return [frame,h3Quality(size),pixels(size)].filter(Boolean).join(' · ');
}

function SourceImages({Reference,projectId,refs,redraw,roles,onRole,locked}){
  if(!refs.length)return null;
  return <div className="wb-image-refs">
    {refs.map((file,index)=><figure key={JSON.stringify([file.id,file.path,file.sha256,index])}>
      <Reference projectId={projectId} file={file}/>
      <figcaption>
        {roles?<label>图 {index+1} 用途
          <select aria-label={'图 '+(index+1)+' 用途'} disabled={locked} value={roles[index]}
            onChange={e=>onRole(roles.map((role,i)=>i===index?e.target.value:role))}>
            {imageReferenceRoles.map(role=><option key={role} value={role}>{role}</option>)}
          </select>
        </label>:<>图 {index+1} · {redraw?'角色参考':file.role||'参考图'}<br/></>}
        {file.name}
        {file.width&&file.height&&<div>{file.width} × {file.height} px</div>}
      </figcaption>
    </figure>)}
  </div>;
}

function ConfirmGeneration({plan,check,setCheck,retry,locked,run}){
  const redraw=plan.method==='redraw';
  const usesImages=!redraw&&!!plan.refs?.length;
  return <>
    {redraw?<div>仅将核对后的提示词发给图片模型，原图不参与生成。生成可能产生费用。</div>:
      <div>确认后将需求{usesImages?'和以上图片的压缩预览':''}发给{plan.analysisModel||'当前分析模型'}规划，可能使用云端服务。随后生成图片，可能产生费用。</div>}
    <ReviewPermission checked={check} onChange={setCheck} disabled={locked} model={plan.analysisModel} refs={usesImages}/>
    <div className="wb-image-buttons">
      <button type="button" className="wb-btn-primary" disabled={locked}
        onClick={()=>run('confirm',{allowReview:check})}>{redraw?'确认按描述生成':retry?'重新分析并生成':'确认分析并生成'}</button>
    </div>
  </>;
}

// Only the host can bind a saved source to a plan or offer a native size.
// A changed control removes the old approval buttons until a new version arrives.
function EditablePlan({plan,locked,run,canDiscard,Reference,projectId,referenceNotice,children}){
  const {method,text='',size='',sizes=[],editSizes,redrawSizes,referenceSizes,autoSizes,refs=[]}=plan;
  const [changes,change]=useState({});
  const [editing,setEditing]=useState(false);
  const [discard,setDiscard]=useState(false);
  const chosen=changes.method??method;
  const direct=plan.provider==='spark'&&!!referenceSizes?.length;
  const modes={auto:direct?autoSizes:[],edit:editSizes,reference:direct?referenceSizes:[],redraw:redrawSizes,create:sizes};
  const allowed=modes[chosen];
  const options=chosen===method?sizes.filter(item=>!allowed||allowed.includes(item)):allowed??[];
  const selected=changes.size??size;
  const updated=changes.text??text;
  const {referenceChoice,referenceChoices=[]}=plan;
  const needsSource=plan.needsReferenceChoice||!!referenceChoices.length&&!referenceChoices.some(option=>option.id===referenceChoice);
  const choosing=method==='choose'&&!needsSource;
  const roles=validImageRoles(plan.roles,refs.length)?changes.roles??plan.roles:null;
  const rolesChanged=roles?.some((role,i)=>role!==plan.roles[i]);
  const changed=chosen!==method||selected!==size||updated!==text||rolesChanged;
  const redraw=method==='redraw';
  const ready=!!plan.modelRevision&&['spark','ark'].includes(plan.provider)&&!!size&&options.includes(size)&&
    (method==='create'?!refs.length:(redraw||method==='edit'||direct&&['auto','reference'].includes(method))&&!!refs.length);
  const canDescribe=redraw&&plan.draft&&!plan.description&&ready;
  const canConfirm=!plan.draft&&ready&&(!redraw||!!plan.description?.trim()&&plan.prompts?.length===1&&!!plan.prompts[0]?.trim());
  const settings={
    ...(chosen!==method&&{method:chosen}),
    ...(selected!==size&&{size:selected}),
    ...(updated!==text&&{text:updated}),
    ...(rolesChanged&&{roles}),
  };
  return <>
    {!choosing&&!!referenceChoices.length&&<label className="wb-image-source">本轮用图
      <select aria-label="本轮用图" value={needsSource?'':referenceChoice} disabled={locked||changed||discard}
        onChange={e=>run('configure',{referenceChoice:e.target.value})}>
        {needsSource&&<option disabled value="">请选择本轮用图</option>}
        {referenceChoices.map(option=><option key={option.id} value={option.id}>{option.name}</option>)}
      </select>
      <span>{changed?'请先更新方案或取消修改，再切换图片。':'切换后请重新核对图片和用途，确认前不会生成。'}</span>
    </label>}
    {choosing?<div className="wb-image-choices" role="group" aria-label="选择要继续的图片任务">
      <strong>要继续哪一项？</strong>
      {plan.choices?.map((choice,i)=><button className="wb-btn-secondary" type="button" key={choice.operationId}
        disabled={locked} onClick={()=>run('choose',{sourceId:choice.operationId})}>
        {i+1}. {choice.text} {choice.size&&' · '+sizeLabel(choice.size)}
      </button>)}
    </div>:needsSource?null:<>
      <SourceImages {...{Reference,projectId,refs,redraw,roles,locked}} onRole={roles=>change({...changes,roles})}/>
      {plan.sameImage&&<div>这次上传与原图内容相同，已保留原来的创作要求。</div>}
      {plan.poseChange&&<div>根据本轮要求重新设计身体姿势和动作。角色外观参考只用于保留形象，不沿用旧姿势。</div>}
      <div className="wb-image-settings">
        {!!refs.length&&<label>生成方式
          <select aria-label="生成方式" disabled={locked} value={chosen} onChange={e=>{
            const method=e.target.value;
            change({...changes,method});
          }}>
            {['auto','edit','reference','redraw'].filter(value=>direct||value===method||value==='edit'||value==='redraw')
              .map(value=><option key={value} value={value} disabled={!modes[value]?.length}>{methods[value]}</option>)}
          </select>
        </label>}
        <label>原生画幅
          <select aria-label="原生画幅" disabled={locked||!options.length}
            value={options.includes(selected)?selected:''} onChange={e=>change({...changes,size:e.target.value})}>
            {!options.includes(selected)&&<option disabled value="">{options.length?'请选择尺寸':'暂无可用尺寸'}</option>}
            {options.map(item=><option key={item} value={item}>{sizeLabel(item)}</option>)}
          </select>
        </label>
      </div>
      {(chosen==='auto'||chosen==='reference')&&<div className="wb-image-warning">
        {chosen==='auto'&&'视觉模型将判断是修改原图还是参考创作。'}
        参考创作会重新构图，透明区域按白底处理，角色细节可能变化。
      </div>}
      {editing&&<label className="wb-image-requirements">完整创作要求
        <textarea value={updated} rows="3" disabled={locked} maxLength={4000}
          onChange={e=>change({...changes,text:e.target.value})}/>
      </label>}
      {changed?<div className="wb-image-buttons">
        <button type="button" className="wb-btn-primary" disabled={locked||!updated.trim()||!!options.length&&!options.includes(selected)}
          onClick={()=>run('configure',settings)}>更新方案</button>
        <button type="button" className="wb-btn-secondary" disabled={locked} onClick={()=>{change({});setEditing(false);}}>取消修改</button>
        <span>更新后需重新确认，本次不会生成图片。</span>
      </div>:<>
        {redraw&&<div className="wb-image-warning">
          根据角色描述重新构图，人物细节可能不同，无法保证透明背景。原图不会发给生成模型。
        </div>}
        {method==='edit'&&!!refs.length&&<div>原图修改仅等比缩放，保持原图比例。{direct&&'透明区域按白底处理。'}</div>}
        {!referenceNotice&&!!refs.length&&editSizes?.length===0&&!direct&&<div>当前无法直接修改原图。可在项目对话中上传其他图片。</div>}
        {redraw&&plan.description&&<div className="wb-image-description">
          <strong>角色描述</strong><p>{plan.description}</p>
          {!!plan.prompts?.length&&<><strong>生成提示词</strong>{plan.prompts.map((p,i)=><p key={i}>{p}</p>)}</>}
        </div>}
        {canDescribe&&!editing&&!discard&&<>
          <div>仅将创作要求和原图的压缩预览发给{plan.analysisModel||'当前分析模型'}提取角色描述，可能使用云端服务并产生费用。核对后再确认生成。</div>
          <div className="wb-image-buttons">
            <button type="button" className="wb-btn-primary" disabled={locked}
              onClick={()=>run('describe',{modelRevision:plan.modelRevision,allowVision:true})}>授权看图并提取描述</button>
          </div>
        </>}
        {canConfirm&&!editing&&!discard&&children}
      </>}
    </>}
    <div className="wb-image-buttons wb-image-draft-tools">
      {!choosing&&!needsSource&&!changed&&<button type="button" className="wb-btn-secondary" disabled={locked}
        onClick={()=>setEditing(!editing)}>{editing?'收起编辑':'修改需求'}</button>}
      {!choosing&&!needsSource&&!changed&&<button type="button" className="wb-btn-secondary" disabled={locked}
        onClick={()=>run('configure')}>重新检查</button>}
      {discard?<><span>撤销后保留原图和历史记录。</span>
        <button type="button" className="wb-btn-secondary" disabled={!canDiscard} onClick={()=>setDiscard(false)}>保留草稿</button>
        <button type="button" className="wb-btn-secondary" disabled={!canDiscard} onClick={()=>run('discard')}>确认撤销</button>
      </>:<button type="button" className="wb-btn-secondary" disabled={!canDiscard} onClick={()=>setDiscard(true)}>撤销草稿</button>}
    </div>
  </>;
}

function ImageDownload({transfer}){
  const {done,total,speed,retry}=transfer;
  const percent=total?Math.floor(100*done/total)+'%':'';
  const bytes=done===null?'':downloadBytes(done)+(total?' / '+downloadBytes(total):'');
  return <div className="wb-image-download">
    <strong role="status">{['生成已完成',retry].filter(Boolean).join(' · ')}</strong>
    {total&&<progress aria-label="图片下载进度" value={done} max={total}/>}
    <span>{[percent,bytes,speed!==null&&downloadBytes(speed)+'/s'].filter(Boolean).join(' · ')}</span>
  </div>;
}

// Approval stays bound to the visible project, operation and draft revision.
// No automatic generation, project selection or chat replay occurs here.
export function ProjectImagePlan({record,Reference,projectId,drafts,disabled,onRefresh}){
  const {imagePlan:plan,id:operationId,visualReview,status}=record;
  const {provider,refs=[],frame,size,modelRevision,planRevision,method}=plan;
  const retry=status==='failed'&&plan.canRetry===true;
  const download=imageDownload(record);
  const referenceNotice=imageReferenceNotice(record);
  const recover=plan.canRecover===true&&['pending','interrupted','unknown'].includes(status)&&
    (!plan.download||download?.state==='manual');
  const reviewRefs=!!refs.length&&method!=='redraw';
  const sourceName=plan.referenceChoices?.find(item=>item.id===plan.referenceChoice)?.name;
  const open=!recover&&(status==='awaiting_confirmation'||retry||status==='failed'&&plan.draft);
  const repair=status==='completed'&&plan.canRepair===true&&!plan.repairId;
  const key=JSON.stringify([projectId,'project-image-action',operationId,modelRevision,planRevision,
    recover?'recover':retry?'retry':open?'confirm':'repair',record.finishedAt]);
  const active=useRef(false),pending=useRef(null),local=useRef(null);
  const [entry,remember]=useState(()=>drafts?.get(key));
  const [check,setCheck]=useState(entry?.body?.allowReview??true);
  const [waiting,setWaiting]=useState(''),[error,setError]=useState('');
  const locked=disabled||!!waiting||entry?.accepted;
  const canDiscard=!locked||!disabled&&!entry?.accepted&&waiting==='describe';
  const unavailable=!modelRevision||!size||!['spark','ark'].includes(provider);
  useEffect(()=>{
    active.current=true;
    return ()=>{active.current=false;};
  },[]);
  async function run(action,options={}){
    const interrupt=action==='discard'&&canDiscard&&pending.current?.action==='describe';
    if(!active.current||!interrupt&&(locked||pending.current))return;
    const ticket={action};
    pending.current=ticket;
    setWaiting(action);
    setError('');
    const prior=drafts?.get(key)??local.current;
    let request;
    try{
      if(prior?.accepted){remember(prior);return;}
      if(prior?.pending&&!(action==='discard'&&prior.body?.action==='describe'))throw Error('image_plan_changed');
      const {state}=await api.call('projects',{});
      if(!active.current||pending.current!==ticket)return;
      if(state?.focus!=='work'||state.projectId!==projectId||!Number.isSafeInteger(state.revision))
        throw Error('project_state_changed');
      const generation=action==='confirm'||action==='repair';
      const args={action,operationId,
        ...planRevision&&action!=='recover'&&action!=='repair'&&{planRevision},
        ...generation&&{modelRevision,allowGeneration:true,allowVision:action==='repair'||method!=='redraw'&&!!refs.length},
        ...options};
      // An explicit retry after a lost response may only reuse an action
      // ID for the very same payload. Returning to the project may change
      // the workbench revision, but never the draft or consent.
      const signature=JSON.stringify(args);
      const actionId=prior?.signature===signature?prior.body.actionId:crypto.randomUUID();
      const body={...args,actionId,expectedProject:{focus:'work',projectId,revision:state.revision}};
      request={body,signature,pending:true};
      local.current=request;
      drafts?.set(key,request);
      const result=await api.call('project-image-action',body);
      if(!result?.ok||!result.operationId||action!=='repair'&&result.operationId!==operationId)
        throw Error('image_action_invalid');
      // A settled download gets a new finishedAt. Lock the old receipt until
      // that refresh, including a remount into the related tasks pane.
      if(action==='recover'&&!download){
        drafts?.delete(key);
        local.current=null;
      }else{
        request.accepted=true;
        if(active.current&&pending.current===ticket)remember(request);
      }
    }catch(cause){
      if(active.current&&pending.current===ticket)setError(errorText(cause));
    }finally{
      if(request)request.pending=false;
      if(pending.current===ticket)pending.current=null;
      if(active.current&&!pending.current){
        setWaiting('');
        onRefresh?.();
      }
    }
  }
  const approval=<ConfirmGeneration {...{plan,check,setCheck,retry,run}} locked={locked||unavailable}/>;
  return <div className="wb-image-plan">
    {method==='choose'||plan.needsReferenceChoice?null:unavailable||recover||download?<strong>{imageModelName(provider)}</strong>:
      <ImageRoute provider={provider} refs={method!=='redraw'&&!!refs.length}/>}
    {!plan.needsReferenceChoice&&<div>{[methods[method],frame,plan.quality,pixels(size),plan.sourceId&&'基于上版修改',
      !open&&sourceName].filter(Boolean).join(' · ')}</div>}
    {!referenceNotice&&plan.reason&&(method!=='redraw'||open||plan.revoked)&&<div>{plan.reason}</div>}
    {download&&<ImageDownload transfer={download}/>}
    {recover&&<div className="wb-image-buttons">
      <button type="button" className="wb-btn-secondary" disabled={locked} onClick={()=>run('recover')}>仅取回原结果</button>
      <span>沿用原任务编号，不会重新生成。{plan.allowReview===true&&(!reviewRefs||plan.allowVision===true)?
        '原审阅授权仍有效时，将把成图'+(reviewRefs?'和引用图':'')+'的压缩预览发给'+
          (plan.analysisModel||'当前分析模型')+'审阅，可能使用云端服务。授权失效时请人工核对。':
        '原授权未覆盖本次审阅，取回后请人工核对。'}</span>
    </div>}
    {open&&<>
      {plan.text&&<strong>{plan.text}</strong>}
      {planRevision?<EditablePlan {...{plan,locked,run,canDiscard,Reference,projectId,referenceNotice}}>{approval}</EditablePlan>:
        !plan.needsReferenceChoice&&<>
          <SourceImages {...{Reference,projectId,refs}} redraw={method==='redraw'}/>
          {plan.sameImage&&<div>这次上传与原图内容相同，已保留原来的创作要求。</div>}
          {!plan.draft&&method!=='redraw'&&method!=='choose'&&approval}
        </>}
    </>}
    {status==='completed'&&!!refs.length&&validImageRoles(plan.roles,refs.length)&&<details>
      <summary>查看本轮用图与用途</summary>
      {refs.map((file,i)=><div key={i}>图 {i+1} · {plan.roles[i]} · {file.name}</div>)}
    </details>}
    {!!plan.prompts?.length&&!(open&&planRevision&&method==='redraw')&&<details><summary>查看图片提示词</summary>
      {plan.prompts.map((prompt,i)=><p key={i}>{prompt}</p>)}</details>}
    <ImageReview review={visualReview} provider={provider} model={plan.analysisModel} allowReview={plan.allowReview}
      disabled={locked||unavailable} onRepair={repair?value=>run('repair',{allowReview:value}):null}/>
    {plan.repairId&&<span>已提交修改，原图保留。</span>}
    {waiting&&<span role="status">{waiting==='describe'?'正在提取角色描述…':'正在核对项目和任务…'}</span>}
    {entry?.accepted&&<span role="status">操作已提交，等待项目更新。</span>}
    {error&&<div className="wb-error" role="alert">{error}</div>}
  </div>;
}
