import {useEffect, useRef, useState} from 'react';

// Only a wake-up signal crosses windows. Each window fetches its own authenticated state.
export function useComputerUse(api) {
  const [status, setStatus] = useState(null);
  const [connection, setConnection] = useState('loading');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const commands = useRef(null);

  useEffect(() => {
    let disposed = false, reading = false, readId = 0, commandId = 0, busy = '', channel, revision;
    const current = () => !disposed && !document.hidden;
    function update(next) {
      if (typeof next?.enabled !== 'boolean' || typeof next.active !== 'boolean') throw Error('invalid_status');
      revision = next.revision;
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
        if (current() && ticket === readId) setConnection('lost');
      } finally {
        if (ticket === readId) reading = false;
      }
    }
    function invalidateRead() {
      ++readId;
      reading = false;
    }
    async function send(action, fields = {}) {
      // Do not queue safety controls behind a slow system prompt or answer.
      const interrupt = ['stop', 'disable', 'revoke'].includes(action);
      if (!current() || (busy && (!interrupt || busy === action))) return;
      const ticket = ++commandId;
      busy = action;
      setPending(action);
      setError('');
      try {
        const next = await api.call('computer-use', {action, ...fields});
        if (disposed || ticket !== commandId) return;
        invalidateRead();
        // A poll may already have observed a newer transition in the other window.
        if (current()) {
          if (next?.revision < revision) void refresh();
          else update(next);
        }
        channel?.postMessage('refresh');
      } catch (e) {
        if (disposed || ticket !== commandId) return;
        invalidateRead();
        setConnection(!e.code || e.code === 'network' ? 'lost' : 'loading');
        setError(action === 'stop' ? '停止结果未确认，请核对状态并重试。' :
          action === 'answer' ? '未能确认这次决定，请核对最新请求。' : '操作未确认，请查看当前状态后重试。');
        void refresh();
      } finally {
        if (!disposed && ticket === commandId) {
          busy = '';
          setPending('');
        }
      }
    }
    function visibility() {
      invalidateRead();
      setConnection('loading');
      if (!document.hidden) void refresh();
    }
    commands.current = {send, refresh};
    try {
      if (window.BroadcastChannel) {
        channel = new window.BroadcastChannel('opennova.computer-use');
        channel.onmessage = () => { invalidateRead(); void refresh(); };
      }
    } catch { /* Polling also works in a restricted web view. */ }
    document.addEventListener('visibilitychange', visibility);
    const timer = setInterval(refresh, 1500);
    void refresh();
    return () => {
      disposed = true;
      commands.current = null;
      clearInterval(timer);
      channel?.close();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [api]);

  return {status, connection, pending, error,
    send:(...args) => commands.current?.send(...args),
    refresh:() => commands.current?.refresh()};
}
