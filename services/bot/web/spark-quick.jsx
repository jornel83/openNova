import React, {useEffect, useRef, useState} from 'react';
import {api} from './workbench-data.mjs';
import {sparkMessage} from './spark-access.jsx';

const choices = {
  image:{model:'minimax-h3-image', title:'图片', hint:'描述主体、环境和光线'},
  video:{model:'minimax-h3-veda', title:'视频 · 4 秒', hint:'描述场景和镜头运动'},
  music:{model:'ace-music-v1-flash', title:'纯音乐 · 30 秒', hint:'描述原创音乐的风格、情绪和乐器'},
};
const statuses = {
  uncertain:'提交结果待核对', queued:'排队中', running:'生成中', succeeded:'生成完成',
  failed:'生成失败', cancelled:'已取消', expired:'结果已过期', missing:'暂未查到原任务', saved:'已保存到本机',
  restricted:'该模型授权已收回，可使用其他模型',
};

export function SparkQuick({models, daily, onBusy, disabled, h3Image}) {
  const [state, setState] = useState(null);
  const [kind, setKind] = useState('');
  const [prompt, setPrompt] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const busy = useRef(false);
  const verified = Array.isArray(models);
  const granted = id => verified && models.includes(choices[id].model);
  const noSquare = granted('image') &&
    !(Array.isArray(h3Image?.create) && h3Image.create.includes('2048x2048'));
  const available = Object.keys(choices).filter(id => granted(id) && !(id === 'image' && noSquare));
  const missing = Object.keys(choices).filter(id => !granted(id)).map(id => choices[id].title.split(' · ')[0]);
  // Pin the first displayed choice. A newly granted model, a temporary
  // disconnect or a revocation must not move a draft to a different model.
  const selected = kind || available[0];
  const usable = available.includes(selected);
  useEffect(() => { if (!kind && selected) setKind(selected); }, [kind, selected]);
  useEffect(() => { setConfirm(false); }, [models, noSquare]);
  const job = state?.job;
  const canStart = !job || ['saved','failed','cancelled','expired','restricted'].includes(job.status);

  async function send(action, args = {}) {
    if (busy.current) return;
    busy.current = true;
    onBusy(true);
    setPending(action);
    setConfirm(false);
    setError('');
    try {
      const result = await api.call('spark-quick', {action, ...args});
      setState(result);
      if (action === 'start') setPrompt('');
    } catch (cause) {
      // Reload the local receipt before enabling another action. Never replay on timeout.
      setState(null);
      const media = choices[args.kind || job?.kind]?.title;
      if (cause?.code === 'spark_api_forbidden')
        setError(`当前账号无权执行${media ? '「' + media + '」' : '此'}操作，请测试连接并向机主核对授权。`);
      else if (cause?.code === 'unsupported_spark_image_size')
        setError('当前连接不支持快速创作需要的 2048 × 2048 画幅。请在图片创作中选择已开放的尺寸。');
      else setError(sparkMessage(cause, '未能确认任务状态，请先读取原任务。'));
    } finally {
      setPending('');
      busy.current = false;
      onBusy(false);
    }
  }
  useEffect(() => { void send('state'); }, []);

  return <fieldset disabled={disabled || !!pending} className="sa-panel" aria-label="Spark 快速创作">
    <div className="sa-line"><strong className="sa-title">快速创作</strong><span className="ws-meta">直接使用 Spark，无需对话模型</span></div>
    {(selected === 'music' || job?.kind === 'music') &&
      <small>音乐由 <a href="https://acemusic.ai" target="_blank" rel="noopener noreferrer">ACE Music</a> 生成</small>}
    {verified && !!missing.length && <p className="ws-hint">{missing.join('、')}未获授权，如需使用请联系机主。</p>}
    {noSquare && <p className="ws-hint">图片快速创作需要 2048 × 2048 的文生图画幅，当前连接未提供。</p>}
    {error && <p className="ws-error" role="alert">{error}</p>}
    {pending && <p className="ws-hint" role="status">{pending === 'download' ? '正在保存到下载目录…' : '正在核对任务…'}</p>}
    {!state && !pending && <button type="button" className="ws-button" onClick={() => send('state')}>读取原任务</button>}
    {job && <div className="sa-receipt">
      <div className="sa-line">
        <strong>{choices[job.kind]?.title} · {statuses[job.status]}</strong>
        {!canStart && job.status !== 'succeeded' &&
          <button type="button" className="ws-button" onClick={() => send('refresh',{id:job.id})}>刷新进度</button>}
        {job.status === 'succeeded' &&
          <button type="button" className="ws-button ws-primary" onClick={() => send('download',{id:job.id})}>保存到下载目录</button>}
      </div>
      {job.status === 'saved' && <code>{job.path}</code>}
      {job.status === 'missing' && available.includes(job.kind) && <>
        <label className="ws-check"><input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />
          已核对原任务，确认按原编号再次提交{daily > 0 && '，接单后计入配额'}</label>
        <button type="button" className="ws-button" disabled={!confirm}
          onClick={() => send('retry',{id:job.id,confirmed:true})}>按原编号重试</button>
      </>}
      {job.status === 'missing' && !available.includes(job.kind) &&
        <p className="ws-hint">原任务的生成权限尚未确认。请先测试连接，再按原编号重试。</p>}
    </div>}
    {state && canStart && (verified ? <>
      <div className="sa-kinds" role="group" aria-label="生成类型">
        {available.map(id => <button key={id} className="ws-button" type="button" aria-pressed={selected === id}
          onClick={() => setKind(id)}>{choices[id].title}</button>)}
      </div>
      {selected && !usable && <p className="ws-hint" role="status">
        原选择「{choices[selected].title}」暂不可用，已保留提示词。请核对权限或手动选择其他类型。
      </p>}
      {selected && <>
        <label className="ws-field">创作提示词
          <textarea value={prompt} rows={3} maxLength={2000} placeholder={choices[selected].hint}
            onChange={e => setPrompt(e.target.value)} />
        </label>
        <div className="sa-line">
          <span className="ws-hint">{daily === null ? '每日用量不限，' : '接单扣 1 份，'}可稍后回来查看进度。</span>
          <button className="ws-button ws-primary" type="button" disabled={!usable || !prompt.trim() || !state.binding}
            onClick={() => send('start',{binding:state.binding,kind:selected,prompt:prompt.trim()})}>开始生成</button>
        </div>
      </>}
    </> : <p className="ws-hint">请先点「测试连接」获取当前可用的模型。</p>)}
  </fieldset>;
}
