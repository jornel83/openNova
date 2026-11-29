import {useEffect,useReducer,useState} from 'react';
import {WebApi,errorText} from './api.mjs';

export const api=new WebApi();

// Keep the last successful read visible during refreshes, only for the same query.
export function useWorkbenchRead(name,body={}){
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
        if(!stopped)timer=setTimeout(read,document.hidden?30000:8000);
      }
    }
    const visible=()=>{if(!document.hidden)void read();};
    void read();
    document.addEventListener('visibilitychange',visible);window.addEventListener('focus',visible);
    return ()=>{stopped=true;clearTimeout(timer);document.removeEventListener('visibilitychange',visible);window.removeEventListener('focus',visible);};
  },[name,query,key,version]);
  const current=record?.key===key?record:null;
  return {value:current?.value,error:current?.error,loading:!!name&&!current,reload};
}
