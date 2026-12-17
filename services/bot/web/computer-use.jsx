import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {Icon} from './icons.jsx';
import {useComputerUse} from './use-computer-use.mjs';
import './computer-use.css';

const prompts = {
  read: {title:'读取窗口', allow:'允许本次请求',
    impact:'读取到的窗口内容会发送给下方模型。授权仅限此应用和本次请求。'},
  screenshot: {title:'截取窗口', allow:'允许这次截图',
    impact:'请先隐藏窗口里的敏感信息。截图将发送给下方模型。'},
  practice: {title:'练习操作', allow:'允许这一步',
    impact:'只允许在练习应用内执行这一步。下一步输入或点击需要重新确认。'},
  fill: {title:'填入文本', allow:'允许填入',
    impact:'应用可能自动保存或同步新内容。请勿填入密码、验证码或其他敏感信息。'},
  click: {title:'点击控件', allow:'允许点击',
    impact:'点击可能立即更改数据或设置，且无法撤销。无法确认后果时请拒绝。'},
  blocked: {title:'无法确认操作', allow:'允许这一步',
    impact:'无法核实应用、窗口或目标控件。请拒绝本次操作。'},
};
const practice = 'OpenNova Practice';

function ApprovalCountdown({question}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((question.expiresAt - now) / 1000);
  return <span aria-hidden="true" className="cu-count" data-urgent={seconds <= 15}>
    {seconds > 0 ? seconds+'s' : '已超时'}
  </span>;
}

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
    <div><strong>{singleLine(status.model) ? status.model : '尚未选择模型'}</strong>
      {singleLine(status.provider) && <small>{status.provider}</small>}</div>
    <span>{status.vision ? '支持图像' : '仅文字'}</span>
  </div>;
}

const roleNames = {
  AXTextField:'单行文本框', AXTextArea:'多行文本框', AXButton:'按钮', AXCheckBox:'复选框', AXRadioButton:'单选按钮',
};
const singleLine = value => typeof value === 'string' && value.trim().length > 0 &&
  !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value);

const targetKeys = new Set(['action', 'windowId', 'title', 'label', 'role', 'text', 'previousLength']);
function validTarget(target) {
  if (!target || typeof target !== 'object' || Object.keys(target).some(key => !targetKeys.has(key)) ||
      !singleLine(target.windowId) || !singleLine(target.label) || target.label.length > 160 ||
      (target.title !== '' && (!singleLine(target.title) || target.title.length > 512))) return false;
  const {action, role, text, previousLength} = target;
  if (action === 'fill') return ['AXTextField', 'AXTextArea'].includes(role) &&
    singleLine(text) && [...text].length <= 256 && Number.isSafeInteger(previousLength) && previousLength >= 0;
  return action === 'click' && ['AXButton', 'AXCheckBox', 'AXRadioButton'].includes(role) &&
    text === undefined && previousLength === undefined;
}

function Target({target, id}) {
  const {title, windowId, role, label, text, previousLength} = target;
  return <div className="cu-target" id={id}>
    <dl>
      <dt>目标窗口</dt><dd><bdi>{title || '无标题窗口'}</bdi></dd>
      <dt>窗口编号</dt><dd><bdi>{windowId}</bdi></dd>
      <dt>{roleNames[role]}</dt><dd><bdi>{label}</bdi></dd>
    </dl>
    {target.action === 'fill' && <>
      <div className="cu-row"><strong>将填入的完整文本</strong><span>{[...text].length} 个字符，含空格</span></div>
      <pre aria-label="将填入的完整文本">{text}</pre>
      <p>{previousLength > 0 ? '将覆盖原有的 ' + previousLength + ' 个字符，包括未选中的内容。' : '当前文本框为空。'}</p>
    </>}
  </div>;
}

export function Approval({status, pending, send, ready, inline = false}) {
  // The dialog and the conversation can show the same request simultaneously.
  const id = React.useId();
  const {question:q, runId} = status;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const summary = typeof q.summary === 'string' ? q.summary : '';
  const pathStart = summary.lastIndexOf('\n/');
  const path = pathStart < 0 ? '' : summary.slice(pathStart + 1);
  const description = pathStart < 0 ? summary : summary.slice(0, pathStart);
  const target = q.kind === 'input' && validTarget(q.target) ? q.target : null;
  let step = 'blocked';
  if (q.target === undefined) {
    if (q.kind === 'read' || q.kind === 'screenshot') step = q.kind;
    // Older hosts only describe the practice action in the summary.
    if (!status.instanceId && q.kind === 'input' && q.app === practice) step = 'practice';
  } else if (target && singleLine(path) && /\.app\/Contents\/MacOS\/[^/]+$/.test(path) &&
      !path.split('/').some(part => part === '..' || part === '.') &&
      singleLine(status.provider)) {
    if (q.app !== practice) step = target.action;
    else if (target.role === 'AXButton' || (target.role === 'AXTextField' && [...target.text].length <= 64)) step = 'practice';
  }
  const prompt = prompts[step];
  const remaining = Math.ceil((q.expiresAt - now) / 1000);
  const valid = ready && singleLine(runId) && singleLine(q.questionId) && !pending &&
    Number.isFinite(q.expiresAt) && remaining > 0;
  const eligible = !status.review && !status.questionChanged && status.enabled === true && status.eligible === true && status.available === true &&
    status.active && singleLine(q.app) && (!status.app || status.app === q.app) &&
    !!description.trim() && singleLine(status.model) &&
    step !== 'blocked' && (step !== 'screenshot' || (status.vision === true && singleLine(status.provider)));
  function answer(decision) {
    if (valid && Date.now() < q.expiresAt && (decision === 'deny' || eligible))
      void send('answer', {runId, questionId:q.questionId, decision});
  }
  return <>
    <section className="cu-request" data-inline={inline || undefined} aria-labelledby={id+'-operation'}>
      <div className="cu-row"><strong id={id+'-operation'}>{prompt.title}</strong>
        <span role="timer" data-urgent={remaining <= 15}>{remaining > 0 ? '剩余 '+remaining+' 秒' : '已超时'}</span></div>
      {remaining > 0 && remaining <= 15 && <div className="cu-deadline" role="alert">即将超时。到时未确认，本次操作会停止。</div>}
      <h3>{singleLine(q.app) ? q.app : '未知应用'}</h3>
      <p>{description}</p>
      {path && <code>{path}</code>}
      {target && <Target target={target} id={id+'-target'}/>}
    </section>
    <p className="cu-explain" id={id+'-impact'}>{prompt.impact}</p>
    <Model status={status}/>
    {status.questionChanged ? <p className="cu-warning" role="alert">本次确认的操作详情已变化。请拒绝后重新发起请求。</p> :
      ready && !eligible && step !== 'blocked' && <p className="cu-warning">当前条件不允许这项操作。</p>}
    <div className="cu-decisions">
      <button type="button" disabled={!valid} onClick={() => answer('deny')}>拒绝</button>
      <button type="button" className="cu-primary" aria-describedby={target ? id+'-target '+id+'-impact' : id+'-impact'}
        disabled={!valid || !eligible} onClick={event => { if (event.detail < 2) answer('allow'); }}>
        {step === 'fill' && target.previousLength > 0 ? '允许覆盖' : prompt.allow}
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

function Review({status, ready, pending, send}) {
  const {id, action} = status.review;
  const known = action === 'fill' || action === 'click';
  const disabled = !ready || !!pending || !known || !singleLine(id) || status.active || status.enabled || !!status.question;
  return <section className="cu-review" aria-label="待核对的电脑操作">
    <div role="alert">
      <strong>{action === 'fill' ? '上次填入的内容待核对' : action === 'click' ? '上次点击的结果待核对' : '上次操作的结果待核对'}</strong>
      <p>操作可能已经生效。请先到原应用检查{action === 'fill' ? '文本框的实际内容' : '操作结果'}，避免重复操作。</p>
      <p>清除提醒不会撤销或重做操作。电脑操作会保持关闭。</p>
    </div>
    <button type="button" disabled={disabled}
      onClick={event => { if (event.detail < 2) void send('acknowledge', {id}); }}>
      {pending === 'acknowledge' ? '正在清除提醒…' : '已人工核对，清除提醒'}
    </button>
  </section>;
}

function Controls({status:s, ready, pending, send}) {
  const locked = !ready || !!pending || !!s.review;
  return <>
    <div className="cu-row cu-enable">
      <div><strong>{s.enabled ? '电脑操作已开启' : '开启电脑操作'}</strong>
        <p>仅本次启动有效，重启后自动关闭。</p></div>
      <button type="button" aria-label="电脑操作" role="switch" aria-checked={s.enabled}
        disabled={!ready || (s.enabled ? pending === 'disable' : locked || !s.available || !s.eligible)}
        onClick={() => send(s.enabled ? 'disable' : 'enable')}><span/></button>
    </div>
    {!s.review && s.reason && <p className="cu-warning">{s.reason}</p>}
    <Model status={s}/>
    <div className="cu-explain">
      <p>开启后，工作项目的新对话仅提供电脑操作工具。关闭后，下一轮恢复常规工具。</p>
      <p>每次请求都需按应用授权。窗口内容会发送给上方模型，控件文字可能进入对话记录。{s.vision && '截图另行确认，OpenNova 仅在本次请求中临时保留。'}</p>
      <p>在支持的应用中，可以填入最多 256 个字符的单行文本，也可以点击按钮、复选框或单选按钮。填入会替换文本框的全部内容。</p>
      <p>每次输入和点击都需要单独确认。你可以从任一窗口停止操作。</p>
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
        <p>先打开 OpenNova Practice，并让练习窗口保持可见。最多输入 64 个字。可在对话中这样说</p>
        <blockquote>用电脑操作读取 OpenNova Practice 的窗口，填入「春天」并点击本地预览，再检查结果。</blockquote>
      </div>
    </>}
  </>;
}

function dialogVisible(node) {
  if (!node.isConnected || !node.open) return false;
  if (window.CSS?.supports?.('selector(:modal)') && !node.matches(':modal')) return false;
  // Only trust layout checks when the page has a measured viewport.
  const {clientWidth, clientHeight} = document.documentElement;
  if (!clientWidth || !clientHeight) return true;
  const box = node.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && box.left < clientWidth && box.top < clientHeight &&
    box.right > 0 && box.bottom > 0 && window.getComputedStyle(node).visibility === 'visible';
}

function Panel({api, state, stop, close, reopened, onDialogChange}) {
  const dialog = useRef(null);
  const titleId = React.useId();
  const {status:s, connection, error, refresh} = state;
  const ready = connection === 'ready';
  const title = s?.review ? '核对上次操作' : s?.question ? '确认电脑操作' : '电脑操作';
  useLayoutEffect(() => {
    const node = dialog.current;
    const release = () => {
      onDialogChange?.(false);
      if (node.open) node.close();
    };
    // Try only once per new question or explicit opening. A failed modal must
    // leave the inline controls accessible, even while status polls continue.
    let visible = false;
    try {
      node.showModal();
      visible = dialogVisible(node);
    } catch { /* Leave the page usable when the native dialog is unavailable. */ }
    if (!visible) {
      close('show_failed');
      return release;
    }
    // A native close or removal of [open] can bypass React's cancel handler.
    // Drop the stale open state without closing a later question.
    let active = true;
    const lost = () => {
      if (active && !dialogVisible(node)) {
        active = false;
        close('closed');
      }
    };
    const observer = new window.MutationObserver(lost);
    observer.observe(node, {attributeFilter:['open', 'hidden', 'style']});
    node.addEventListener('close', lost);
    node.querySelector('h2').focus({preventScroll:true});
    onDialogChange?.(true);
    if (s?.question) state.record?.(reopened ? 'reopened' : 'shown', s);
    return () => {
      active = false;
      observer.disconnect();
      node.removeEventListener('close', lost);
      release();
    };
  }, []);
  return createPortal(
    <dialog ref={dialog} className="cu-dialog" aria-labelledby={titleId}
      onCancel={e => { e.preventDefault(); close(); }}
      onKeyDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
      onClick={e => { if (e.target === e.currentTarget && !s?.question) close(); }}>
      <div className="cu-sheet">
        <div className="cu-heading">
          <span className="cu-emblem" data-ask={!!(s?.question || s?.review)}><Icon name={s?.question || s?.review ? 'shield' : 'computer'} width={19} height={19}/></span>
          <h2 tabIndex={-1} id={titleId}>{title}</h2>
          {stop}
          <button className="cu-close" type="button" aria-label="收起电脑操作" onClick={() => close()}><Icon name="close"/></button>
        </div>
        <div className="cu-body">
          {connection === 'lost' && <div className="cu-warning" role="alert">
            连接中断，暂时无法确认操作状态。请检查本机服务。
            <button type="button" onClick={refresh}>重新连接</button></div>}
          {connection === 'loading' && <p role="status">正在核对电脑操作状态…</p>}
          {error && <p className="cu-warning" role="alert">{error}</p>}
          {s?.review && <Review {...state} ready={ready}/>}
          {ready && !s?.question && !s?.review && s?.notice && <p className="cu-notice" role="status">{s.notice}</p>}
          {s?.question ? <Approval {...state} ready={ready}/> : s && <Controls {...state} ready={ready}/>}
          {ready && !s?.review && !state.pending && s?.enabled && s.runId && s.previewId &&
            <Preview key={JSON.stringify([s.instanceId,s.runId,s.previewId])} api={api} runId={s.runId} previewId={s.previewId}/>}
        </div>
      </div>
    </dialog>, document.body);
}

export function ComputerUse({api, state, onDialogChange}) {
  return state ? <ComputerToolbar api={api} state={state} onDialogChange={onDialogChange}/> :
    <StandaloneComputerUse api={api} onDialogChange={onDialogChange}/>;
}

function StandaloneComputerUse({api, onDialogChange}) {
  const state = useComputerUse(api);
  return <ComputerToolbar api={api} state={state} onDialogChange={onDialogChange}/>;
}

function ComputerToolbar({api, state, onDialogChange}) {
  const {status:s, connection, pending, send} = state;
  const [panel, setPanel] = useState({settings:false, dismissed:'', manual:'', attempt:0});
  const lost = connection === 'lost';
  const running = !!(s?.active || s?.question);
  function showSettings() { setPanel(current => ({...current, settings:true})); }
  useEffect(() => { if (state.error) showSettings(); }, [state.error]);
  const noticeKey = s?.review ? JSON.stringify(['review', s.instanceId, s.review.id]) :
    s?.question ? JSON.stringify(['question', s.instanceId, s.runId, s.question.questionId]) : '';
  // Dismissal is local. Only a fresh server status can clear a review or approval.
  const open = panel.settings || !!(noticeKey && noticeKey !== panel.dismissed);
  function show() {
    // Force a fresh element even if the trigger beats the browser's close event.
    setPanel(current => ({settings:!noticeKey, dismissed:'', manual:noticeKey, attempt:current.attempt + 1}));
  }
  function close(event = 'dismissed') {
    setPanel(current => current.attempt === panel.attempt
      ? {...current, settings:false, dismissed:noticeKey} : current);
    if (s?.question) state.record?.(event, s);
  }
  const tone = s?.review ? 'review' : lost ? 'lost' : s?.question ? 'ask' : s?.active ? 'active' : s?.enabled ? 'enabled' : 'off';
  const label = {review:'待核对', lost:'连接中断', ask:'待确认', active:'操作中', enabled:'电脑操作', off:'电脑操作'}[tone];
  const title = tone === 'off' ? '电脑操作' : tone === 'enabled' ? '电脑操作 · 已开启' : '电脑操作 · '+label;
  const stop = (running || lost || (s?.enabled && !!pending)) && <button type="button" className="cu-stop" aria-label="停止电脑操作"
    disabled={pending === 'stop'} onClick={() => { if (lost) showSettings(); void send('stop'); }}><Icon name="stop" width={13} height={13}/>停止</button>;
  return <div className="cu-toolbar">
    <button type="button" className="cu-trigger" data-tone={tone} onClick={show}
      aria-haspopup="dialog" aria-expanded={open} aria-label={title} title={title}>
      <Icon name="computer" width={15} height={15}/><span>{label}</span>
      {s?.question && <ApprovalCountdown question={s.question}/>}
    </button>
    {stop}
    {state.duplicate && connection === 'ready' && !open && !noticeKey && createPortal(
      <div className="cu-confirmed" role="status">
        {state.duplicate.decision === 'allow' ? '这一步已获允许，无需重复确认。' : '这一步已被拒绝，无需重复确认。'}
      </div>, document.body)}
    {open && <Panel key={noticeKey+':'+panel.attempt} reopened={noticeKey === panel.manual}
      api={api} state={state} stop={stop} close={close} onDialogChange={onDialogChange}/>}
  </div>;
}
