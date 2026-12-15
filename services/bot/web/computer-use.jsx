import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {Icon} from './icons.jsx';
import {useComputerUse} from './use-computer-use.mjs';
import './computer-use.css';

const operations = {read:'读取窗口', screenshot:'截取窗口', input:'练习输入'};
const practice = 'OpenNova Practice';

function Preview({api, runId, previewId}) {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function toggle() {
    if (url) { setUrl(''); return; }
    setLoading(true);
    setFailed(false);
    try {
      const image = await api.call('computer-use', {action:'preview', runId, previewId});
      if (typeof image?.url !== 'string' || image.url.length > 24 + 4 * Math.ceil(2 * 1024 * 1024 / 3) ||
          !/^data:image\/(png|jpeg);base64,[a-z0-9+/]+={0,2}$/i.test(image.url))
        throw Error('invalid_preview');
      setUrl(image.url);
    } catch { setFailed(true); }
    finally { setLoading(false); }
  }
  return <div className="cu-preview">
    <button type="button" aria-expanded={!!url} disabled={loading} onClick={toggle}>
      {loading ? '正在获取预览…' : url ? '收起截图' : '查看本次截图'}
    </button>
    {failed && <p role="alert">截图已失效或暂时无法查看。</p>}
    {url && <img src={url} alt="本次请求的窗口截图" draggable={false} onContextMenu={e => e.preventDefault()}
      onError={() => { setUrl(''); setFailed(true); }}/>}
  </div>;
}

function Model({status}) {
  return <div className="cu-model">
    <Icon name="models"/>
    <div><strong>{status.model || '尚未选择模型'}</strong>
      {status.provider && <small>{status.provider}</small>}</div>
    <span>{status.vision ? '支持图像' : '仅文字'}</span>
  </div>;
}

function Approval({status, pending, send, ready}) {
  const {question:q, runId} = status;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const pathStart = q.summary?.lastIndexOf('\n/') ?? -1;
  const remaining = Math.ceil((q.expiresAt - now) / 1000);
  const valid = ready && !!runId && !!q.questionId && !pending && Number.isFinite(q.expiresAt) && remaining > 0;
  const eligible = status.enabled && status.eligible && status.available && q.app && q.summary && status.model &&
    (q.kind === 'read' || (q.kind === 'input' && q.app === practice) ||
      (q.kind === 'screenshot' && status.vision && status.provider));
  function answer(decision) {
    if (valid && Date.now() < q.expiresAt && (decision === 'deny' || eligible))
      void send('answer', {runId, questionId:q.questionId, decision});
  }
  return <>
    <section className="cu-request" aria-labelledby="cu-operation">
      <div className="cu-row"><strong id="cu-operation">{operations[q.kind] || '未知操作'}</strong>
        <span role="timer">{remaining > 0 ? '剩余 '+remaining+' 秒' : '已超时'}</span></div>
      <h3>{q.app || '未知应用'}</h3>
      <p>{pathStart < 0 ? q.summary : q.summary.slice(0, pathStart)}</p>
      {pathStart >= 0 && <code>{q.summary.slice(pathStart + 1)}</code>}
    </section>
    <p className="cu-explain">
      {q.kind === 'screenshot' ? '请先隐藏窗口里的敏感信息。截图将发送给下方模型。' :
        q.kind === 'input' ? '只允许在练习应用内执行这一步。下一步输入或点击需要重新确认。' :
        '读取到的窗口内容会发送给下方模型。授权仅限此应用和本次请求。'}
    </p>
    <Model status={status}/>
    {ready && !eligible && <p className="cu-warning">当前条件不允许这项操作。</p>}
    <div className="cu-decisions">
      <button type="button" disabled={!valid} onClick={() => answer('deny')}>拒绝</button>
      <button type="button" className="cu-primary" disabled={!valid || !eligible} onClick={event => { if (event.detail < 2) answer('allow'); }}>
        {q.kind === 'input' ? '允许这一步' : q.kind === 'screenshot' ? '允许这次截图' : '允许本次请求'}
      </button>
    </div>
    <div className="cu-interrupt">
      {status.permission && <button type="button" disabled={!ready || pending === 'revoke'}
        onClick={() => send('revoke')}>撤销授权</button>}
      <button type="button" disabled={!ready || pending === 'disable'}
        onClick={() => send('disable')}>关闭电脑操作</button>
    </div>
  </>;
}

function Controls({status:s, ready, pending, send}) {
  const locked = !ready || !!pending;
  return <>
    <div className="cu-row cu-enable">
      <div><strong>{s.enabled ? '电脑操作已开启' : '开启电脑操作'}</strong>
        <p>仅本次启动有效，重启后自动关闭。</p></div>
      <button type="button" aria-label="电脑操作" role="switch" aria-checked={s.enabled}
        disabled={!ready || (s.enabled ? pending === 'disable' : !!pending || !s.available || !s.eligible)}
        onClick={() => send(s.enabled ? 'disable' : 'enable')}><span/></button>
    </div>
    {s.reason && <p className="cu-warning">{s.reason}</p>}
    <Model status={s}/>
    <div className="cu-explain">
      <p>开启后，工作项目的新对话仅提供电脑操作工具。关闭后，下一轮恢复常规工具。</p>
      <p>每次请求都需按应用授权。窗口内容会发送给上方模型，控件文字可能进入对话记录。{s.vision && '截图另行确认，OpenNova 仅在本次请求中临时保留。'}</p>
      <p>仅允许在 {practice} 内逐步确认输入和点击。你可以从任一窗口停止操作。</p>
    </div>
    {s.enabled && <>
      <div className="cu-access cu-row">
        <div><strong>{s.app || (s.active ? '正在操作电脑' : '当前授权')}</strong>
          <p>{s.permission || '尚未授权'}</p></div>
        <button type="button" disabled={!ready || pending === 'revoke' || !s.permission} onClick={() => send('revoke')}>撤销授权</button>
      </div>
      <div className="cu-help">
        <button type="button" disabled={locked || s.active} onClick={() => send('permissions')}>
          <Icon name="settings"/>检查系统权限<Icon name="chevron"/></button>
        <p>按系统提示完成授权。每次引导一项权限，还有缺项时请再次检查。</p>
        <button type="button" disabled={locked || s.active} onClick={() => send('reveal')}>
          <Icon name="open"/>在访达中显示辅助程序<Icon name="chevron"/></button>
        <p>找不到 DSH Computer Use 或无法拖入时，可从这里定位，再用权限列表的「＋」添加。</p>
        <button type="button" disabled={locked || s.active} onClick={() => send('practice')}>
          <Icon name="open"/>打开练习应用<Icon name="chevron"/></button>
        <p>最多输入 64 个字。打开后可以在对话中这样说</p>
        <blockquote>用电脑操作读取 OpenNova Practice 的窗口，填入「春天」并点击本地预览，再检查结果。</blockquote>
      </div>
    </>}
  </>;
}

function Panel({api, state, stop, close}) {
  const dialog = useRef(null);
  const {status:s, connection, error, refresh} = state;
  const ready = connection === 'ready';
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    node.querySelector('h2').focus();
    return () => { if (node.open) node.close(); };
  }, []);
  return createPortal(
    <dialog ref={dialog} className="cu-dialog" aria-labelledby="cu-title"
      onCancel={e => { e.preventDefault(); close(); }}
      onKeyDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
      onClick={e => { if (e.target === e.currentTarget && !s?.question) close(); }}>
      <div className="cu-sheet">
        <div className="cu-heading">
          <span className="cu-emblem" data-ask={!!s?.question}><Icon name={s?.question ? 'shield' : 'computer'} width={19} height={19}/></span>
          <h2 tabIndex={-1} id="cu-title">{s?.question ? '确认电脑操作' : '电脑操作'}</h2>
          {stop}
          <button className="cu-close" type="button" aria-label="收起电脑操作" onClick={close}><Icon name="close"/></button>
        </div>
        <div className="cu-body">
          {connection === 'lost' && <div className="cu-warning" role="alert">
            连接中断，暂时无法确认操作状态。请检查本机服务。
            <button type="button" onClick={refresh}>重新连接</button></div>}
          {connection === 'loading' && <p role="status">正在核对电脑操作状态…</p>}
          {error && <p className="cu-warning" role="alert">{error}</p>}
          {ready && !s?.question && s?.notice && <p className="cu-notice" role="status">{s.notice}</p>}
          {s?.question ? <Approval {...state} ready={ready}/> : s && <Controls {...state} ready={ready}/>}
          {ready && !state.pending && s?.enabled && s.runId && s.previewId &&
            <Preview key={JSON.stringify([s.runId,s.previewId])} api={api} runId={s.runId} previewId={s.previewId}/>}
        </div>
      </div>
    </dialog>, document.body);
}

export function ComputerUse({api}) {
  const state = useComputerUse(api);
  const {status:s, connection, pending, send} = state;
  const [settings, setSettings] = useState(false);
  const [dismissed, setDismissed] = useState('');
  const lost = connection === 'lost';
  const running = !!(s?.active || s?.question);
  useEffect(() => { if (state.error) setSettings(true); }, [state.error]);
  const questionKey = s?.question ? JSON.stringify([s.runId, s.question.questionId]) : '';
  // A question opens both windows. An answer in either one closes both requests.
  const open = settings || !!(questionKey && questionKey !== dismissed);
  function show() {
    setDismissed('');
    if (!questionKey) setSettings(true);
  }
  function close() {
    setDismissed(questionKey);
    setSettings(false);
  }
  const tone = lost ? 'lost' : s?.question ? 'ask' : s?.active ? 'active' : s?.enabled ? 'enabled' : 'off';
  const label = {lost:'连接中断', ask:'待确认', active:'操作中', enabled:'电脑操作', off:'电脑操作'}[tone];
  const title = tone === 'off' ? '电脑操作' : tone === 'enabled' ? '电脑操作 · 已开启' : '电脑操作 · '+label;
  const stop = (running || lost || (s?.enabled && !!pending)) && <button type="button" className="cu-stop" aria-label="停止电脑操作"
    disabled={pending === 'stop'} onClick={() => { if (lost) setSettings(true); void send('stop'); }}><Icon name="stop" width={13} height={13}/>停止</button>;
  return <div className="cu-toolbar">
    <button type="button" className="cu-trigger" data-tone={tone} onClick={show}
      aria-haspopup="dialog" aria-expanded={open} aria-label={title} title={title}>
      <Icon name="computer" width={15} height={15}/><span>{label}</span>
    </button>
    {stop}
    {open && <Panel key={questionKey} api={api} state={state} stop={stop} close={close}/>}
  </div>;
}
