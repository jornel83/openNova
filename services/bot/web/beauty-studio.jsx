import React, {useEffect, useId, useRef, useState, useSyncExternalStore} from 'react';
import {api, useWorkbenchRead} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';
import {h3NativeSize} from '../images/h3-native.mjs';
import {validationError, validBeautySource} from '../images/beauty-plan.mjs';
import {prepareImageProject, localAsset} from './ai-edit-draft.mjs';
import {Credentials, Dialog, formStore, Picture, ProjectDirectoryField, useProvider} from './ai-edit-studio.jsx';
import './beauty-studio.css';

const studio = formStore();
const {get,update} = studio;
const sizeWarning = '原照每边需为 15～16384 像素，长边不超过短边的 16 倍，总像素不超过 3200 万。';

async function receive(files) {
  if (get().status || !files.length) return;
  if (files.length !== 1) return update({error:'请一次只选择一张原照。'});
  update({status:'正在读取原照…',error:''});
  try {
    const base = await localAsset(files[0],false,'原照');
    if (!validBeautySource(base)) throw Error(sizeWarning);
    update({base});
  } catch (e) {
    update({error:e.message});
  } finally { update({status:''}); }
}

function Portrait({base,projectId,point}) {
  return <div className="ai-framed" style={{'--ai-aspect':base.width / base.height}}>
    <Picture projectId={projectId} item={base} title="原照"/>
    {point && <span className="bt-focus" aria-hidden="true" style={{left:point[0]+'%',top:point[1]+'%'}}/>}
  </div>;
}

export function BeautyStudio({selectProject,onCreated}) {
  const draft = useSyncExternalStore(studio.subscribe,get);
  const {base,directory,brief,status,error} = draft;
  const settings = useWorkbenchRead('model-settings').value;
  const model = settings?.providers?.find(item => item.id === settings.activeProvider || item.active);
  const picker = useRef(null), mounted = useRef(false);
  const [drag,setDrag] = useState(false);
  const id = useId();
  const pending = !!status;
  const {config,reload} = useProvider(false,!!base);
  const ready = base && config && directory.trim() && !pending;
  const local = base && h3NativeSize(base.width,base.height,'edit',config?.h3Image);

  useEffect(() => {
    mounted.current = true;
    function paste(event) {
      if (!event.clipboardData?.files.length || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      void receive([...event.clipboardData.files]);
    }
    document.addEventListener('paste',paste);
    return () => { mounted.current = false; document.removeEventListener('paste',paste); };
  },[]);

  async function analyze() {
    if (!ready || get().status) return;
    try {
      const {save,submit} = await prepareImageProject(api,draft,update,{selectProject,title:'角色美化'});
      const original = await save(base,'beauty-base','角色美化原照','原照');
      const result = await submit('beauty-action',{
        action:'analyze', revision:0, base:original, brief:brief.trim(), allowVision:true,
      },'正在分析美化建议…');
      update(null);
      if (mounted.current) onCreated(result.id);
    } catch (e) {
      update({status:'',error:errorText(e)});
    }
  }

  return <section className="wb-page">
    <div className="rc-studio-shell ai-studio">
      <a className="wb-back" href="#/work/new/film">‹ 返回</a>
      <div>
        <h1 className="wb-page-title">角色美化</h1>
        <p className="wb-page-desc">上传一张原照，先看 Nova 的美化建议，再决定调整哪些细节。</p>
      </div>
      <section className="wb-gen-card ie-card ai-form bt-card bt-home" aria-label="角色美化设置">
        <div className="wb-gen-head">
          <div className="wb-gen-title"><Icon name="beauty" width="17" height="17"/>美化设置</div>
        </div>
        <div className="ai-grid">
          <div className="ai-base">
            <div className="ie-line ie-space"><strong>原照</strong>
              <button className="ie-link" disabled={pending} onClick={() => picker.current.click()}>{base ? '更换' : '选择'}</button>
            </div>
            <div className="ai-mat" data-drag={drag} onDragOver={e => { e.preventDefault(); setDrag(!pending); }}
              onDragLeave={() => setDrag(false)}
              onDrop={e => { e.preventDefault(); setDrag(false); void receive([...e.dataTransfer.files]); }}>
              {base ? <>
                <Portrait base={base}/>
                <span className="ie-tag">前状态</span>
                <button className="ie-remove" disabled={pending} aria-label="移除原照" onClick={() => update({base:null,error:''})}>
                  <Icon name="close" width="13" height="13"/>
                </button>
              </> : <button className="ai-empty" disabled={pending} onClick={() => picker.current.click()}>
                <Icon name="plus" width="20" height="20"/><strong>选择原照</strong>
                <span className="ie-soft">可拖放或粘贴一张照片</span>
              </button>}
            </div>
            <div className="ie-line ie-space">
              <span className="ie-truncate" title={base?.name}>{base?.name || '支持 JPG、PNG、WebP'}</span>
              <small className="ie-soft">{base ? base.width+' × '+base.height : '最多 20 MiB'}</small>
            </div>
            <input hidden type="file" aria-label="原照" ref={picker} disabled={pending} accept="image/jpeg,image/png,image/webp"
              onChange={e => { void receive([...e.target.files]); e.target.value = ''; }}/>
          </div>
          <div className="ai-fields">
            <div className="ie-line ie-space">
              <div><label htmlFor={id}><strong>输入你的想法</strong></label> <span className="ie-soft">选填</span></div>
              <span className="ie-soft">{brief.length} / 1000</span>
            </div>
            <textarea id={id} className="wb-field-control ai-note" maxLength={1000} disabled={pending} value={brief}
              onChange={e => update({brief:e.target.value,error:''})}
              placeholder="比如，淡化眼下暗沉和法令纹，保留自然笑纹。也可以留空，先看看 Nova 的建议。"/>
            <div className="bt-about"><Icon name="spark" width="16" height="16"/>
              <div><strong>先确认建议，再生成</strong>
                {!base||local ? <p>可逐项增删建议、调整程度。默认用本地 Spark 生成美化版，保留原照尺寸。</p>
                  : !config ? <p>正在核对本地 Spark 画幅…</p>
                  : <p>{config.sparkNotice||(config.h3Image?'当前 Spark 不支持原照画幅。':'暂时无法核对 Spark 画幅。')}
                    可单独分析美化建议。{config.h3Image&&'如需本地生成，请更换原照或'}
                    <button className="ie-link" type="button" disabled={pending} onClick={reload}>刷新服务能力</button>。</p>}
              </div>
            </div>
          </div>
        </div>
        <ProjectDirectoryField draft={draft} update={update}/>
        {error && <p className="ai-warning" role="alert">{error}</p>}
        <footer className="ie-line ai-footer">
          {status ? <span className="ie-soft" role="status">{status}</span>
            : <span className="ie-soft">分析时将原照预览和想法发送给{model?.model || model?.name || '当前视觉模型'}，可能产生费用。</span>}
          <button className="wb-btn-primary" disabled={!ready} onClick={analyze}>
            <Icon name="spark" width="15" height="15"/>分析美化建议
          </button>
        </footer>
      </section>
    </div>
  </section>;
}

function Levels({value,onChange,area = '',disabled}) {
  return <div className="ai-tabs" role="group" aria-label={area+'程度'}>
    {['轻微','适中','明显'].map((label,level) =>
      <button type="button" key={label} disabled={disabled} aria-pressed={level === value}
        onClick={() => onChange(level)}>{label}</button>)}
  </div>;
}

function SuggestionEditor({item,onClose,onSave}) {
  const [area,setArea] = useState(item?.area || '');
  const [description,setDescription] = useState(item?.description || '');
  const [level,setLevel] = useState(item?.level ?? 0);
  const ready = area.trim() && description.trim();
  function save(event) {
    event.preventDefault();
    if (!ready) return;
    onSave({area:area.trim(),description:description.trim(),level,on:true,
      ...(item?.point && area.trim() === item.area && {point:item.point})});
  }
  return <Dialog title={item ? '编辑美化建议' : '添加美化项目'} onClose={onClose}>
    <form className="bt-editor" onSubmit={save}>
      <label className="wb-field-label">美化项目
        <input className="wb-field-control" required maxLength={20} placeholder="例如，眉形" autoFocus={!item}
          value={area} onChange={e => setArea(e.target.value)}/>
      </label>
      <label className="wb-field-label">希望呈现的变化
        <textarea className="wb-field-control" rows="3" required maxLength={200} autoFocus={!!item}
          placeholder="例如，眉尾稍微上扬，保留原本的眉毛颜色" value={description} onChange={e => setDescription(e.target.value)}/>
      </label>
      <div className="ie-line ie-space"><strong>程度</strong><Levels value={level} onChange={setLevel}/></div>
      <div className="ie-actions">
        <button type="button" className="ie-link" onClick={onClose}>取消</button>
        <button type="submit" className="wb-btn-primary" disabled={!ready}>{item ? '保存修改' : '添加'}</button>
      </div>
    </form>
  </Dialog>;
}

function BeautyService({config,cloud,workflow,reload,busy,count,onSetup,onSwitch}) {
  const {base,canCloud} = workflow;
  const size=workflow.canSpark&&h3NativeSize(base.width,base.height,'edit',config?.h3Image);
  const canSpark=!!size;
  const sparkUpscale=canSpark&&base.width>Number(size.split('x')[0]);
  const dimensions = base.width+' × '+base.height;
  if (!cloud) return <span className="ie-soft" aria-live="polite">
    本地 Spark · MiniMax H3 Image
    {' · 生成时发送原照和确认后的美化要求'}
    {canSpark && count > 1 && ' · 按同一方案依次生成 '+count+' 张'}
    <br/>
    {canSpark ? (sparkUpscale ? '生成后在本机放大至原照尺寸 ' : '保留原照尺寸 ')+dimensions
      : !config?'正在读取可用尺寸…':!config.h3Image?config.sparkNotice||'暂时无法核对 Spark 画幅。':'当前 Spark 不支持原照画幅，请更换原照或切换服务。'}
    {sparkUpscale&&'，等比放大不会增加真实细节。'}
    {config&&!canSpark&&<button className="ie-link" disabled={busy} onClick={reload}>刷新服务能力</button>}
    {' '}<button className="ie-link" disabled={busy} onClick={onSwitch}>切换到云端</button>
  </span>;
  return <span className="ie-soft" aria-live="polite">
    {!canCloud ? '此原照超出生成规格。云端要求宽高各为 128～8192 像素，长边不超过短边的 3 倍，总像素不超过 2000 万。'
      : !config ? '正在读取 MiniMax H3 Image 云端配置…'
      : config.error ? <>未能读取云端配置。<button className="ie-link" disabled={busy} onClick={reload}>重试</button></>
      : <>
        {config.cloud ? <>MiniMax H3 Image 云端 · 保留原照尺寸 {dimensions}<br/>生成时发送原照和本轮方案，可能产生费用。</>
          : '使用 MiniMax 云端需先配置 API Key。'}
        {' '}<button className="ie-link" disabled={busy} onClick={onSetup}>{config.cloud ? '云端设置' : '配置云端'}</button>
      </>}
    {' '}<button className="ie-link" disabled={busy} onClick={onSwitch}>切回本地 Spark</button>
  </span>;
}

export function BeautyPlanCard({workflow,plan:initial,editing,onGenerate,onCancel,busy}) {
  const [plan,setPlan] = useState(initial || workflow.plan);
  const {items,keep,note,count} = plan;
  const [dialog,setDialog] = useState(null);
  const [undo,setUndo] = useState(null);
  const [point,setPoint] = useState(null);
  const list = useRef(null), scrollToAdded = useRef(false);
  useEffect(() => {
    if (scrollToAdded.current) list.current.scrollTop = list.current.scrollHeight;
    scrollToAdded.current = false;
  },[items.length]);
  const [cloud,setCloud] = useState(false);
  const service = useProvider(cloud,!cloud||workflow.canCloud);
  const {config} = service;
  const provider = cloud ? 'cloud' : 'spark';
  const available = cloud ? workflow.canCloud && config?.cloud && !config.error : workflow.canSpark&&h3NativeSize(workflow.base.width,workflow.base.height,'edit',config?.h3Image);
  const issue = validationError(plan);
  const selected = items.filter(item => item.on).length;
  const full = items.length >= 20;
  const ready = available && !issue && !busy;

  function patch(fields) { setPlan(previous => ({...previous,...fields})); }
  function changeItem(index,fields) {
    patch({items:items.map((item,i) => i === index ? {...item,...fields} : item)});
  }
  function remove(index) {
    const item = items[index];
    setPoint(null);
    setUndo({label:'撤销删除「'+item.area+'」',restore:current =>
      [...current.slice(0,index),item,...current.slice(index)]});
    patch({items:items.filter((_,i) => i !== index)});
  }
  function reset() {
    setPoint(null);
    setUndo({label:'撤销恢复',restore:() => items});
    patch({items:workflow.plan.items});
  }
  function saveItem(item) {
    if (dialog === items.length) {
      patch({items:[...items,item]});
      if (items.length === 19) setUndo(null);
      scrollToAdded.current = true;
    } else patch({items:items.map((prior,i) => i === dialog ? item : prior)});
    setPoint(null);
    setDialog(null);
  }

  return <section className="wb-gen-card ie-card ai-form bt-card bt-plan" aria-label="美化建议">
    <div className="wb-gen-head">
      <div className="wb-gen-title"><Icon name="spark" width="17" height="17"/>美化建议
        <span className="wb-badge wb-badge-cyan" aria-live="polite">已选 {selected} / {items.length} 项</span>
      </div>
      <button className="ie-link" disabled={busy} onClick={reset}>恢复初始建议</button>
    </div>
    <div className="bt-body">
      <div className="bt-plan-grid">
        <div className="bt-original">
          <div className="ai-mat">
            <Portrait projectId={workflow.projectId} base={workflow.base} point={point}/>
            <span className="ie-tag">原照 · 前状态</span>
          </div>
          <label className="wb-field-label">保持不变
            <textarea className="wb-field-control bt-keep" rows="2" maxLength={500} disabled={busy}
              placeholder="写下你想保留的细节" value={keep} onChange={e => patch({keep:e.target.value})}/>
          </label>
        </div>
        <div className="bt-suggestions">
          <div className="bt-list" ref={list}>
            {!items.length && <span className="ie-soft">暂无建议，可自行添加美化项目。</span>}
            {items.map((item,index) => <div className="bt-row" key={index} data-active={item.on}
              onMouseEnter={() => setPoint(item.point)} onMouseLeave={() => setPoint(null)}
              onFocus={() => setPoint(item.point)} onBlur={() => setPoint(null)}>
              <input type="checkbox" aria-label={'启用'+item.area} checked={item.on} disabled={busy}
                onChange={e => changeItem(index,{on:e.target.checked})}/>
              <button className="bt-item" aria-label={'编辑'+item.area} title="点击修改建议" disabled={busy} onClick={() => setDialog(index)}>
                <strong>{item.area}<Icon name="compose" width="12" height="12"/></strong><span>{item.description}</span>
              </button>
              <Levels area={item.area} value={item.level} disabled={busy} onChange={level => changeItem(index,{level,on:true})}/>
              <button className="bt-delete" title="删除建议" aria-label={'删除'+item.area} disabled={busy} onClick={() => remove(index)}>
                <Icon name="close" width="14" height="14"/>
              </button>
            </div>)}
          </div>
          <div className="ie-line bt-list-foot">
            <button className="ie-link" disabled={busy || full} onClick={() => setDialog(items.length)}>
              <Icon name="plus" width="15" height="15"/>{full ? '已达 20 项上限' : '添加美化项目'}
            </button>
            {undo && <button className="ie-link bt-undo" disabled={busy}
              onClick={() => { patch({items:undo.restore(items)}); setUndo(null); }}>{undo.label}</button>}
          </div>
        </div>
      </div>
      <label className="wb-field-label">补充要求
        <textarea rows="1" className="wb-field-control" disabled={busy} value={note} maxLength={1000}
          placeholder="例如，保留眼角的痣，整体自然一点" onChange={e => patch({note:e.target.value})}/>
      </label>
      <div className="bt-settings"><strong>生成数量</strong>
        <div className="ai-tabs" role="group" aria-label="生成数量">
          {[1,2,3,4].map(n => <button key={n} disabled={busy} aria-pressed={n === count}
            onClick={() => patch({count:n})}>{n} 张</button>)}
        </div>
      </div>
      {issue && <div className="bt-message" role="status">{issue}</div>}
    </div>
    <footer className="ie-line ai-footer">
      <BeautyService {...service} workflow={workflow} busy={busy} cloud={cloud} count={count}
        onSetup={() => setDialog('config')} onSwitch={() => setCloud(!cloud)}/>
      {editing && <button className="ie-link" disabled={busy} onClick={onCancel}>返回对比</button>}
      <button className="wb-btn-primary" disabled={!ready} onClick={() => onGenerate(plan,provider)}>
        <Icon name="spark" width="15" height="15"/>生成
      </button>
    </footer>
    {dialog === 'config' ? <Dialog title="MiniMax 云端设置" onClose={() => setDialog(null)}>
      <Credentials config={config} onUpdate={service.setConfig} onClose={() => setDialog(null)}/>
    </Dialog> : dialog !== null && <SuggestionEditor item={items[dialog]} onClose={() => setDialog(null)} onSave={saveItem}/>}
  </section>;
}
