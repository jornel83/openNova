import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {Icon} from './icons.jsx';
import {imageAnalysisNote,insertImageMention,invalidDraft,lookKeys,looks,lookTitles,maxPrompt,maxRefs,promptHint,ratioLabel,
  creationPrompt,referenceLabels,referenceNote,referencePrompt,suggestedPrompt,
  moveReference,removeReference,scenes,selectedLooks,referenceOrder} from './social-image-draft.mjs';
import {Photo} from './social-image-results.jsx';
import {imageModelName} from '../images/static-image-spec.mjs';
import {sparkErrors} from '../spark-messages.mjs';

export function Inspiration({draft,samples,choose,history,count,busy,onBack}){
  const [page,setPage]=useState(draft.scene>2?1:0);
  const cards=useRef(null);
  return <div className="si-intro si-wrap">
    <h1>你好，想创作什么？</h1>
    <div className="si-cards" ref={cards}>
      {[0,1,2].map(pos=>{
        const index=page*3+pos,scene=scenes[index],chosen=draft.scene===index;
        return <button key={index} className="si-example" aria-pressed={chosen} aria-label={'试一试'+scene.title}
          disabled={busy} onClick={()=>choose(index)}>
          <span className="si-hero" style={{'--wash':scene.color}}>
            {samples&&<img src={samples.scenes[index]} alt=""/>}
            <span className="si-caption"><strong>{scene.title}</strong>
              <span>{chosen?<><Icon name="check" width="13"/>已选</>:'试一试'}</span>
            </span>
          </span>
          <span className="si-desc">{scene.caption}</span>
        </button>;
      })}
    </div>
    <div className="si-switches">
      <button className="si-small" onClick={()=>{setPage(1-page);cards.current.scrollLeft=0;}}><Icon name="refresh"/>换一组</button>
      {onBack&&<button className="si-small" onClick={onBack}>项目对话</button>}
      {count>0&&<button className="si-small" onClick={history}><Icon name="history"/>本次创作 · {count}</button>}
    </div>
  </div>;
}

function LookPicker({draft,tab,setTab,setLook,samples,close}){
  return <div className="si-menu si-looks">
    <div className="si-look-tabs" role="group" aria-label="画面风格分类">
      {lookKeys.map(key=><button key={key} aria-pressed={key===tab} onClick={()=>setTab(key)}>
        {lookTitles[key]}{draft[key]!==0&&tab!==key&&<i/>}
      </button>)}
      <button aria-label="关闭画面风格" onClick={close}><Icon name="close" width="20" height="20"/></button>
    </div>
    <div className="si-look-grid" key={tab}>
      {looks[tab].map((name,i)=><button key={i} aria-pressed={draft[tab]===i} aria-label={name}
        onClick={()=>setLook(tab,i)}>
        <span>{i===0?<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6">
          <circle cx="12" cy="12" r="9"/><path d="m5 5 14 14"/>
        </svg>:samples&&<img src={samples[tab][i]} alt=""/>}</span>{name}
      </button>)}
    </div>
  </div>;
}

const pixels=option=>option.width+' × '+option.height;
function RatioMenu({draft,change,canvas:{options,size,preferred,available,ratio:effectiveRatio}}){
  const frames=[...new Set(options.map(item=>item.frame))];
  const ratios=frames.length===1?frames:['auto',...frames];
  const frame=size?.frame||(frames.includes(draft.ratio)?draft.ratio:frames[0]);
  const same=options.filter(item=>item.frame===frame);
  const selected=frames.length===1?size?.frame:effectiveRatio??draft.ratio;
  const quality=size?.quality||preferred||draft.quality;
  return <>
    <h3>{draft.refs.length&&frames.length===1?'匹配原图比例':'画面比例'}</h3>
    {ratios.length>1||!size?<div className="si-options si-ratios">
      {ratios.map(ratio=>{
        const [x,y]=ratio.split(':').map(Number);
        // Only a click may switch tiers. The label and the click must use
        // the same eligible sizes, including for smart framing.
        const choices=options.filter(o=>(ratio==='auto'||o.frame===ratio)&&(!available||available.has(o.size)));
        const tier=choices.find(o=>o.quality===quality)?.quality||choices[0]?.quality;
        return <button key={ratio} aria-pressed={selected===ratio&&!!size&&tier===quality}
          disabled={!tier} title={!tier?'当前服务暂不支持此比例':undefined} onClick={()=>change({ratio,quality:tier})}>
          {ratio==='auto'?<Icon name="spark"/>:<i style={{width:Math.min(22,22*x/y),height:Math.min(22,22*y/x)}}/>}
          {ratioLabel(ratio)}{tier&&tier!==quality&&' · '+tier}
        </button>;
      })}
    </div>:<strong>{size.frame}</strong>}
    {same.length>1||!size&&same.length===1?<><h3>原生尺寸</h3>
      <div className="si-options si-sizes">
        {same.map(item=><button key={item.size} aria-pressed={size?.size===item.size&&(!available||available.has(item.size))} disabled={available&&!available.has(item.size)}
          title={available&&!available.has(item.size)?'当前服务暂不支持此尺寸':undefined}
          onClick={()=>change({ratio:item.frame,quality:item.quality})}>{item.quality} <span>{pixels(item)} px</span></button>)}
      </div></>:size&&<p>原生尺寸 {pixels(size)} px · {size.quality}</p>}
    {!available?<p>可先选好画幅，确认服务支持后再生成。</p>:
      available.size<options.length&&<p>灰色选项为当前服务暂不支持的规格。</p>}
  </>;
}

function connectionLabel({provider,caps,error,connection}){
  return connection==='loading'?'检查中':connection==='unknown'?'连接待确认':
    caps?(provider==='ark'?'已配置':'已连接'):error==='spark_api_disconnected'?'未连接':
    error==='spark_api_image_not_granted'?'未授权图片':
    error==='spark_image_capabilities_unavailable'?'连接待确认':
    error==='image_model_invalid'?'请检查模型设置':'暂不可用';
}

function ModelStatus({route,reload,refs,supported,models,defaultModel,choice,open,toggle,select}){
  const trigger=useRef(null),list=useRef(null);
  useLayoutEffect(()=>{
    if(open)list.current?.scrollIntoView?.({block:'nearest',inline:'nearest'});
  },[open]);
  const {provider,caps,error}=route;
  if(provider==='ambiguous')return <span role="alert">请只指定一个图片模型。</span>;
  const ark=provider==='ark';
  const conflict=error==='image_model_ambiguous';
  const selectable=choice||models.some(m=>m.provider!==provider&&m.configured);
  return <div className="si-provider">
    {selectable?<div className="si-picker"
      onBlur={e=>{if(open&&e.relatedTarget&&!e.currentTarget.contains(e.relatedTarget))toggle(false);}}
      onKeyDown={e=>{if(open&&e.key==='Escape'){e.stopPropagation();toggle(false);trigger.current.focus();}}}>
      <button type="button" className="si-current-model" ref={trigger} aria-expanded={open}
        aria-label={'切换图片模型，当前为'+imageModelName(provider)}
        title={choice?'仅本轮使用':route.explicit?'按描述指定':'跟随媒体生成默认模型'}
        onClick={()=>toggle(!open)}>
        <strong>{imageModelName(provider)}</strong><Icon name="caretDown" width="13"/>
      </button>
      {open&&<div ref={list} className="si-model-list" role="group" aria-label="本轮图片模型">
        <button type="button" aria-pressed={!choice} onClick={()=>{select(undefined);trigger.current.focus();}}>
          <span>跟随媒体生成默认</span><small>{defaultModel==='ark'?'方舟':defaultModel==='spark'?'Spark':'待确认'}</small>
        </button>
        {models.map(model=><button type="button" key={model.provider} aria-pressed={choice===model.provider}
          disabled={!model.configured} onClick={()=>{select(model.provider);trigger.current.focus();}}>
          <span>{imageModelName(model.provider)}</span>
          <small>{model.provider==='ark'&&'云端 2K · '}{model.configured?connectionLabel(model):'未配置'}</small>
        </button>)}
        <p>仅影响当前草稿，不更改全局设置。</p>
      </div>}
    </div>:<strong>{imageModelName(provider)}</strong>}
    {!choice&&route.explicit&&<span>按描述指定</span>}
    {conflict?<span role="alert">描述中的模型与选择不一致，请修改描述或切换模型。</span>:<>
    <span className="si-connection" data-ready={!!caps} aria-live="polite">
      {connectionLabel(route)}
      {reload&&!supported&&<button type="button" aria-label="刷新连接" title="刷新连接" onClick={reload}>
        <Icon name="refresh" width="14" height="14"/>
      </button>}
    </span>
    {!ark&&Object.hasOwn(sparkErrors,error)&&error!=='spark_image_capabilities_unavailable'
      ?<span role="status">{sparkErrors[error]}</span>:refs&&<span>提示词和引用图发往{ark?'火山方舟云端':' Spark'}</span>}
    </>}
  </div>;
}

function ReferenceModes({modes,value='auto',choose}){
  if(!modes)return null;
  return <div className="si-ref-modes" role="group" aria-label="图片用途">
    {Object.entries(referenceLabels).map(([key,label])=>
      <button key={key} type="button" aria-pressed={key===value} onClick={()=>choose(key)}
        title={key==='auto'?'由 AI 根据需求判断图片用途':key==='edit'?'匹配原图比例，保留原构图':'参考主体或风格，可以改变构图'}
        disabled={key==='auto'?!modes.auto:!modes[key].length}>{label}</button>)}
  </div>;
}

const origin=({group,index,uploaded})=>'第 '+group+' 组 · '+(uploaded?'上传图 ':'图 ')+index;
function HistoryLink({projectId,suggestion,pick,draft,rounds,reconnect,children}){
  if(suggestion?.targets?.length)return <div className="si-context" role="status">
    <strong>自动关联</strong><span>{suggestion.targets.map(origin).join('、')}</span>{children}
  </div>;
  if(suggestion&&!suggestion.target){
    const {choices}=suggestion;
    if(choices.length)return <div className="si-targets" role="group" aria-label="选择要修改的图片">
      <strong>要修改哪张图？</strong>
      <div className="si-choices">
        {choices.map(item=><button key={item.file.id} onClick={()=>pick(item)} aria-label={'修改'+origin(item)}>
          <Photo projectId={projectId} item={item.file} allowRetry={false} lazy/>{origin(item)}
        </button>)}
      </div>
    </div>;
    return <div className="si-targets" role="status">
      <span>{rounds.length?'请选择一张历史图片用作参考，或上传要修改的原图。':'请先上传要修改的原图。'}</span>
      {draft.detached&&!!rounds.length&&<button className="si-small" onClick={reconnect}>恢复自动关联</button>}
    </div>;
  }
  const {target}=suggestion||{};
  let ref=target;
  if(!target&&draft.refs.length===1&&draft.refs[0].id){
    for(const [n,round] of rounds.entries()){
      const item=round.candidates.find(c=>c.file?.id===draft.refs[0].id);
      if(item){ref={group:n+1,index:item.index+1};break;}
    }
  }
  if(!ref&&!draft.refs.length)return null;
  return <div className="si-context" role="status">
    <strong>本轮引用</strong>
    {ref&&<span>{target?'自动关联':'已关联'}{ref.uploaded?'上一版所用的上传图':origin(ref)}</span>}
    {target&&suggestion.choices.length>1&&suggestion.choices.map(item=>item.file.id!==ref.file.id&&
      <button key={item.file.id} onClick={()=>pick(item)}>换成图 {item.index}</button>)}
    {children}
  </div>;
}

export function Composer({projectId,draft,resolved,canvas,reload,suggestion,rounds,pick,reconnect,change,choose,addFiles,samples,idea,busy,submit,stop,stopLabel,blocked,route,models,defaultModel}){
  const [menu,setMenu]=useState(''),[tab,setTab]=useState('style'),[offset,setOffset]=useState(0);
  const [tip,setTip]=useState(null),keyboardTool=useRef(null);
  const wrap=useRef(null),files=useRef(null),at=useRef(0),addAt=useRef(null);
  const dragging=useRef(null);
  const selected=selectedLooks(draft),issue=invalidDraft(resolved,rounds);
  const {size,options}=canvas;
  const ratioText=size?(canvas.ratio==='auto'&&(!resolved.refs.length||canvas.modes&&resolved.referenceMode!=='edit')&&options.length>1?'智能 · '+size.frame:size.frame):
    options.length?'选择画幅':'画幅不可用';
  const close=()=>{
    if(keyboardTool.current&&wrap.current?.querySelector('.si-menu')?.contains(document.activeElement))
      keyboardTool.current.focus();
    keyboardTool.current=null;
    setTip(null);
    setMenu('');
  };
  const finish=patch=>{change({...draft,...patch});close();};
  function chooseModel(modelChoice){
    const chosen={...draft.chosen};
    // Both choosing Ark and deliberately returning to an Ark default
    // accept its native canvas. A settings refresh never enters this path.
    const provider=modelChoice??route.explicit??defaultModel;
    if(provider==='ark'&&chosen.quality){
      chosen.sparkQuality=chosen.quality;
      delete chosen.quality;
    }else if(provider==='spark'){
      if(chosen.sparkQuality)chosen.quality=chosen.sparkQuality;
      delete chosen.sparkQuality;
      delete chosen.arkQuality;
    }
    finish({modelChoice,chosen});
  }
  const setting=patch=>{
    // Seedream only offers 2K. Selecting a shape there must not upgrade
    // this draft's Spark tier when the user returns to it.
    if(route.provider==='ark'&&patch.quality)patch={ratio:patch.ratio,arkQuality:patch.quality};
    const chosen={...draft.chosen,...patch};
    if(patch.quality){
      delete chosen.sparkQuality;
      delete chosen.arkQuality;
    }
    const autoPrompt=canvas.modes&&[creationPrompt,referencePrompt].includes(resolved.prompt);
    const prompt=autoPrompt?suggestedPrompt({...resolved,...patch,chosen},route.caps,rounds):draft.prompt;
    finish({...patch,prompt,chosen});
  };
  const setLook=(key,value)=>change({...draft,[key]:value});
  const showLooks=key=>{setTab(key);setMenu('style');};
  const mention=position=>{at.current=position;setMenu('mention');setOffset(12);};
  useLayoutEffect(()=>{
    if(!menu||menu==='mention'||menu==='model')return;
    const panel=wrap.current?.querySelector('.si-menu');
    panel?.scrollIntoView?.({block:'nearest',inline:'nearest'});
    if(keyboardTool.current)
      (panel?.querySelector('button[aria-pressed=true]:enabled')||panel?.querySelector('button:enabled'))?.focus();
  },[menu]);
  useEffect(()=>{
    if(!menu)return;
    const outside=e=>{if(!wrap.current?.contains(e.target))close();};
    const escape=e=>{
      if(e.key!=='Escape')return;
      const trigger=wrap.current?.querySelector('.si-tool[aria-expanded=true]');
      (trigger||idea.current)?.focus();
      close();
    };
    document.addEventListener('pointerdown',outside);
    document.addEventListener('keydown',escape);
    return ()=>{
      document.removeEventListener('pointerdown',outside);
      document.removeEventListener('keydown',escape);
    };
  },[menu,idea]);
  useEffect(()=>{if(busy)close();},[busy]);
  function attach(mentionAt=null){
    addAt.current=mentionAt;
    files.current.value='';
    files.current.click();
  }
  function insert(number){
    const {prompt,caret}=insertImageMention(resolved,at.current,number);
    finish({...resolved,prompt});
    idea.current.focus();
    requestAnimationFrame(()=>idea.current?.setSelectionRange(caret,caret));
  }
  function typed(e){
    const prompt=e.target.value,pos=e.target.selectionStart;
    change({...draft,prompt,scene:prompt?draft.scene:-1});
    if(!e.nativeEvent.isComposing&&prompt[pos-1]==='@'&&draft.prompt!==prompt)mention(pos-1);
    else close();
  }
  function tool(key,title,icon,value,unavailable=false){
    const open=menu===key&&!unavailable;
    const show=e=>setTip({key,left:e.currentTarget.offsetLeft});
    const hide=()=>setTip(current=>current?.key===key?null:current);
    return <>
      <button type="button" className={'si-tool si-'+key+'-tool'} aria-label={title} aria-description={value}
        aria-expanded={open} aria-disabled={unavailable||undefined}
        onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}
        onKeyDown={e=>{if(e.key==='Escape')hide();}}
        onClick={e=>{
          if(unavailable)return;
          if(open)return close();
          setTip(null);
          keyboardTool.current=e.detail===0?e.currentTarget:null;
          setOffset(e.currentTarget.offsetLeft+e.currentTarget.parentElement.offsetLeft);
          if(key==='style')showLooks('style');else setMenu(key);
        }}>
        <Icon name={icon} width="18" height="18"/>
      </button>
      {!menu&&!busy&&tip?.key===key&&<span role="tooltip" className="si-tool-tip" style={{'--tip-left':tip.left+'px'}}>
        {title} · {value}
      </span>}
    </>;
  }
  return <div className="si-base si-wrap">
    <input type="file" ref={files} accept="image/jpeg,image/png,image/webp" multiple hidden
      onChange={e=>{void addFiles([...e.target.files],addAt.current);addAt.current=null;}}/>
    <fieldset className="si-composer" ref={wrap} disabled={busy}>
      <HistoryLink {...{projectId,suggestion,pick,draft,rounds,reconnect}}>
        <ReferenceModes modes={canvas.modes} value={resolved.referenceMode} choose={referenceMode=>setting({referenceMode})}/>
      </HistoryLink>
      <div className="si-draft">
        <div className="si-refs">
          {resolved.refs.map((ref,i)=><span className="si-ref" key={ref.id||i}
            title={'图'+(i+1)+' · '+ref.name+(draft.refs.length>1?' · 拖动或按左右键调序':'')}
            tabIndex={draft.refs.length>1&&!busy?0:-1} draggable={draft.refs.length>1&&!busy}
            onDragStart={e=>{
              if(busy||draft.refs.length<2){e.preventDefault();return;}
              dragging.current=i;
              e.dataTransfer.effectAllowed='move';
              e.dataTransfer.setData('application/x-opennova-image-index',String(i));
            }}
            onDragEnd={()=>{dragging.current=null;}}
            onDragOver={e=>{if(dragging.current!==null)e.preventDefault();}}
            onDrop={e=>{
              if(dragging.current===null||busy)return;
              e.stopPropagation();e.preventDefault();
              change(moveReference(draft,dragging.current,i));
              dragging.current=null;
            }}
            onKeyDown={e=>{
              if(busy||e.target!==e.currentTarget||!['ArrowLeft','ArrowRight'].includes(e.key))return;
              const to=i+(e.key==='ArrowLeft'?-1:1);
              if(!draft.refs[to])return;
              e.preventDefault();
              change(moveReference(draft,i,to));
              requestAnimationFrame(()=>wrap.current?.querySelectorAll('.si-ref')[to]?.focus());
            }}>
            <span className="si-index">图{i+1}</span>
            <Photo projectId={projectId} item={ref} alt={ref.name}/>
            <button className="si-drop" aria-label={'移除参考图 '+(i+1)} onClick={()=>{
              close();change(removeReference(suggestion?.target||suggestion?.targets?.length?{...draft,refs:resolved.refs}:draft,i));
            }}>
              <Icon name="close" width="13"/>
            </button>
          </span>)}
          {resolved.refs.length<maxRefs&&<button className="si-add" title="上传参考图 · 单张上限 8 MiB" aria-label="上传参考图"
            onClick={()=>attach()}><Icon name="plus" width="22" height="22"/></button>}
        </div>
        <div className="si-prompt-line">
          {selected.length>0&&<div className="si-chips">
            {selected.map(key=>{
              const name=looks[key][draft[key]];
              return <span key={key}>
                <button aria-label={'切换'+lookTitles[key]+'，当前为'+name} onClick={()=>showLooks(key)}>
                  {samples&&<img src={samples[key][draft[key]]} alt=""/>}{name}<Icon name="caretDown" width="12"/>
                </button>
                <button aria-label={'清除'+name} onClick={()=>setLook(key,0)}><Icon name="close" width="13"/></button>
              </span>;
            })}
          </div>}
          <div className="si-entry">
            <textarea ref={idea} aria-label="图片描述" rows="2" placeholder={promptHint} maxLength={maxPrompt}
              value={draft.prompt} onChange={typed} onClick={close}
              onKeyDown={e=>{
                if(!e.nativeEvent.isComposing&&e.key==='Enter'&&(e.metaKey||e.ctrlKey)){
                  e.preventDefault();
                  if(!busy&&!issue&&!stop&&!blocked&&size)submit();
                }
              }}/>
            {!draft.prompt&&<div className="si-hint">
              上传参考图、输入文字或 <button aria-label="引用参考图主体" onClick={()=>mention(0)}>@</button> 主体，描述你想生成的图片。
            </div>}
          </div>
        </div>
      </div>
      {!!resolved.refs.length&&!issue&&<div className="si-analysis-note">
        {resolved.refs.length>1&&'本轮按顺序引用'+referenceOrder(resolved)+'。'}{imageAnalysisNote}
        {canvas.modes?.auto&&resolved.referenceMode==='edit'&&'修改时按原图比例生成，透明区域按白底处理。'}
        {canvas.modes?.auto&&resolved.referenceMode!=='edit'&&<>
          {size&&canvas.modes.reference.some(item=>item.size===size.size)&&!canvas.modes.edit.some(item=>item.size===size.size)&&'此画幅仅支持参考创作。'}
          {referenceNote}
        </>}
      </div>}
      <div className="si-model si-model-bar">
        <ModelStatus {...{route,models,defaultModel,reload}} refs={!!resolved.refs.length} supported={canvas.supported}
          choice={draft.modelChoice} open={menu==='model'} toggle={show=>setMenu(show?'model':'')}
          select={chooseModel}/>
      </div>
      <div className="si-controls">
        {tool('scene','创作场景','image',scenes[draft.scene]?.title||'图片生成')}
        {tool('ratio','比例与清晰度','layout',size?ratioText+' · '+size.quality+' · '+size.size.replace('x','×'):ratioText,!options.length)}
        {tool('count','生成张数','files',resolved.count+' 张')}
        {tool('style','画面风格','tune',selected.map(key=>looks[key][draft[key]]).join('、')||'未选择')}
        <button className="si-go" type="button" disabled={!stop&&(!!issue||blocked||!size)} title={stop?stopLabel:'生成图片'}
          aria-label={stop?stopLabel:'生成图片'} onClick={stop||submit}><Icon name={stop?'stop':'send'} width="20" height="20"/></button>
      </div>
      {canvas.issue&&(!issue||!resolved.prompt.trim())&&<div className="si-canvas-status" role="alert">{canvas.issue}</div>}
      {menu==='style'?<LookPicker {...{draft,tab,setTab,setLook,samples,close}}/>:menu&&menu!=='model'&&(menu!=='ratio'||!!options.length)&&
        <div className={'si-menu si-menu-'+menu} style={{'--offset':offset+'px'}}>
          {menu==='scene'&&<>
            <h3>创作场景</h3>
            <div className="si-options">
              {['自由创作',...scenes.map(s=>s.title)].map((name,i)=>
                <button key={i} aria-pressed={draft.scene===i-1} onClick={()=>{
                  close();if(draft.scene!==i-1)choose(i-1);
                }}>{name}</button>)}
            </div>
          </>}
          {menu==='ratio'&&<RatioMenu draft={resolved} change={setting} canvas={canvas}/>}
          {menu==='count'&&<>
            <h3>生成张数</h3>
            <div className="si-options">
              {[1,2].map(count=><button key={count} aria-pressed={resolved.count===count}
                onClick={()=>setting({count})}>{count} 张</button>)}
            </div>
          </>}
          {menu==='mention'&&<>
            <h3>选择参考图主体</h3>
            {resolved.refs.map((ref,i)=><button className="si-subject" key={i} onClick={()=>insert(i+1)}>
              <Photo projectId={projectId} item={ref} allowRetry={false}/>图{i+1} · {ref.name}
            </button>)}
            {resolved.refs.length<maxRefs&&<button className="si-subject" onClick={()=>attach(at.current)}>
              <Icon name="plus"/>上传参考图</button>}
          </>}
        </div>}
    </fieldset>
    <div className="si-request-note">
      {suggestion&&!suggestion.target&&!suggestion.targets?.length?<span>选好原图后再提交修改</span>:issue&&draft.prompt.trim()?<span role="alert">{issue}</span>:<>
        {size&&canvas.supported&&<span>原生 {pixels(size)} px</span>}
        {size&&canvas.supported&&<span>{resolved.count===2&&route.provider==='spark'?'Spark 分两次生成，结果逐张返回':'生成 '+resolved.count+' 张图片'}</span>}
      </>}
    </div>
  </div>;
}
