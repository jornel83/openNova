import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';

const EMPTY = [];
const terminal = new Set(['ready','partial','failed','waiting_input','unavailable','unknown']);

export function useProjectDeliveries({projectId,page,deliveryId,scrollRef,stickBottom,showInfo,rendered}) {
  const head = page?.items ?? EMPTY;
  const olderFilms = page?.olderFilms ?? EMPTY;
  const [saved,setSaved] = useState(()=>new Map()), [olderCursor,setOlderCursor] = useState(undefined);
  const [pending,setPending] = useState(false), [error,setError] = useState('');
  const [target,setTarget] = useState(null), [arrival,setArrival] = useState(null);
  const [atBottom,setAtBottom] = useState(true);
  const generation = useRef(0), lastHead = useRef(null), historyLock = useRef(false);
  const lookup = useRef(0), navigating = useRef(false), focusedItem = useRef(null);
  const cursor = olderCursor === undefined ? page?.nextCursor : olderCursor;
  const items = useMemo(()=>{
    const index=new Map(saved);
    for (const item of olderFilms) index.set(item.id,item);
    for (const item of head) index.set(item.id,item);
    return [...index.values()].filter(item=>item.projectId===projectId);
  },[saved,head,olderFilms,projectId]);
  useEffect(()=>{
    generation.current++;
    lastHead.current=null; historyLock.current=false; navigating.current=false; focusedItem.current=null;
    setSaved(new Map()); setOlderCursor(undefined); setError(''); setPending(false); setTarget(null); setArrival(null); setAtBottom(true);
    return ()=>{generation.current++; lookup.current++;};
  },[projectId]);

  useEffect(()=>{
    if (!page) return;
    const previous=lastHead.current;
    lastHead.current=head;
    if (!previous || previous===head) return;
    const known=new Map(previous.map(item=>[item.id,item]));
    const inHead=new Set(head.map(item=>item.id));
    if (previous.length && page.nextCursor && !head.some(item=>known.has(item.id))) setOlderCursor(undefined);
    // Keep displaced rows at their original position when a full head page rolls forward.
    const tail=head.at(-1);
    const displaced=previous.filter(item=>tail && item.createdAt<=tail.createdAt && !inHead.has(item.id));
    if(displaced.length && page.nextCursor) setSaved(old=>new Map([...old,...displaced.map(item=>[item.id,item])]));
    const newest=head.find(item=>terminal.has(item.status) && (!known.has(item.id) || known.get(item.id).status!==item.status));
    if(newest && !stickBottom.current) setArrival(newest.id);
  },[page,head,stickBottom]);

  async function older() {
    if (!cursor || historyLock.current) return;
    const run=generation.current;
    historyLock.current=true; setPending(true); setError('');
    try {
      const next=await api.call('project-deliveries',{projectId,cursor});
      if(run!==generation.current)return;
      setSaved(old=>new Map([...old,...next.items.map(item=>[item.id,item])]));
      setOlderCursor(next.nextCursor);
    } catch(e) { if(run===generation.current)setError(errorText(e)); }
    finally { if(run===generation.current){historyLock.current=false;setPending(false);} }
  }

  const focus=useCallback(id=>{
    if (!id) return;
    setError(''); navigating.current=true; focusedItem.current=null; stickBottom.current=false;
    setTarget({id});
  },[stickBottom]);
  useEffect(()=>{
    if (deliveryId) focus(deliveryId);
    const handle=e=>{if(e.detail?.projectId===projectId)focus(e.detail.deliveryId);};
    window.addEventListener('opennova:focus-delivery',handle);
    return ()=>window.removeEventListener('opennova:focus-delivery',handle);
  },[projectId,deliveryId,focus]);

  useEffect(()=>{
    if (!target || !page || !rendered || showInfo) return;
    const sequence=++lookup.current;
    const found=document.getElementById('delivery-'+target.id);
    if(found && scrollRef.current?.contains(found)){
      const details=found.closest('details.jr-delivery-technical');
      if(details) details.open=true;
      found.querySelector('.jr-card-restore')?.click();
      found.focus({preventScroll:true}); found.scrollIntoView?.({block:'center'});
      const item=items.find(item=>item.id===target.id);
      if (item) {
        const receipt={id:item.id,createdAt:item.createdAt};
        focusedItem.current=receipt;
        if (!document.hidden) window.dispatchEvent(new window.CustomEvent('opennova:deliveries-visible',{detail:{projectId,items:[receipt]}}));
      }
      setTarget(null);
      return;
    }
    let cancelled=false;
    async function retrieve() {
      const next=await api.call('project-deliveries',{projectId,id:target.id});
      if(cancelled || sequence!==lookup.current)return;
      const item=next.items.find(item=>item.id===target.id && item.projectId===projectId);
      if(!item || items.some(existing=>existing.id===target.id))throw Error('delivery_not_found');
      setSaved(old=>new Map(old).set(item.id,item));
    }
    retrieve().catch(e=>{if(!cancelled && sequence===lookup.current){setError(errorText(e)); setTarget(null);}});
    return ()=>{cancelled=true;};
  },[target,page,rendered,showInfo,projectId,items,scrollRef]);

  const markVisible=useCallback(()=>{
    if (showInfo || document.hidden || !rendered) return;
    if (navigating.current) {
      if (focusedItem.current && scrollRef.current?.contains(document.getElementById('delivery-'+focusedItem.current.id)))
        window.dispatchEvent(new window.CustomEvent('opennova:deliveries-visible',{detail:{projectId,items:[focusedItem.current]}}));
      return;
    }
    if (!atBottom || !stickBottom.current) return;
    const viewport=scrollRef.current;
    const bounds=viewport?.getBoundingClientRect();
    const visible=head.filter(item=>{
      if(!terminal.has(item.status))return false;
      const node=document.getElementById('delivery-'+item.id);
      if(!node || !viewport?.contains(node))return false;
      // A folded attachment is represented by its visible group disclosure.
      const rect=(node.closest('details.jr-delivery-technical:not([open])') || node).getBoundingClientRect();
      return !bounds.height || rect.bottom>bounds.top && rect.top<bounds.bottom;
    });
    if (visible.length) window.dispatchEvent(new window.CustomEvent('opennova:deliveries-visible',{
      detail:{projectId,items:visible.map(({id,createdAt})=>({id,createdAt}))},
    }));
  },[showInfo,atBottom,stickBottom,rendered,scrollRef,head,projectId]);
  useEffect(()=>{
    markVisible();
    document.addEventListener('visibilitychange',markVisible);
    return ()=>document.removeEventListener('visibilitychange',markVisible);
  },[markVisible]);

  // A video can expand between setting scrollTop and receiving its scroll
  // event. That old bottom position is not a request to browse history.
  const pinnedTop=useRef(null);
  const pinToEnd=useCallback(()=>{
    const el=scrollRef.current;
    if (!el || !stickBottom.current || showInfo) return;
    el.scrollTop=el.scrollHeight;
    pinnedTop.current=el.clientHeight ? el.scrollTop : null;
  },[showInfo,scrollRef,stickBottom]);
  useLayoutEffect(()=>{
    if (rendered && !deliveryId) pinToEnd();
  },[page,rendered,deliveryId,pinToEnd]);
  function scrolled(el) {
    const bottom=el.scrollHeight-el.scrollTop-el.clientHeight<72;
    if (!bottom && stickBottom.current && pinnedTop.current!==null && el.scrollTop>=pinnedTop.current) {
      pinToEnd();
      return;
    }
    pinnedTop.current=null;
    stickBottom.current=bottom;
    setAtBottom(bottom);
    if (bottom) setArrival(null);
  }
  useEffect(()=>{
    const viewport=scrollRef.current;
    if (!viewport) return;
    const reading=e=>{
      if (e.type==='keydown' && !['PageUp','PageDown','Home','End','ArrowUp','ArrowDown',' '].includes(e.key)) return;
      pinnedTop.current=null; navigating.current=false; focusedItem.current=null;
    };
    for(const name of ['wheel','touchmove','keydown','pointerdown'])viewport.addEventListener(name,reading,{passive:true});
    return ()=>{for(const name of ['wheel','touchmove','keydown','pointerdown'])viewport.removeEventListener(name,reading);};
  },[scrollRef,rendered]);
  function showArrival() {
    if (!arrival) return;
    focus(arrival); setArrival(null);
  }
  return {items,cursor,pending,older,focus,error,arrival,showArrival,scrolled,pinToEnd};
}
