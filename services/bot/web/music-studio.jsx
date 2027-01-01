import React, {useContext, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {api, useWorkbenchRead} from './workbench-data.mjs';
import {labels} from './api.mjs';
import {Icon} from './icons.jsx';
import {SocialBack} from './social-back.jsx';
import {OpenSettingsContext} from './ark-credential-notice.jsx';
import {formStore, ProjectDirectoryField} from './ai-edit-studio.jsx';
import './music-studio.css';

const empty = {
  mode:'instrumental', prompt:'', lyrics:'', seconds:'30', seed:'', directory:'',
  status:'', error:'', creation:null, createdId:null, submission:null,
};
const home = formStore(empty);
const phases = {
  submitting:'正在提交', check:'正在检查运行环境', song:'正在生成音乐',
  downloading:'正在取回 WAV', manual_check:'等待核对原任务',
};
const errors = {
  music_invalid:'请核对音乐描述、歌词、时长和种子。',
  music_busy:'这个项目已有音乐任务，请先查看原任务。',
  music_changed:'音乐版本已更新，请核对后再操作。',
  music_unavailable:'无法读取音乐任务，请刷新项目再试。',
  music_project_unavailable:'无法访问此自媒体项目，请重新打开项目。',
  music_file_changed:'音频文件已更改或被移走，请检查项目目录。',
  music_save_failed:'另存失败，请检查所选目录的写入权限和可用空间。',
  directory_picker_unavailable:'当前无法打开目录选择器，请在本机工作台里另存。',
  spark_api_model_unsupported:'这台 Spark 尚未提供 ACE Music，请检查服务版本和模型权限。',
  spark_music_preflight_failed:'Spark 预检未通过，本次未开始生成。请核对模型和可用资源。',
  spark_music_generation_failed:'Spark 未能完成本次生成，请检查设备状态。',
  spark_music_output_invalid:'WAV 文件未通过校验，请检查 Spark 上的生成结果。',
  spark_music_deployment_unavailable:'Spark 上的音乐运行环境不可用，请检查 ACE Music 部署。',
};

function message(code) {
  if (Object.hasOwn(errors,code)) return errors[code];
  return Object.hasOwn(labels,code) ? labels[code] : '操作未完成，请先刷新音乐记录。';
}

// Only opening the generation controls needs a capability probe. Listening,
// saving, or recovering an existing job must keep working independently.
function useMusicGrant(enabled,projectId,endpoint) {
  const [attempt,refresh] = useState(0), [result,setResult] = useState(null);
  const key = enabled ? JSON.stringify([projectId,endpoint,attempt]) : null;
  useEffect(()=>{
    if (!key) { setResult(null); return; }
    let active = true;
    api.call('media-credential-check',{provider:'spark'}).then(profile=>{
      if (!active) return;
      if (profile?.check !== 'ok' || !Array.isArray(profile.models)) throw Error('spark_api_invalid_response');
      if (!profile.models.includes('ace-music-v1-flash')) throw Error('spark_api_music_not_granted');
      if (profile.mediaBinding !== undefined && !/^[a-f0-9]{64}$/.test(profile.mediaBinding)) throw Error('spark_api_invalid_response');
      const limited = profile.channel==='funnel' && profile.role==='guest' && profile.beta!==true;
      setResult({key,allowed:true,mediaBinding:profile.mediaBinding,maxSeconds:limited?60:600});
    }).catch(error=>{
      if (active) setResult({key,error:message(error.code || error.message)});
    });
    return ()=>{active=false;};
  },[key]);
  return {grant:key && result?.key===key ? result : null,refresh:()=>refresh(i=>i+1)};
}

function statusText(item) {
  if (item.status === 'succeeded') return '已完成';
  if (item.status === 'failed') return '生成失败';
  if (item.status === 'paused') return '等待核对原任务';
  if (item.status === 'queued') return '正在排队';
  return phases[item.phase] || '正在生成音乐';
}

function fields(draft,maxSeconds=600) {
  const prompt = draft.prompt.trim(), lyrics = draft.mode === 'song' ? draft.lyrics.trim() : '';
  const count = Array.from(prompt + lyrics).length;
  const seconds = Number(draft.seconds);
  const issue = count > 4096 ? '请将描述和歌词合计控制在 4096 个字符以内。'
    : (prompt+lyrics).includes('\0') ? '描述或歌词含有无效字符。'
    : !Number.isInteger(seconds) || seconds < 10 || seconds > maxSeconds ? '时长需为 10～'+maxSeconds+' 之间的整数秒。'
    : draft.seed && (!/^\d+$/.test(draft.seed) || Number(draft.seed) > 2147483647) ? '种子需为 0～2147483647 之间的整数。'
    : '';
  return {prompt,lyrics,count,seconds,issue,valid:!issue && !!prompt && (draft.mode !== 'song' || !!lyrics)};
}

function MusicInputs({draft, update, disabled, submit, creating, grant}) {
  const configured = !!grant?.allowed, maxSeconds = grant?.maxSeconds ?? 600;
  const {valid,count,issue} = fields(draft,maxSeconds);
  const song = draft.mode === 'song';
  const change = patch => update({...patch,error:''});
  return <form className="music-form" aria-label="音乐设置" onSubmit={e => {
    e.preventDefault();
    if (!disabled && valid && configured) void submit();
  }}>
    <fieldset disabled={disabled}>
      <div className="music-row">
        <div role="group" className="music-modes" aria-label="音乐类型">
          {[['instrumental','纯音乐'],['song','歌曲']].map(([mode,title]) =>
            <button className="wb-btn-secondary" type="button" key={mode} aria-pressed={draft.mode === mode}
              onClick={()=>change({mode})}>{title}</button>)}
        </div>
        <small className="music-limit" data-exceeded={count > 4096}>描述与歌词 {count} / 4096</small>
      </div>
      <label>音乐描述
        <textarea className="wb-field-control" rows={3} required value={draft.prompt}
          placeholder={song ? '明亮的民谣，温暖女声，轻快的木吉他和手鼓，副歌加入和声' : '给清晨街拍配乐，轻快的爵士钢琴、低音提琴和鼓刷，结尾渐弱'}
          onChange={e=>change({prompt:e.target.value})}/>
      </label>
      {song && <label>歌词
        <textarea className="wb-field-control" rows={5} required value={draft.lyrics}
          placeholder="填入原创或已获授权的歌词，按段落换行" onChange={e=>change({lyrics:e.target.value})}/>
      </label>}
      <div className="music-numbers">
        <label>目标时长（秒）
          <input className="wb-field-control" type="number" min="10" max={maxSeconds} step="1" required value={draft.seconds}
            onChange={e=>change({seconds:e.target.value})}/>
        </label>
        <label>种子（可选）
          <input className="wb-field-control" type="text" inputMode="numeric" placeholder="留空随机" value={draft.seed}
            onChange={e=>change({seed:e.target.value})}/>
        </label>
      </div>
    </fieldset>
    {issue && <p role="alert" className="wb-error">{issue}</p>}
    <div className="music-row">
      <small>{maxSeconds===60 && '当前受邀账号每首最长 60 秒。'}每次生成一首，描述和歌词将发送到已连接的 Spark。</small>
      <button type="submit" className="wb-btn-primary" disabled={!configured || disabled || !valid}>
        <Icon name="music" width="16" height="16"/>{creating ? '创建项目并生成' : '生成音乐'}
      </button>
    </div>
  </form>;
}

// Issue one short-lived local playback URL for the selected, verified file.
// A refresh never starts playback and never asks Spark to generate again.
function MusicPlayer({projectId, item}) {
  const [url,setUrl] = useState(''), [error,setError] = useState(''), [attempt,retry] = useState(0);
  const {id,sha256} = item;
  useEffect(() => {
    let active = true;
    setUrl(''); setError('');
    api.call('music-media',{projectId,id,sha256}).then(media => {
      if (!/^\/web\/media\/[a-f0-9]{64}$/.test(media?.url)) throw Error('music_file_changed');
      if (active) setUrl(media.url);
    }).catch(error => { if (active) setError(message(error.code || error.message)); });
    return () => { active = false; };
  },[projectId,id,sha256,attempt]);
  if (error) return <div role="alert" className="music-row wb-error">
    {error}<button type="button" className="wb-btn-secondary" onClick={()=>retry(n=>n+1)}>重新载入音频</button>
  </div>;
  return url ? <audio aria-label={'试听第 '+item.version+' 版'} controls preload="metadata" src={url}
    onError={()=>setError('暂时无法播放，请重新载入音频。')}/> : <small>正在载入试听…</small>;
}

function Version({projectId, item, busy, active, onSave, onReuse}) {
  const success = item.status === 'succeeded';
  return <div className="music-version">
    <div className="music-row">
      <strong>{item.lyrics ? '歌曲' : '纯音乐'} · 第 {item.version} 版</strong>
      <span className="music-status" data-state={item.status} role="status">{statusText(item)}</span>
    </div>
    <div className="music-description">{item.prompt}</div>
    {item.lyrics && <details><summary>查看歌词</summary><p>{item.lyrics}</p></details>}
    <small>目标 {item.seconds} 秒{success && item.frames > 0 && ' · 实际 '+Number((item.frames/48000).toFixed(2))+' 秒'} · 种子 {item.seed}
      {success && ' · WAV · 48 kHz / 24 bit'}</small>
    {success && <MusicPlayer key={item.id} projectId={projectId} item={item}/>}
    {item.error && <p role="alert" className="wb-error">{message(item.error)}</p>}
    {['succeeded','failed'].includes(item.status) && <div className="music-actions">
      <button type="button" className="wb-btn-secondary" disabled={busy || active} onClick={onReuse}>复用设置</button>
      {success && <button type="button" className="wb-btn-primary" disabled={busy} onClick={onSave}>另存 WAV</button>}
    </div>}
  </div>;
}

export function MusicCard({projectId, drafts, read, selectProject, onChange, onCreated, compact}) {
  const key = JSON.stringify([projectId,'music']);
  const [store] = useState(() => projectId ? drafts.get(key) || formStore(empty) : home);
  const {update,get} = store;
  const draft = useSyncExternalStore(store.subscribe,get);
  const [receipt,setReceipt] = useState(null), [opened,setOpened] = useState(null);
  const [selected,setSelected] = useState(null), [editing,setEditing] = useState(false);
  const [notice,setNotice] = useState('');
  const mounted = useRef(false);
  useEffect(()=>{
    mounted.current = true;
    if (projectId) drafts.set(key,store);
    return ()=>{mounted.current=false;};
  },[store,projectId,drafts,key]);

  const openSettings = useContext(OpenSettingsContext);
  const state = receipt && (!read.value || receipt.revision > read.value.revision) ? receipt : read.value;
  const versions = state?.versions ?? [];
  const latest = versions[0];
  const active = versions.find(v=>['queued','running','paused'].includes(v.status));
  const current = versions.find(v=>v.id === selected) || latest;
  const busy = !!draft.status, uncertain = !!draft.submission;
  const show = !projectId || (opened ?? (!compact && (!!latest || uncertain || !!draft.prompt)));
  const controls = editing || !current || !projectId;
  const configured = !!state?.configured && !read.error;
  const checkGrant = configured && show && controls && !active && !uncertain;
  const {grant,refresh} = useMusicGrant(checkGrant,projectId,state?.endpoint);

  async function act(action,item) {
    if (get().status) return;
    const form = fields(draft,grant?.maxSeconds);
    if (action==='generate' && !draft.submission && (!grant?.allowed || active || !form.valid)) return;
    const saving = action === 'save';
    update({status:saving?'正在另存 WAV…':action==='resume'?'正在核对原任务…':'正在提交…',error:''});
    setNotice('');
    let submission = draft.submission;
    try {
      let id = projectId || draft.createdId;
      if (!id) {
        const creation = draft.creation ?? {
          action:'create', actionId:crypto.randomUUID(), sceneId:'social',
          name:'音乐 · '+Array.from(form.prompt.split(/\r?\n/)[0]).slice(0,22).join(''),
          ...(draft.directory.trim() ? {directory:draft.directory.trim()} : {}),
        };
        update({creation});
        const created = await api.call('project-action',creation);
        id = created.result.id;
        update({createdId:id,creation:null});
      }
      if (!mounted.current) return;
      if (!submission) {
        const {state:selection} = await api.call('projects',{});
        if (!mounted.current) return;
        const expectedProject = await selectProject(id,selection,onChange);
        if (!mounted.current) return;
        const initial = projectId ? state : await api.call('music-state',{projectId:id});
        if (initial?.projectId!==id || !Number.isSafeInteger(initial.revision)) throw Error('music_changed');
        if (!mounted.current) return;
        if (!projectId && initial.versions?.length) { update(empty); onCreated(id); return; }
        submission = {action,actionId:crypto.randomUUID(),expectedProject,revision:initial.revision,
          ...(action==='generate' ? {prompt:form.prompt,lyrics:form.lyrics,seconds:form.seconds,
            ...(grant?.mediaBinding && {mediaBinding:grant.mediaBinding}),
            seed:draft.seed ? Number(draft.seed) : Math.floor(Math.random()*2147483648)}
          : {id:item.id,...(saving ? {sha256:item.sha256} : {})})};
      }
      if (!mounted.current) return;
      if (!saving) update({submission});
      const result = await api.call('music-action',submission);
      if (result?.projectId!==id || !Array.isArray(result.versions)) throw Error('music_unavailable');
      update(!projectId || action==='generate' ? empty : {submission:null});
      if (!mounted.current) return;
      if (!projectId) { onCreated(id); return; }
      setReceipt(result); read.reload();
      if (saving) {
        if (result.saved) setNotice('已另存到 '+result.saved.path);
      } else {
        setSelected(null); setEditing(false); onChange?.();
      }
    } catch(e) {
      const missing = !e.code || e.code === 'network' || e.code === 'request_failed';
      if (submission && !saving && missing) {
        update({error:'没有收到工作台的确认。请核对原请求，避免重复生成。'});
      } else {
        update({error:message(e.code || e.message),submission:null,...(!missing && {creation:null})});
      }
      if (mounted.current) {
        if (['spark_api_settings_changed','spark_api_identity_changed'].includes(e.code)) refresh();
        read.reload();
      }
    } finally { update({status:''}); }
  }

  function reuse() {
    update({error:'',mode:current.lyrics?'song':'instrumental',prompt:current.prompt,
      lyrics:current.lyrics,seconds:String(current.seconds),seed:String(current.seed)});
    setEditing(true); setNotice('');
  }

  return <section className="wb-gen-card music-card" aria-label="音乐生成">
    <div className="wb-gen-head">
      <strong className="wb-gen-title"><Icon name="music" width="17" height="17"/>{projectId ? '音乐生成' : 'ACE Music'}</strong>
      {projectId ? <div className="music-actions">
        {!show && latest && <small>第 {latest.version} 版 · {statusText(latest)}</small>}
        <button type="button" className="wb-btn-secondary" aria-expanded={show}
          onClick={()=>setOpened(!show)}>{show?'收起':latest?'查看音乐':'创作音乐'}</button>
      </div> : <small>Spark · 双声道 WAV</small>}
    </div>
    {show && <div className="wb-gen-body">
      <small>音乐由 <a href="https://acemusic.ai" target="_blank" rel="noopener noreferrer">ACE Music</a> 生成</small>
      {read.loading && <small role="status">正在读取音乐设置…</small>}
      {(read.error || state?.configured === false) && <div className="music-row">
        <span>{read.error ? '无法读取音乐设置。' : '请在媒体生成设置中连接已授权 ACE Music 的 Spark。'}</span>
        <div className="music-actions">
          {openSettings && <button type="button" className="wb-btn-secondary" onClick={()=>openSettings('media')}>媒体生成设置</button>}
          <button type="button" className="wb-btn-secondary" onClick={read.reload}>刷新</button>
        </div>
      </div>}
      {checkGrant && !grant && <small role="status">正在核对 ACE Music 授权…</small>}
      {grant?.error && <div className="music-row">
        <span role="alert" className="wb-error">{grant.error}</span>
        <div className="music-actions">
          {openSettings && <button type="button" className="wb-btn-secondary" onClick={()=>openSettings('media')}>媒体生成设置</button>}
          <button type="button" className="wb-btn-secondary" onClick={refresh}>重新核对授权</button>
        </div>
      </div>}
      {current && <div className="music-row">
        <label className="music-picker">版本
          <select className="wb-field-control" value={current.id} disabled={busy || uncertain} onChange={e=>{
            setSelected(e.target.value); setNotice(''); update({error:''});
          }}>
            {versions.map(v=><option key={v.id} value={v.id}>第 {v.version} 版 · {statusText(v)}</option>)}
          </select>
        </label>
        {active ? <div className="music-actions">
          {active.id!==current.id && <button type="button" className="wb-btn-secondary" onClick={()=>setSelected(active.id)}>查看进行中的版本</button>}
          {active.status === 'paused' && active.id===current.id &&
            <button type="button" className="wb-btn-primary" disabled={!configured || busy || uncertain}
              onClick={()=>void act('resume',active)}>核对原任务</button>}
          <button type="button" className="wb-btn-secondary" disabled={busy} onClick={read.reload}>刷新进度</button>
        </div> : <button type="button" className="wb-btn-secondary" disabled={busy || uncertain}
          onClick={()=>setEditing(!editing)}>{editing?'收起编辑':'生成新版本'}</button>}
      </div>}
      {current && <Version projectId={projectId} item={current} busy={busy || uncertain} active={!!active}
        onSave={()=>void act('save',current)} onReuse={reuse}/>}
      {controls && !active && <>
        {!projectId && !draft.createdId && <ProjectDirectoryField draft={{...draft,status:busy || !!draft.creation}} update={update}/>}
        <MusicInputs draft={draft} update={update} disabled={busy || uncertain} grant={grant}
          creating={!projectId && !draft.createdId} submit={()=>act('generate')}/>
      </>}
      {draft.status && <small role="status">{draft.status}</small>}
      {notice && <small role="status">{notice}</small>}
      {draft.error && <p role="alert" className="wb-error">{draft.error}</p>}
      {uncertain && !busy && <div className="music-actions">
        <button type="button" className="wb-btn-secondary" onClick={()=>void act(draft.submission.action)}>核对原请求</button>
      </div>}
      {draft.createdId && !busy && <a className="wb-back" href={'#/work/project/'+draft.createdId}>打开已建项目 →</a>}
    </div>}
  </section>;
}

export function MusicStudio({selectProject,onCreated}) {
  const profile = useWorkbenchRead('media-credentials',{provider:'spark'});
  const busy = useSyncExternalStore(home.subscribe,()=>!!home.get().status);
  return <section className="wb-page">
    <div className="wf-form-shell">
      <SocialBack busy={busy}/>
      <div>
        <h1 className="wb-page-title">音乐生成</h1>
        <p className="wb-page-desc">描述想要的情绪、节奏和乐器。选择歌曲后，还可以为自己的歌词谱曲。</p>
      </div>
      <MusicCard read={profile} selectProject={selectProject} onCreated={onCreated}/>
    </div>
  </section>;
}
