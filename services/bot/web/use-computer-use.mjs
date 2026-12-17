import {useCallback, useEffect, useRef, useState} from 'react';

function approvalDetails({question:q, app, provider, model, vision}) {
  return JSON.stringify([app, provider, model, vision, q.kind, q.app, q.summary, q.expiresAt, q.target]);
}

// Only a wake-up signal crosses windows. Each window fetches its own authenticated state.
export function useComputerUse(api, surface) {
  const [status, setStatus] = useState(null);
  const [connection, setConnection] = useState('loading');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [duplicate, setDuplicate] = useState(null);
  useEffect(() => {
    if (!duplicate) return;
    const timer = setTimeout(() => setDuplicate(null), 3500);
    return () => clearTimeout(timer);
  }, [duplicate]);
  const commands = useRef(null);
  const record = useCallback((event, observed) => commands.current?.record(event, observed), []);

  useEffect(() => {
    let disposed = false, reading = false, ready = false, readId = 0, commandId = 0, busy = '', channel, last;
    const current = () => !disposed && !document.hidden;
    let lastEvent;
    function record(event, observed) {
      const questionId = observed?.question?.questionId;
      if (!surface || disposed || !questionId || last?.question?.questionId !== questionId ||
          last.runId !== observed.runId || last.instanceId !== observed.instanceId || lastEvent === event) return;
      // Diagnostics are independent of decisions and polling. Never forward
      // the prompt, app, window, URL or any of its contents.
      lastEvent = event;
      try {
        void api.call('computer-use', {action:'diagnostic', surface, event, runId:last.runId, questionId}, false)
          .catch(() => {});
      } catch { /* A failed diagnostic must not block a decision. */ }
    }
    function update(next) {
      if (typeof next?.enabled !== 'boolean' || typeof next.active !== 'boolean' ||
          !Number.isSafeInteger(next.revision)) throw Error('invalid_status');
      if (last && last.instanceId !== next.instanceId) {
        // A restarted service can start its revision count over. Never apply an
        // outstanding command response from the previous service to this one.
        ++commandId;
        busy = '';
        setPending('');
        setError('');
      } else if (next.revision < last?.revision) {
        return;
      } else if (next.question && last?.question && next.runId === last.runId &&
          next.question.questionId === last.question.questionId &&
          (last.questionChanged || approvalDetails(next) !== approvalDetails(last))) {
        next = {...next, questionChanged:true};
      }
      if (next.instanceId !== last?.instanceId || next.question || next.review || !next.enabled ||
          (next.active && next.runId !== last?.runId)) setDuplicate(null);
      const changed = next.question?.questionId !== last?.question?.questionId || next.runId !== last?.runId ||
          next.instanceId !== last?.instanceId;
      last = next;
      if (changed) {
        lastEvent = undefined;
        if (next.question) record('received', next);
      }
      ready = true;
      setStatus(next);
      setConnection('ready');
    }
    async function refresh() {
      if (!current() || reading) return;
      const ticket = ++readId;
      reading = true;
      try {
        const next = await api.call('computer-use', {action:'status'});
        if (current() && ticket === readId) update(next);
      } catch {
        if (current() && ticket === readId) {
          ready = false;
          setConnection('lost');
        }
      } finally {
        if (ticket === readId) reading = false;
      }
    }
    function invalidateRead() {
      ++readId;
      reading = false;
    }
    function resync() {
      invalidateRead();
      ready = false;
      setConnection('loading');
      if (current()) void refresh();
    }
    async function send(action, fields = {}) {
      // Do not queue safety controls behind a slow system prompt or answer.
      const interrupt = ['stop', 'disable', 'revoke'].includes(action);
      if (!current() || (!ready && !interrupt) || (busy && (!interrupt || busy === action))) return;
      if (action === 'answer' && (last?.runId !== fields.runId || last?.question?.questionId !== fields.questionId ||
          (fields.decision === 'allow' && (last.questionChanged || last.review)))) return;
      if (action === 'acknowledge' && last?.review?.id !== fields.id) return;
      const ticket = ++commandId;
      busy = action;
      setPending(action);
      setError('');
      setDuplicate(null);
      try {
        // A session refresh may reconnect to a different service. Refresh status
        // separately and never automatically resubmit a decision or command.
        const next = await api.call('computer-use', {action, ...fields}, false);
        if (disposed || ticket !== commandId) return;
        invalidateRead();
        if (current()) {
          if (next?.instanceId !== last?.instanceId || next?.revision < last?.revision) resync();
          else update(next);
        }
      } catch (e) {
        if (disposed || ticket !== commandId) return;
        invalidateRead();
        ready = false;
        setConnection(!e?.code || e.code === 'network' ? 'lost' : 'loading');
        const accepted = action === 'answer' && e?.code === 'computer_expired' ? e.acceptedDecision : null;
        if (accepted && accepted === fields.decision) {
          setDuplicate({decision:accepted});
        } else setError(accepted === 'allow' ? '上一条确认已获允许，本次拒绝未生效。如需中止，请立即停止电脑操作。' :
          accepted === 'deny' ? '上一条确认已被拒绝，本次允许未生效。' :
          action === 'answer' && e?.code === 'computer_expired' ? '上一条确认已失效，请查看最新状态。' :
          action === 'stop' ? '停止结果未确认，请核对状态并重试。' :
          action === 'answer' ? '未能确认这次决定，请核对最新请求。' :
          action === 'acknowledge' ? '未能确认提醒是否清除，请核对最新状态。' : '操作未确认，请查看当前状态后重试。');
        void refresh();
      } finally {
        if (!disposed && ticket === commandId) {
          busy = '';
          setPending('');
          try { channel?.postMessage('refresh'); } catch { /* Other windows still poll. */ }
        }
      }
    }
    function onVisibility() {
      if (last?.question) record(document.hidden ? 'hidden' : 'visible', last);
      resync();
    }
    commands.current = {send, refresh, record};
    try {
      if (window.BroadcastChannel) {
        channel = new window.BroadcastChannel('opennova.computer-use');
        channel.onmessage = event => { if (!disposed && event.data === 'refresh') resync(); };
      }
    } catch { /* Polling also works in a restricted web view. */ }
    document.addEventListener('visibilitychange', onVisibility);
    const timer = setInterval(refresh, 1500);
    void refresh();
    return () => {
      disposed = true;
      commands.current = null;
      clearInterval(timer);
      channel?.close();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [api, surface]);

  return {status, connection, pending, error, duplicate, record,
    send:(...args) => commands.current?.send(...args),
    refresh:() => commands.current?.refresh()};
}
