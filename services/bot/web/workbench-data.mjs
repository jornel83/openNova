import {useCallback,useEffect,useReducer,useRef,useState} from 'react';
import {WebApi,errorText} from './api.mjs';
import {emptyReplyStream,receiveReplyEvent,receiveReplySnapshot} from './reply-stream.mjs';

export const api=new WebApi();

function hasConversationRequest(snapshot,id){
  return !!id&&snapshot?.messages?.some(message=>message.id===id);
}

function projectConversationSnapshot(previous,projectId,next){
  const snapshot=next.replyStream&&!hasConversationRequest(next,next.replyStream.requestId)
    ?{...next,replyStream:null}:next;
  return {
    projectId,snapshot,
    replyStream:receiveReplySnapshot(previous.projectId===projectId?previous.replyStream:emptyReplyStream(),snapshot),
    error:'',online:true,
  };
}

// Keep the last successful read visible during refreshes, only for the same query.
export function useWorkbenchRead(name,body={},interval=8000){
  const query=JSON.stringify(body),key=name+'/'+query;
  const [record,setRecord]=useState(null),[version,reload]=useReducer(n=>n+1,0);
  useEffect(()=>{
    if(!name)return;
    let stopped=false,busy=false,timer;
    async function read(){
      if(busy||stopped)return;
      clearTimeout(timer);busy=true;
      try{
        const value=await api.call(name,JSON.parse(query));
        if(!stopped)setRecord({key,value,error:''});
      }catch(error){
        if(!stopped)setRecord(previous=>({key,value:previous?.key===key?previous.value:null,error:errorText(error)}));
      }finally{
        busy=false;
        if(!stopped)timer=setTimeout(read,document.hidden?30000:interval);
      }
    }
    const visible=()=>{if(!document.hidden)void read();};
    void read();
    document.addEventListener('visibilitychange',visible);window.addEventListener('focus',visible);
    return ()=>{stopped=true;clearTimeout(timer);document.removeEventListener('visibilitychange',visible);window.removeEventListener('focus',visible);};
  },[name,query,key,version,interval]);
  const current=record?.key===key?record:null;
  return {value:current?.value,error:current?.error,loading:!!name&&!current,reload};
}

/** Live project-scoped snapshot + SSE stream (mirrors app.jsx's real-time reply streaming). */
export function useProjectConversation(projectId,{limit=60}={}){
  const [state,setState]=useState(()=>({projectId,snapshot:null,replyStream:emptyReplyStream(),error:'',online:false}));
  const [version,bump]=useReducer(n=>n+1,0);
  const countRef=useRef(0),appliedRef=useRef(0);

  const reload=useCallback(()=>{bump();},[]);

  useEffect(()=>{
    if(!projectId)return;
    let stopped=false,pollTimer,retryTimer,eventTimer;
    const controller=new AbortController();
    countRef.current=0;appliedRef.current=0;
    setState(prev=>prev.projectId===projectId?prev:{projectId,snapshot:null,replyStream:emptyReplyStream(),error:'',online:false});

    async function refresh(){
      const order=++countRef.current;
      try{
        const next=await api.call('snapshot',{limit,projectId,includeProjectEntries:true,includeDeliveries:true});
        if(stopped||order<appliedRef.current)return null;
        appliedRef.current=order;
        setState(prev=>projectConversationSnapshot(prev,projectId,next));
        return next;
      }catch(e){
        if(!stopped&&order>=appliedRef.current){
          appliedRef.current=order;
          setState(prev=>({
            projectId,
            snapshot:prev.projectId===projectId?prev.snapshot:null,
            replyStream:prev.projectId===projectId?prev.replyStream:emptyReplyStream(),
            error:errorText(e),
            online:false,
          }));
        }
        return null;
      }
    }

    const invalidate=()=>{
      if(stopped||eventTimer)return;
      eventTimer=setTimeout(()=>{eventTimer=null;if(!stopped)void refresh();},40);
    };
    const onEvent=event=>{
      if(stopped)return;
      if(event.type==='reply.stream'){
        setState(prev=>prev.projectId===projectId&&hasConversationRequest(prev.snapshot,event.requestId)
          ?{...prev,replyStream:receiveReplyEvent(prev.replyStream,event)}:prev);
      }else if(event.type!=='task.log'){
        invalidate();
      }
    };
    const poll=async()=>{
      await refresh();
      if(!stopped)pollTimer=setTimeout(poll,document.hidden?15000:5000);
    };
    const connect=async()=>{
      try{
        const next=await refresh();
        if(!stopped&&next?.cursor)await api.events(next.cursor,onEvent,{signal:controller.signal});
      }catch{}
      if(!stopped)retryTimer=setTimeout(connect,2000);
    };
    const onVisible=()=>{if(!document.hidden)void refresh();};

    void connect();
    pollTimer=setTimeout(poll,5000);
    document.addEventListener('visibilitychange',onVisible);
    window.addEventListener('focus',onVisible);
    return ()=>{
      stopped=true;
      controller.abort();
      clearTimeout(pollTimer);
      clearTimeout(retryTimer);
      clearTimeout(eventTimer);
      document.removeEventListener('visibilitychange',onVisible);
      window.removeEventListener('focus',onVisible);
    };
  },[projectId,limit]);

  useEffect(()=>{
    if(!projectId||version===0)return;
    let cancelled=false;
    const order=++countRef.current;
    api.call('snapshot',{limit,projectId,includeProjectEntries:true,includeDeliveries:true}).then(next=>{
      if(cancelled||order<appliedRef.current)return;
      appliedRef.current=order;
      setState(prev=>projectConversationSnapshot(prev,projectId,next));
    }).catch(()=>{});
    return ()=>{cancelled=true;};
  },[projectId,limit,version]);

  const current=state.projectId===projectId?state:{snapshot:null,replyStream:emptyReplyStream(),error:'',online:false};
  return {
    value:current.snapshot,
    replyStream:current.replyStream,
    error:current.error,
    online:current.online,
    loading:!!projectId&&!current.snapshot&&!current.error,
    reload,
  };
}
