import React, {createContext, useCallback, useContext, useEffect, useRef, useState} from 'react';

// The host owns the setting for the current data space. Never infer permission
// from a project, Spark role, build channel, browser preference or URL.
const initial = {enabled:false, loading:true, saving:false, error:''};
const changeKey = 'opennova.developer-mode.changed';
export const DeveloperModeContext = createContext(initial);
export const useDeveloperMode = () => useContext(DeveloperModeContext);

export function DeveloperModeProvider({api, children}) {
  const [state, setState] = useState(initial);
  const order = useRef(0);
  const writing = useRef(false);
  const request = useCallback(async enabled => {
    const save = typeof enabled === 'boolean';
    if (writing.current) return;
    const id = ++order.current;
    if (save) {
      writing.current = true;
      setState(current => ({...current, saving:true, error:''}));
    }
    try {
      const result = await api.call('developer-mode', save ? {enabled} : {});
      if (id !== order.current) return;
      if (typeof result?.enabled !== 'boolean' || (save && result.enabled !== enabled)) throw Error();
      setState({enabled:result.enabled, loading:false, saving:false, error:''});
      if (save) {
        // Other windows must read their own host, even after a successful write.
        try { window.localStorage.setItem(changeKey, crypto.randomUUID()); } catch {}
      }
      return true;
    } catch (cause) {
      if (id !== order.current) return;
      if (save && cause.code === 'developer_mode_cancelled') {
        setState({...initial, loading:false});
        return false;
      }
      if (save && cause.code === 'developer_mode_busy') {
        setState(current => ({...current, saving:false, changeFailed:true,
          error:'仍有开发任务或升级正在进行。请等待任务结束，再核对当前模式。'}));
        return false;
      }
      setState(current => ({enabled:false, loading:false, saving:false,
        changeFailed:save || current.changeFailed || current.enabled,
        error:save ? '未能确认更改，请重新读取当前状态。' : '无法读取当前模式，请检查工作台连接。'}));
      return false;
    } finally {
      if (save) writing.current = false;
    }
  }, [api]);

  const reload = useCallback(() => request(), [request]);
  useEffect(() => {
    const onStorage = event => { if (event.key === changeKey) void reload(); };
    const onVisible = () => { if (!document.hidden) void reload(); };
    void reload();
    window.addEventListener('focus', reload);
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      order.current++;
      window.removeEventListener('focus', reload);
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reload]);
  return <DeveloperModeContext.Provider value={{...state, setEnabled:request, reload}}>
    {children}
  </DeveloperModeContext.Provider>;
}
