import React,{useEffect,useState} from 'react';
import {Btn,Dialog,MediaSource} from './short-video-shared.jsx';

const labels={mp4:'成片 MP4',clean:'无新增字幕版',csv:'生成耗时 CSV',cover:'封面 JPG',srt:'字幕 SRT',plan:'制作单 JSON'};

function TimingTable({text}){
  // The timing exporter writes fixed labels, model IDs, numbers and ISO dates, without quoted fields.
  const [headers,...rows]=text.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/).map(line=>line.split(','));
  return <div className="sv-export-table" tabIndex={0}>
    <table aria-label="逐镜生成耗时">
      <thead><tr>{headers.map((h,i)=><th scope="col" key={i}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((row,i)=><tr key={i}>{headers.map((_,j)=><td key={j}>{row[j]||'—'}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}

function ExportText({url,kind,fail}){
  const [text,setText]=useState(null);
  useEffect(()=>{
    const controller=new AbortController();
    async function read(){
      const response=await fetch(url,{signal:controller.signal,mode:'same-origin',redirect:'error'});
      if(!response.ok)throw Error();
      const value=await response.text();
      if(!controller.signal.aborted)setText(kind==='plan'?JSON.stringify(JSON.parse(value),null,2):value);
    }
    read().catch(()=>{if(!controller.signal.aborted)fail();});
    return ()=>controller.abort();
  },[url,kind,fail]);
  if(text===null)return <span role="status">载入中…</span>;
  return kind==='csv'?<TimingTable text={text}/>:<pre className="sv-export-text">{text}</pre>;
}

export function ExportFiles({w,version,act}){
  const {saved,number}=version;
  const [kind,preview]=useState(null);
  const close=()=>preview(null);
  function open(event,key){
    const player=event.currentTarget.closest('article')?.querySelector('.sv-player video');
    if(player&&!player.paused)player.pause();
    preview(key);
  }
  return <div className="sv-tip sv-stack">
    <div className="sv-row">
      <strong className="sv-grow">已保存到项目目录</strong>
      <Btn icon="folder" onClick={()=>act('revealExport',{number})}>打开所在文件夹</Btn>
    </div>
    <small>{saved.folder}</small>
    <div className="sv-row">{Object.entries(labels).filter(([key])=>saved[key]).map(([key,label])=>
      <Btn key={key} aria-haspopup="dialog" onClick={event=>open(event,key)}>{label}</Btn>)}</div>
    {kind&&<Dialog title={labels[kind]+' · 第 '+number+' 版'} close={close}
      footer={<Btn primary onClick={close}>返回项目对话</Btn>}>
      <MediaSource w={w} id={saved[kind]}>{({asset,url,fail})=>
        <div className="sv-export-preview sv-stack">
          {kind==='mp4'||kind==='clean'?
            <div className="sv-player"><video src={url} aria-label={labels[kind]} controls autoPlay playsInline onError={fail}/></div>:
            kind==='cover'?<div className="sv-full"><img src={url} alt="成片封面" onError={fail}/></div>:
            <ExportText url={url} kind={kind} fail={fail}/>}
          {document.documentElement.dataset.desktopApp!=='macos'&&
            <a href={url} download={asset.name}>下载副本</a>}
        </div>
      }</MediaSource>
    </Dialog>}
  </div>;
}
