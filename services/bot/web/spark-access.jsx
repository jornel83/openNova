import React, {useEffect, useRef, useState} from 'react';
import {sparkErrors} from '../spark-messages.mjs';
import {api} from './workbench-data.mjs';
import {Icon} from './icons.jsx';
import './spark-access.css';

const models = {
  'minimax-h3-image':'H3 Image',
  'minimax-h3-veda':'H3 Veda',
  'ace-music-v1-flash':'ACE Music',
};
const limits = {
  daily:['每日用量（份）', 1, 1000, 5],
  active:['同时排队和运行（项）', 1, 16, 1],
  storageMiB:['上传存储（MiB）', 32, 2048, 256],
  uploadMiBPerMinute:['每分钟上传（MiB）', 1, 1024, 60],
};
const day = 86400;
const maxMembers = 24;
const now = () => Math.floor(Date.now()/1000);
const names = account => account.models.map(id => models[id]).join('、');
const shortId = value => value.id.slice(-8);
const validLabel = label => label.trim() && [...label.trim()].length <= 40 && !/[\p{C}\p{Z}]/u.test(label.trim().replaceAll(' ',''));
const charges = '每日 00:00 UTC 重置。每接收一个任务扣 1 份，多张图片按张数计，取消或失败不退还。';
const unlimited = '每日用量不限，仅统计已接收的任务，多张图片按张数计。';
const betaLimits = '视频和音乐时长由模型决定。';
const funnelLimits = '邀请码用户每天最多生成 1 条 4 秒视频，音乐每首最长 60 秒。';
const codeGrant = action => action === 'inviteCode' || action === 'addCode';
const validExpiry = seconds => Number.isSafeInteger(seconds) && seconds > now() && seconds <= now()+366*day;

export function sparkMessage(cause, fallback) {
  return Object.hasOwn(sparkErrors, cause?.code) ? sparkErrors[cause.code] : fallback;
}

function localTime(seconds) {
  const date = new Date(seconds*1000);
  return new Date(date.getTime() - date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}

function Expiry({seconds}) {
  const expired = seconds <= now();
  return <span className={expired ? 'ws-error' : 'ws-hint'}>
    {expired ? '已到期' : '到期'} · {localTime(seconds).replace('T',' ')}
  </span>;
}

export function SparkUsage({account, guest}) {
  const {quota, usage} = account;
  return <section className="sa-usage" aria-label={guest ? '我的受邀配额' : '用户配额'}>
    {guest && <div className="sa-line"><strong>受邀用户 · 我的配额</strong><Expiry seconds={account.expiresAt} /></div>}
    <div className="sa-metrics">
      {[['daily','今日已用'],['active','排队与运行'],['storageMiB','上传存储 · MiB']].map(([key, label]) =>
        <div key={key} className="sa-metric">
          <span>{label}</span>
          <strong className={quota[key] !== null && usage[key] >= quota[key] ? 'sa-full' : ''}>{usage[key]} / {quota[key] ?? '不限'}</strong>
        </div>)}
    </div>
    <p className="ws-hint">每分钟可上传 {quota.uploadMiBPerMinute} MiB。{quota.daily === null ? unlimited : charges}</p>
    {account.channel === 'funnel' && <p className="ws-hint">{account.beta ? betaLimits : funnelLimits}</p>}
    {guest && <p className="ws-hint">各设备共用配额。仅可访问自己的任务，Spark 上的结果保留 7 天。再次测试连接可刷新用量。</p>}
  </section>;
}

function BatchForm({available, remaining, allAvailable, submit, cancel}) {
  const [count, setCount] = useState('1');
  const [until, setUntil] = useState(() => localTime(now()+7*day));
  const quantity = Number(count);
  const expiresAt = Date.parse(until)/1000;
  const issue = !allAvailable ? '部分本地模型不可用，请返回列表使用自定义邀请。'
    : !Number.isSafeInteger(quantity) || quantity < 1 || quantity > remaining
    ? '请输入 1～'+remaining+' 之间的整数。'
    : !validExpiry(expiresAt) ? '到期时间须在未来 366 天内。' : '';
  return <div className="sa-form">
    <p>本次可创建 1～{remaining} 个。每个邀请码对应一位独立用户，可激活一台设备。邀请码和访问权限同时到期。</p>
    <div className="sa-batch-fields">
      <label className="ws-field">数量
        <input type="number" min="1" max={remaining} step="1" value={count} onChange={e => setCount(e.target.value)} />
      </label>
      <label className="ws-field">到期时间（本地时间）
        <input type="datetime-local" min={localTime(now()+60)} max={localTime(now()+366*day)}
          value={until} onChange={e => setUntil(e.target.value)} />
      </label>
    </div>
    <div className="sa-receipt">
      <strong>全部本地 Spark 模型 · 每日用量不限</strong>
      <span>{available.map(id => models[id]).join('、')}</span>
      <p className="ws-hint">每人排队和运行合计 1 项，上传存储 256 MiB，每分钟可上传 60 MiB。{betaLimits}</p>
      <p className="ws-hint">创建后可单独调整权限和配额，或撤销访问。</p>
    </div>
    {available.includes('minimax-h3-image') && <p className="ws-hint">向第三方提供 H3 Image 生成服务前需取得单独书面授权。</p>}
    {issue && <p className="ws-error" role="alert">{issue}</p>}
    <div className="ws-actions">
      <button type="button" className="ws-button" onClick={cancel}>取消</button>
      <button type="button" className="ws-button ws-primary" disabled={!!issue}
        onClick={() => submit({action:'batchCodes',count:quantity,expiresAt})}>生成邀请码</button>
    </div>
  </div>;
}

function BatchIssued({inviteCodes, expiresAt, done}) {
  const [visible, setVisible] = useState(null);
  const [feedback, setFeedback] = useState('');
  async function copy(item) {
    try {
      await window.navigator.clipboard.writeText(item ? item.inviteCode : inviteCodes.map(code => code.inviteCode).join('\n'));
      setFeedback('已复制'+(item ? '「'+item.label+'」的邀请码' : '全部邀请码，每行一个')+'。交付后请清除剪贴板。');
    } catch {
      setFeedback('无法访问剪贴板，请点击「显示」后手动复制。');
    }
  }
  return <div className="sa-issued">
    <div className="sa-line"><strong>已生成 {inviteCodes.length} 个邀请码</strong><Expiry seconds={expiresAt} /></div>
    <p>邀请码仅本次可查看。请分别通过安全渠道交给受邀人，每个码只能使用一次。遗失后请撤销对应用户并重新生成。</p>
    <p className="ws-hint">受邀人打开「设置 → 媒体生成 → Spark → 使用邀请码」即可激活。</p>
    <div className="sa-line">
      <button type="button" className="ws-button ws-primary" onClick={() => copy()}>复制全部邀请码</button>
      <button type="button" className="ws-button" onClick={done}>完成并关闭</button>
    </div>
    {feedback && <p className="ws-hint" role="status">{feedback}</p>}
    <div className="sa-codes">
      {inviteCodes.map(item => <div className="sa-device" key={item.id}>
        <div className="sa-line">
          <strong>{item.label}</strong>
          <div className="ws-actions">
            <button type="button" className="ws-link" aria-expanded={visible === item.id}
              aria-label={(visible === item.id ? '隐藏' : '显示')+'邀请码 '+item.label}
              onClick={() => setVisible(visible === item.id ? null : item.id)}>{visible === item.id ? '隐藏' : '显示'}</button>
            <button type="button" className="ws-button" aria-label={'复制邀请码 '+item.label} onClick={() => copy(item)}>复制</button>
          </div>
        </div>
        {visible === item.id && <label className="ws-field">
          <input aria-label={'一次性邀请码 '+item.label} readOnly autoComplete="off" spellCheck={false}
            value={item.inviteCode} onFocus={e => e.target.select()} />
        </label>}
      </div>)}
    </div>
  </div>;
}

function GrantForm({action, member, available, submit, cancel}) {
  const inviting = action === 'invite' || action === 'inviteCode';
  const deviceOnly = action === 'addDevice' || action === 'addCode';
  const funnel = codeGrant(action) || member?.channel === 'funnel';
  const [label, setLabel] = useState('');
  const [login, setLogin] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('');
  const [allowed, setAllowed] = useState(() => member?.models.filter(id => available.includes(id)) || []);
  const unavailable = member?.models.some(id => !available.includes(id));
  const [until, setUntil] = useState(() => localTime(member?.expiresAt || now()+7*day));
  const [fields, setFields] = useState(() => member?.quota || Object.fromEntries(Object.entries(limits).map(([k,v]) => [k,v[3]])));
  const [network, setNetwork] = useState(false);
  const [licensed, setLicensed] = useState(false);
  const noDailyLimit = member?.beta && fields.daily === null;
  const quota = Object.fromEntries(Object.entries(fields).map(([k,v]) => [k, k === 'daily' && noDailyLimit ? null : Number(v)]));
  const expiresAt = member && localTime(member.expiresAt) === until ? member.expiresAt : Date.parse(until)/1000;
  const badQuota = Object.entries(limits).find(([k,[,min,max]]) =>
    quota[k] !== null && (!Number.isSafeInteger(quota[k]) || quota[k] < min || quota[k] > max));
  const badLogin = login.trim().length > 254 || !/^[!-?A-~]+@[!-?A-~]+$/.test(login.trim());
  const issue = inviting && !validLabel(label) ? '请填写 1～40 字的用户备注。'
    : inviting && badLogin ? (funnel ? '请填写受邀人的邮箱。' : '请填写对方的 Tailscale 登录邮箱。')
    : action !== 'update' && !validLabel(deviceLabel) ? '请填写 1～40 字的设备名称。'
    : deviceOnly && unavailable ? '原授权包含不可用模型，请先修改权限。'
    : !allowed.length ? '请至少选择一个已获授权的模型。'
    : !validExpiry(expiresAt) ? '到期时间须在未来 366 天内。'
    : badQuota ? badQuota[1][0]+'须为 '+badQuota[1][1]+'～'+badQuota[1][2]+' 的整数。'
    : '';
  const valid = network && licensed && !issue;
  function save() {
    if (!valid) return;
    const grant = {models:allowed, expiresAt, quota};
    const device = {deviceLabel:deviceLabel.trim()};
    submit({action, confirmed:true, ...(inviting ? {label:label.trim(), login:login.trim()} : {}),
      ...(deviceOnly ? {} : grant), ...(action === 'update' ? {} : device)});
  }
  return <div className="sa-form">
    {codeGrant(action) && <p className="ws-hint">{inviting && '无需安装 Tailscale。邮箱仅用于关联配额，系统不会发信或核验邮箱归属。'}
      {member?.beta ? '邀请码在首次使用或账号到期时失效。' : '邀请码在首次使用、签发 24 小时后或账号到期时失效，以最早者为准。'}</p>}
    {inviting && <label className="ws-field">用户备注
      <input value={label} autoComplete="off" placeholder="便于区分不同用户" onChange={e => setLabel(e.target.value)} />
    </label>}
    {inviting && <label className="ws-field">{funnel ? '受邀人邮箱' : 'Tailscale 登录邮箱'}
      <input type="email" value={login} autoComplete="off" spellCheck={false} maxLength={254}
        placeholder={funnel ? '为同一人续邀时请使用相同邮箱' : '使用此账号接受设备共享'}
        onChange={e => { setLogin(e.target.value); setNetwork(false); setLicensed(false); }} />
    </label>}
    {action !== 'update' && <label className="ws-field">设备名称
      <input value={deviceLabel} autoComplete="off" placeholder="例如，工作电脑" onChange={e => setDeviceLabel(e.target.value)} />
    </label>}
    {deviceOnly ? <p className="ws-hint">新设备沿用 {member.label} 的权限和配额。可用模型为 {names(member)}。<Expiry seconds={member.expiresAt} /></p>
      : <>
        <fieldset className="sa-options"><legend>授权模型</legend>
          <div>{available.map(id => <label className="ws-check" key={id}>
            <input type="checkbox" checked={allowed.includes(id)} onChange={e => {
              setAllowed(e.target.checked ? [...allowed,id] : allowed.filter(item => item !== id));
              setLicensed(false);
            }} />{models[id]}
          </label>)}</div>
          {allowed.includes('minimax-h3-image') && <p className="ws-hint">向第三方提供 H3 Image 生成服务前需取得单独书面授权。</p>}
          {unavailable && <p className="ws-hint">保存时会移除这台 Spark 已不再提供的模型权限。</p>}
          {member?.models.some(id => !allowed.includes(id)) &&
            <p className="ws-hint">取消模型权限后，受邀用户将无法取回该模型的历史结果。请先确认文件已保存。</p>}
        </fieldset>
        {member?.beta && <label className="ws-check"><input type="checkbox" checked={noDailyLimit}
          onChange={e => setFields({...fields,daily:e.target.checked ? null : member.quota.daily ?? limits.daily[3]})} />
          每日用量不限</label>}
        <div className="sa-grid">
          {Object.entries(limits).map(([key,[title,min,max]]) => !(key === 'daily' && noDailyLimit) && <label className="ws-field" key={key}>{title}
            <input type="number" min={min} max={max} step="1" value={fields[key]}
              onChange={e => setFields({...fields,[key]:e.target.value})} />
          </label>)}
        </div>
        <p className="ws-hint">{noDailyLimit ? unlimited : charges}{funnel && (member?.beta ? betaLimits : funnelLimits)}</p>
        <label className="ws-field">到期时间（本地时间）
          <input type="datetime-local" max={localTime(now()+366*day)} value={until} onChange={e => setUntil(e.target.value)} />
        </label>
      </>}
    <div className="sa-checks">
      <label className="ws-check"><input type="checkbox" checked={network} onChange={e => setNetwork(e.target.checked)} />
        {funnel ? '已核实受邀人身份，并已告知素材将上传至这台 Spark 处理' : '已核实此账号仅能访问 Spark 的 TCP 9443 端口'}</label>
      <label className="ws-check"><input type="checkbox" checked={licensed} onChange={e => setLicensed(e.target.checked)} />
        已核实所选模型允许向此人提供生成服务</label>
    </div>
    {issue && <p className="ws-hint" aria-live="polite">{issue}</p>}
    <div className="ws-actions">
      <button type="button" className="ws-button" onClick={cancel}>取消</button>
      <button type="button" className="ws-button ws-primary" disabled={!valid} onClick={save}>
        {action === 'update' ? '保存权限与配额' : funnel ? '签发邀请码' : '签发设备令牌'}</button>
    </div>
  </div>;
}

function Issued({token, inviteCode, endpoint, label, device, beta, done}) {
  const [visible, setVisible] = useState(false);
  const [feedback, setFeedback] = useState('');
  const kind = inviteCode ? '邀请码' : '令牌';
  async function copy() {
    try {
      await window.navigator.clipboard.writeText(inviteCode || token);
      setFeedback(kind+'已复制。交付后请清除剪贴板。');
    } catch {
      setFeedback('无法访问剪贴板，请显示'+kind+'后手动复制。');
    }
  }
  return <div className="sa-issued">
    <strong>{label} · {device}</strong>
    <p>{kind}仅本次可查看。请通过安全渠道交给本人，关闭后如有遗失，须撤销该设备并重新签发。</p>
    {inviteCode
      ? <p className="ws-hint">持码人可激活一台设备。请在{!beta && ' 24 小时内且'}账号到期前打开「设置 → 媒体生成 → Spark → 使用邀请码」激活。</p>
      : <p className="ws-hint">私网地址 <code>{endpoint}</code></p>}
    {visible && <label className="ws-field">{inviteCode ? '一次性邀请码' : '新设备令牌'}
      <input readOnly autoComplete="off" spellCheck={false} value={inviteCode || token} onFocus={e => e.target.select()} />
    </label>}
    <div className="sa-line">
      <button type="button" className="ws-link" onClick={() => setVisible(!visible)}>{visible ? '隐藏' : '显示'}{kind}</button>
      <div className="ws-actions">
        <button type="button" className="ws-button" onClick={copy}>复制{kind}</button>
        <button type="button" className="ws-button ws-primary" onClick={done}>完成并关闭</button>
      </div>
    </div>
    {feedback && <p className="ws-hint" role="status">{feedback}</p>}
  </div>;
}

function Member({member, edit, submit}) {
  const [revoke, setRevoke] = useState(null);
  const active = member.expiresAt > now();
  const last = member.devices.length === 1;
  const funnel = member.channel === 'funnel';
  return <div className="sa-member">
    <div className="sa-line"><strong>{names(member)}</strong><Expiry seconds={member.expiresAt} /></div>
    <SparkUsage account={member} />
    {revoke ? <div className="sa-revoke" role="group" aria-label="撤销确认">
      <strong>{revoke.id ? '撤销设备「'+revoke.label+'」的'+(revoke.pending ? '邀请码' : '令牌')+'？' : '撤销「'+member.label+'」的全部访问权限？'}</strong>
      <p>{revoke.id && last && '这是最后一台设备，账号将一并移除。'}关联的排队任务将取消，正在运行的任务会继续执行。
        {(!revoke.id || last) && !funnel && '请同时在 Tailscale 撤销该用户的共享。'}</p>
      <div className="ws-actions">
        <button type="button" className="ws-button" onClick={() => setRevoke(null)}>取消</button>
        <button type="button" className="ws-button ws-danger-button"
          onClick={() => submit(revoke.id ? {action:'revokeDevice',deviceId:revoke.id} : {action:'revoke'})}>确认撤销</button>
      </div>
    </div> : <>
      <div className="sa-line">
        <strong>{funnel ? '邀请码设备' : '设备令牌'} · {member.devices.length} / 8</strong>
        {active && <button type="button" className="ws-button ws-edit" disabled={member.devices.length >= 8}
          onClick={() => edit(funnel ? 'addCode' : 'addDevice')}>添加设备</button>}
      </div>
      {member.devices.map(device => <div className="sa-device sa-line" key={device.id}>
        <span>{device.label} <code>{shortId(device)}</code>
          {funnel && <small className="sa-device-status">{!device.pending ? '已激活' :
            !active || device.codeExpiresAt <= now() ? '邀请码已失效' :
              '待激活 · '+localTime(Math.min(member.expiresAt,device.codeExpiresAt)).replace('T',' ')+' 前有效'}</small>}</span>
        <button type="button" className="ws-remove" aria-label={'撤销设备 '+device.label+' '+shortId(device)}
          onClick={() => setRevoke(device)}>{device.pending ? '撤销邀请码' : '撤销令牌'}</button>
      </div>)}
      {!active && <p className="ws-hint">访问已过期。需要恢复时，请先撤销该用户再重新邀请。</p>}
      <div className="sa-line">
        <button type="button" className="ws-button ws-danger-button" onClick={() => setRevoke({})}>撤销用户访问</button>
        {active && <button type="button" className="ws-button ws-primary" onClick={() => edit('update')}>修改权限与配额</button>}
      </div>
    </>}
  </div>;
}

const titles = {list:'受邀用户', batchCodes:'批量创建邀请码', issuedBatch:'内测邀请码已签发',
  invite:'邀请用户', inviteCode:'创建邀请码', detail:'管理用户', update:'修改权限与配额',
  addDevice:'添加设备', addCode:'为新设备创建邀请码', issued:'设备令牌已签发', issuedCode:'邀请码已签发'};
const success = {update:'权限与配额已更新。', revoke:'用户已撤销，请同步移除 Tailscale 设备共享。', revokeDevice:'设备令牌已撤销。'};

export function SparkAccess({binding, available, endpoint, disabled, onBusy}) {
  const [members, setMembers] = useState([]);
  const [page, setPage] = useState('');
  const [member, setMember] = useState(null);
  const [issued, setIssued] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const remaining = Math.max(0,maxMembers-members.length);
  const allAvailable = Object.keys(models).every(id => available.includes(id));
  const busy = useRef(false);
  const heading = useRef(null);
  useEffect(() => {
    if (page) heading.current?.focus();
  }, [page]);

  function open(next, target = null) {
    setError('');
    setNotice('');
    setPage(next);
    setMember(target);
  }
  async function send(input) {
    if (busy.current || disabled) return;
    busy.current = true;
    setPending(true);
    onBusy(true);
    setError('');
    setNotice('');
    const {action} = input;
    const withMember = !['list','invite','inviteCode','batchCodes'].includes(action);
    try {
      const result = await api.call('spark-access', {binding, ...input,
        ...(withMember ? {id:member.id,revision:member.revision} : {})});
      setMembers(result.members);
      if (action === 'batchCodes') {
        setIssued({inviteCodes:result.inviteCodes,expiresAt:input.expiresAt});
        open('issuedBatch');
      } else if (action === 'invite' || action === 'addDevice' || codeGrant(action)) {
        setIssued({token:result.token, inviteCode:result.inviteCode, label:input.label || member.label, device:input.deviceLabel, beta:member?.beta});
        open(codeGrant(action) ? 'issuedCode' : 'issued');
      } else {
        const current = withMember && result.members.find(item => item.id === member.id);
        open(current ? 'detail' : 'list', current || null);
        if (member?.channel === 'funnel' && action.startsWith('revoke')) {
          setNotice(current ? '该设备的访问已撤销。' : '用户及其邀请码均已撤销。');
        } else {
          setNotice(action === 'revokeDevice' && !current ? success.revoke : success[action] || '');
        }
      }
    } catch (cause) {
      // The server may have accepted a write. Require a new list before another action.
      open('list');
      setMembers([]);
      setError(sparkMessage(cause, '无法核对受邀权限，请刷新列表。'));
    } finally {
      busy.current = false;
      setPending(false);
      onBusy(false);
    }
  }
  const list = () => send({action:'list'});
  const done = () => { setIssued(null); open('list'); };
  if (!page) return <div className="sa-launch sa-line">
    <strong><Icon name="shield" />机主权限</strong>
    <button type="button" className="ws-button" disabled={disabled || pending} onClick={list}>
      {pending ? '正在读取…' : '管理受邀用户'}
    </button>
  </div>;

  return <fieldset className="sa-panel" aria-label="受邀访问" disabled={disabled || pending} aria-busy={pending}>
    <div className="sa-line">
      <strong tabIndex={-1} ref={heading} className="sa-title"><Icon name="shield" />{titles[page]}
        {page === 'list' && !error && <span>{members.length} / {maxMembers}</span>}</strong>
      {page === 'list' ? <div className="ws-actions">
        <button type="button" className="ws-link" onClick={list}>刷新列表</button>
        <button type="button" className="ws-link" onClick={() => open('')}>收起</button>
      </div> : page === 'detail' && <button type="button" className="ws-link" onClick={() => open('list')}>返回列表</button>}
    </div>
    {pending && <p className="ws-hint" role="status">正在核对受邀权限…</p>}
    {error && <p className="ws-error" role="alert">{error}</p>}
    {notice && <p className="ws-success" role="status">{notice}</p>}
    {page === 'list' && !error && <>
      <div className="sa-line sa-beta">
        <div>
          <strong>内测邀请 · 还可创建 {remaining} 个</strong>
          <p className="ws-hint">{remaining === 0 ? '名额已满，撤销受邀用户后可释放名额。'
            : !allAvailable ? '部分本地模型不可用，请使用自定义邀请。'
            : '全部本地模型，每日用量不限。受邀人只需安装 OpenNova。'}</p>
        </div>
        <button type="button" className="ws-button ws-primary" disabled={!remaining || !allAvailable}
          onClick={() => open('batchCodes')}><Icon name="plus" />批量创建邀请码</button>
      </div>
      <div className="sa-choices">
        <div>
          <strong>自定义公网邀请</strong>
          <p className="ws-hint">按邮箱为单个用户设置模型和配额，邀请码最长 24 小时有效。</p>
          <button type="button" className="ws-button" disabled={!remaining}
            onClick={() => open('inviteCode')}><Icon name="plus" />创建邀请码</button>
        </div>
        <div>
          <strong>Tailscale 私网</strong>
          <p className="ws-hint">仅共享 Spark 的 TCP 9443。确认 SSH 和 443 均不可达后签发令牌。</p>
          <button type="button" className="ws-button" disabled={!remaining}
            onClick={() => open('invite')}><Icon name="plus" />邀请用户</button>
        </div>
      </div>
      {!members.length && <p className="ws-hint">暂无受邀用户。</p>}
      {members.map(item => <button key={item.id} type="button" className="sa-row" onClick={() => open('detail',item)}
        aria-label={'管理 '+item.label+' '+shortId(item)}>
        <span><strong>{item.label}</strong> <code>{shortId(item)}</code></span>
        <Expiry seconds={item.expiresAt} />
        <span>{item.beta ? '内测邀请码' : item.channel === 'funnel' ? '邀请码' : '私网'} · {names(item)} · {item.devices.length} 台设备
          {item.beta && item.expiresAt > now() && item.devices.length === 1 && (item.devices[0].pending ? '待激活' : '已激活')}
          {' · 今日已用 '}{item.usage.daily}{item.quota.daily === null ? ' 份 · 不限量' : ' / '+item.quota.daily+' 份'}</span>
        <Icon name="chevron" />
      </button>)}
    </>}
    {member && <div>{member.label} <code>{shortId(member)}</code></div>}
    {page === 'batchCodes' && <BatchForm available={available} remaining={remaining} allAvailable={allAvailable}
      submit={send} cancel={() => open('list')} />}
    {page === 'detail' && <Member key={member.revision} member={member} edit={next => open(next, member)} submit={send} />}
    {['invite','update','addDevice','inviteCode','addCode'].includes(page) && <GrantForm action={page} member={member} available={available} submit={send}
      cancel={() => open(member ? 'detail' : 'list',member)} />}
    {issued && (page === 'issuedBatch' ? <BatchIssued {...issued} done={done} /> : <Issued {...issued} endpoint={endpoint} done={done} />)}
  </fieldset>;
}
