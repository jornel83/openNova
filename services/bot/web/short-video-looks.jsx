import React,{useState} from 'react';
import {Btn,Dialog,Media,SourceTag,FileButton,images} from './short-video-shared.jsx';
import {VisualAuto,VisualReview} from './short-video-visual.jsx';

function examples(key,name){
  if(key==='scene')return [['调整光线','只把光线改成清晨的自然光，保持构图和陈设不变。'],['简化背景','去掉背景杂物，保留主要物件和色调。']];
  if(key.startsWith('frame'))return [['拉近画面','拉近主体，保留原有画风与环境。'],['柔和光线','只让光线更柔和，其他细节不变。']];
  return [['换高马尾',name+'改成高马尾，发色、五官、耳朵、肤色和服装保持不变。'],['换短发',name+'改成齐耳短发，露出耳朵，其他细节保持不变。']];
}
function inject(text,values,index){
  const lines=text.split('\n'),next=values[index][1];
  const prior=lines.findIndex(line=>values.some(([,value])=>line.trim()===value));
  if(prior>=0)lines[prior]=next;
  else lines.push(next);
  return lines.join('\n').trim();
}
export function Looks({w,act,go}){
  const [looks,setLooks]=useState(w.board.looks);
  const [dialog,setDialog]=useState(null);
  const [request,setRequest]=useState(w.candidate?.request||'');
  const key=dialog?.key||w.candidate?.key,look=looks[key];
  const values=key?examples(key,look.name):[];
  const metadata=Object.fromEntries(Object.entries(looks).map(([k,v])=>[k,{name:v.name,description:v.description}]));
  const set=(id,patch)=>setLooks({...looks,[id]:{...looks[id],...patch}});
  const bad=Object.values(looks).some(v=>!v.name.trim()||!v.description.trim());
  const dirty=Object.entries(metadata).some(([id,v])=>Object.keys(v).some(k=>v[k]!==w.board.looks[id][k]));
  const ask=(id,value='')=>{setRequest(value);setDialog({key:id,mode:'prompt'});};
  const cancel=()=>{
    if(dialog&&w.candidate){setRequest(w.candidate.request);setDialog(null);}
    else if(w.candidate)act('discard');
    else setDialog(null);
  };
  function replace(id){
    return <FileButton accept={images} choose={([file])=>act('replace',{key:id,looks:metadata},file)}>上传替换</FileButton>;
  }
  function submit(){
    act('regenerate',{key,request,looks:metadata,allowGeneration:true});
  }
  function renderCard([id,item]){
    const role=id.startsWith('role');
    return <article className={'sv-card sv-look '+(!role?'sv-scene':'')} key={id}>
      <div className="sv-look-img">
        <Media w={w} id={item.image} alt={item.name}/>
        {item.image&&<button type="button" aria-label={'查看'+item.name+'大图'} onClick={()=>setDialog({key:id,mode:'large'})}>⤢</button>}
      </div>
      <section className="sv-stack">
        <div className="sv-row">
          {role?<input className="sv-grow sv-name" aria-label="角色名" value={item.name} maxLength={64} onChange={e=>set(id,{name:e.target.value})}/>:
            id!=='scene'&&<strong>{item.name} · 镜头 {item.index+1}</strong>}
          <SourceTag w={w} look={item}/>
        </div>
        <textarea aria-label={role?'外观与服装':id==='scene'?'场景描述':'关键帧描述'} rows={role?3:2} maxLength={2600}
          value={item.description} onChange={e=>set(id,{description:e.target.value})}/>
        {!!item.request&&<small className="sv-applied">已采用 · {item.request}</small>}
      </section>
      <div className="sv-row sv-actions">
        <Btn soft icon="spark" aria-label={item.name+' · 重新生成'} onClick={()=>ask(id)}>{item.image?'重新生成':'生成图片'}</Btn>{replace(id)}
      </div>
      {item.image&&<VisualReview key={w.visualModelKey} label={item.name} act={act} review={item.visualReview} model={w.visualModel}
        disabled={dirty||!!w.candidate} target={{kind:'look',key:id,image:item.image}}
        onSuggest={value=>ask(id,value.slice(0,1500))}/>}
      {item.history.length>0&&<details className="sv-previous"><summary>历史图片 · {item.history.length}</summary>
        <div className="sv-row">{item.history.map((h,index)=><div key={index}><Media w={w} id={h.image} alt={'版本 '+(index+1)}/>
          <Btn onClick={()=>act('restoreImage',{key:id,index})}>恢复此图</Btn></div>)}</div></details>}
    </article>;
  }
  return <>
    <VisualAuto w={w} act={act} disabled={dirty||!!w.candidate}/>
    {dirty&&<small>有未保存的描述修改，请先确认或恢复原描述，再审阅画面。</small>}
    {looks.scene?<><h2>角色</h2><div className="sv-roles">{Object.entries(looks).filter(([id])=>id!=='scene').map(renderCard)}</div>
      <h2>场景</h2>{renderCard(['scene',looks.scene])}</>:<>{Object.entries(looks).map(renderCard)}</>}
    <div className="sv-row sv-footer"><Btn onClick={()=>go('board')}>上一步</Btn><span className="sv-grow"/>
      <Btn primary disabled={bad||Object.values(looks).some(l=>!l.image)} onClick={()=>act('confirm',{looks:metadata})}>
        {looks.scene?'确认定妆':'确认关键帧'}</Btn></div>
    {look&&dialog?.mode==='large'&&<Dialog title={look.name} close={cancel} footer={<>
      <Btn soft icon="spark" onClick={()=>ask(key)}>重新生成</Btn>{replace(key)}</>}>
      <div className="sv-full"><Media w={w} id={look.image} alt={look.name}/></div></Dialog>}
    {look&&dialog?.mode==='prompt'&&<Dialog title={look.name+' · 重新生成'} close={cancel} footer={<>
      <small className="sv-grow">Spark · 生成 1 张图片</small><Btn onClick={cancel}>取消</Btn><Btn primary icon="spark" disabled={bad} onClick={submit}>生成预览</Btn></>}>
      <div className="sv-prompt">
        <div className="sv-stack"><div className="sv-row"><strong>当前图</strong><SourceTag w={w} look={look}/></div>
          <div className="sv-current"><Media w={w} id={look.image} alt={look.name}/></div></div>
        <section className="sv-stack"><label>修改要求<textarea autoFocus rows={4} maxLength={1500}
          placeholder={'例如，'+values[0][1]} value={request} onChange={e=>setRequest(e.target.value)}/></label>
          <div className="sv-row">{values.map(([label],i)=><Btn key={label} icon="plus" onClick={()=>setRequest(inject(request,values,i))}>{label}</Btn>)}</div>
        </section>
      </div><p className="sv-tip">以当前图为基础，只调整提到的细节。留空按当前设计重新生成。</p>
    </Dialog>}
    {!dialog&&w.candidate&&<Dialog title={look.name+' · 对比预览'} close={cancel} footer={<>
      <Btn onClick={cancel}>取消</Btn><Btn onClick={submit}>再生成一张</Btn>
      <Btn primary onClick={()=>act('accept',{image:w.candidate.image})}>使用新图</Btn></>}>
      <div className="sv-compare">{[look,w.candidate].map((v,i)=><div key={i}>
        <div className="sv-row"><b>{i?'新图':'当前'}</b><SourceTag w={w} look={v}/></div><Media w={w} id={v.image} alt={i?'候选图':'当前图'}/></div>)}</div>
      <VisualReview key={w.visualModelKey} label="候选图" act={act} review={w.candidate.visualReview} model={w.visualModel}
        target={{kind:'look',key,image:w.candidate.image}} onSuggest={value=>ask(key,value.slice(0,1500))}/>
      <div className="sv-tip"><div className="sv-row"><b className="sv-grow">修改要求</b><Btn onClick={()=>ask(key,w.candidate.request)}>编辑要求</Btn></div>
        {w.candidate.request||'按当前设计重新生成'}</div>
      <small>请核对未要求改动的细节。采用后只更新这一张图，已锁定的镜头保持不变。</small>
    </Dialog>}
  </>;
}

