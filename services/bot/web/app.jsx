import {ComputerControls} from './computer-inline.jsx';
import {friendsBeta} from './friends-beta.mjs';
import {DeveloperModeProvider,useDeveloperMode} from './developer-mode.jsx';
import React,{useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Button,MarkdownDelegateProvider} from '@deepseek-ai/dsh-client-ui-primitives';
import {USER_MESSAGE_CSS} from '@opennova/ds-bot/user-message.js';
import {SHELL_CSS,CONVERSATION_CSS} from '@opennova/ds-bot/styles.js';
import {installLocale} from '@opennova/ds-bot/i18n.js';
import {deliveryHash} from '../projects/delivery-destination.mjs';
import {requestDeliveryFocus,useDeliveryInbox} from './delivery-inbox.mjs';
import {WebApi,errorText} from './api.mjs';
import {ComposerModelSelect} from './composer-model-select.jsx';
import {voicePresentation,needsVoiceStop} from './voice-state.mjs';
import {VoiceDevices} from './voice-devices.jsx';
import {NovaRing} from './nova-ring.jsx';
import {ContextChip} from './context-chip.jsx';
import {OperationCard} from './operation-card.jsx';
import {documentProposal} from './file-state.mjs';
import {emptyReplyStream,receiveReplyEvent,receiveReplySnapshot} from './reply-stream.mjs';
import {ConversationMessage,TaskNotices} from './conversation-message.jsx';
import {Icon} from './icons.jsx';
import {ProjectContext,expectedProject,activeProjectContext,developmentHistory} from './projects.jsx';
import './app.css';

// The upstream components use a small locale service; retain their own Chinese copy.
let dictionary={};
installLocale({getLocale:()=>({active:'zh'}),register:(_ns,_lang,values)=>{dictionary=values;},
  bind:()=>((key,params={})=>(dictionary[key]||key).replace(/\{(\w+)\}/g,(all,k)=>params[k]??all))});
const nativeStyle=document.createElement('style');nativeStyle.textContent=SHELL_CSS+CONVERSATION_CSS+USER_MESSAGE_CSS;document.head.prepend(nativeStyle);
document.body.dataset.btMotion='quiet';

const THEME_KEY='opennova.workbench.theme';
function savedTheme(){
  try{return JSON.parse(localStorage.getItem(THEME_KEY))==='dark'?'dark':'light';}catch{return 'light';}
}
function applyDocumentTheme(next){
  document.documentElement.dataset.theme=next;
  if(next==='dark')document.body.dataset.dsDarkTheme='';
  else delete document.body.dataset.dsDarkTheme;
}
applyDocumentTheme(savedTheme());

const api=new WebApi();
function savedDraft(){try{return sessionStorage.getItem('opennova.web.draft')??storage.get()?.text??'';}catch{return '';}}
const storage={get(){try{return JSON.parse(sessionStorage.getItem('opennova.web.outbox')||'null');}catch{return null;}},set(value){try{value?sessionStorage.setItem('opennova.web.outbox',JSON.stringify(value)):sessionStorage.removeItem('opennova.web.outbox');}catch{}}};

const WELCOME_STARTERS=[
  '总结当前项目的下一步',
  '帮我整理今天的工作要点',
];

function App(){
  const [approvalSlot,setApprovalSlot]=useState(null);
  const [theme,setTheme]=useState(savedTheme);
  const [snapshot,setSnapshot]=useState(null),[online,setOnline]=useState(false),[draft,setDraft]=useState(savedDraft),[error,setError]=useState(''),[sending,setSending]=useState(false),[limit,setLimit]=useState(50),[outbox,setOutbox]=useState(storage.get);
  const [openingWork,setOpeningWork]=useState(false),[workLink,setWorkLink]=useState(null);
  const [openPopover,setOpenPopover]=useState(null);
  const [switchingModel,setSwitchingModel]=useState(false);
  const localWork=useRef(null);
  const openTask=id=>openWork(null,id);
  const latestDelivery=useDeliveryInbox()[0];
  const [voicePending,setVoicePending]=useState(false),[lastControl,setLastControl]=useState(null);
  const [replyStream,setReplyStream]=useState(emptyReplyStream);
  const inflight=useRef(false),outgoing=useRef(outbox),count=useRef(0),applied=useRef(0),scroll=useRef(),stick=useRef(true),input=useRef();
  const setOutgoing=value=>{outgoing.current=value;storage.set(value);setOutbox(value);};

  useEffect(()=>{
    applyDocumentTheme(theme);
    try{localStorage.setItem(THEME_KEY,JSON.stringify(theme));}catch{}
    try{window.webkit?.messageHandlers?.openNovaWindow?.postMessage({theme});}catch{}
  },[theme]);

  useEffect(()=>{
    const onStorage=event=>{
      if(event.key!==THEME_KEY||!event.newValue)return;
      try{
        const next=JSON.parse(event.newValue)==='dark'?'dark':'light';
        setTheme(current=>current===next?current:next);
      }catch{}
    };
    window.addEventListener('storage',onStorage);
    return()=>window.removeEventListener('storage',onStorage);
  },[]);

  const nativeWindow=window.webkit?.messageHandlers?.openNovaWindow;
  function handleWindowDrag(event){
    if(!nativeWindow||event.button!==0)return;
    if(event.target.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"]'))return;
    try{nativeWindow.postMessage('drag');}catch{}
  }
  function handleWindowZoom(event){
    if(!nativeWindow)return;
    if(event.target.closest('button, a, input, select, textarea, [role="button"]'))return;
    try{nativeWindow.postMessage('zoom');}catch{}
  }

  async function refresh(){
    const order=++count.current;
    try{
      const next=await api.call('snapshot',{limit});
      if(order<applied.current)return null;applied.current=order;setSnapshot(next);setReplyStream(current=>receiveReplySnapshot(current,next));setOnline(true);
      const pending=outgoing.current;
      if(pending&&next.messages.some(m=>m.id===pending.id)){setOutgoing(null);setDraft(value=>value===pending.text?'':value);}
      return next;
    }catch(e){if(order>=applied.current){applied.current=order;setOnline(false);}throw e;}
  }
  useEffect(()=>{
    let stopped=false,pollTimer,retryTimer,eventTimer;const controller=new AbortController();
    const poll=async()=>{try{await refresh();}catch{}if(!stopped)pollTimer=setTimeout(poll,document.hidden?15000:5000);};
    const invalidate=()=>{if(stopped||eventTimer)return;eventTimer=setTimeout(()=>{eventTimer=null;if(!stopped)void refresh().catch(()=>{});},40);};
    const onEvent=event=>{
      if(stopped)return;
      if(event.type==='reply.stream')setReplyStream(current=>receiveReplyEvent(current,event));
      else if(event.type!=='task.log')invalidate();
    };
    const connect=async()=>{try{const next=await refresh();if(!stopped&&next?.cursor)await api.events(next.cursor,onEvent,{signal:controller.signal});}catch{}if(!stopped)retryTimer=setTimeout(connect,2000);};
    void connect();pollTimer=setTimeout(poll,5000);
    return()=>{stopped=true;controller.abort();clearTimeout(pollTimer);clearTimeout(retryTimer);clearTimeout(eventTimer);};
  },[limit]);

  const messages=snapshot?.messages||[];
  const project=snapshot?.projects?.state?.focus==='work'?expectedProject(snapshot.projects):null;
  const {enabled}=useDeveloperMode();
  const historyOnly=developmentHistory(snapshot?.projects,project?.projectId,enabled);
  const heldRetry=developmentHistory(snapshot?.projects,outbox?.expectedProject?.projectId,enabled);
  const approvals=(snapshot?.approvals||[]).filter(record=>{
    if(record.operation==='document_proposal_decide'&&record.status==='completed')return false;
    const proposal=documentProposal(record);
    return !proposal||proposal.projectId===project?.projectId;
  });
  const operationsFor=id=>approvals.filter(p=>p.requestId===id).sort((a,b)=>a.createdAt-b.createdAt);
  const messageIds=new Set(messages.map(message=>message.id));
  const earlierReviews=approvals.filter(p=>documentProposal(p)&&!messageIds.has(p.requestId));
  const unlinked=approvals.filter(p=>!p.requestId&&!documentProposal(p));
  const visibleReviewIds=new Set(approvals.map(r=>documentProposal(r)?.id).filter(Boolean));
  const voice=snapshot?.desktop?.voice??{};
  const presentation=voicePresentation(snapshot,online);
  useEffect(()=>{const result=voice.controls?.find(c=>c.id===lastControl);if(result&&['failed','stale','unavailable'].includes(result.status)){setError(result.status==='failed'?'语音控制未完成，请重连音频或查看终端。':result.status==='stale'?'语音状态已变化，旧操作已忽略。':'语音已断开，请在终端重新启动。');setLastControl(null);}},[voice.controls,lastControl]);
  const novaState=presentation.state,novaStatus=presentation.label;
  const presenceTone=!online?'warn':novaState==='error'?'error':['listening','recognizing','thinking','playing','buffering'].includes(novaState)?'live':novaState==='paused'?'warn':'';
  const voiceActive=!presentation.standby&&presentation.canControl;
  const showVoiceBar=!friendsBeta&&(voiceActive||presentation.starting);
  const speechDraft=voice.connected&&voice.draft&&!messages.some(m=>m.id===voice.draft.requestId)?voice.draft:null;
  const bot={id:snapshot?.health.botId||'opennova',name:'OpenNova',color:'blue',avatar:{shape:'drop'}},sessionId=snapshot?.health.sessionId||bot.id;
  const roster={bots:[bot],byId:{[bot.id]:bot,[sessionId]:bot},roomsById:{}};
  const busy=!!snapshot?.busy;
  useEffect(()=>{try{sessionStorage.setItem('opennova.web.draft',draft);}catch{}},[draft]);
  const actions={openSession:()=>{},quote:(_id,text)=>{setDraft(text.split('\n').map(line=>'> '+line).join('\n')+'\n\n');input.current?.focus();}};
  useEffect(()=>{if(stick.current&&scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight;},[messages.length,messages.at(-1)?.status,messages.at(-1)?.text,approvals.length,replyStream.draft?.text]);
  useEffect(()=>{
    const content=scroll.current?.firstElementChild;if(!content)return;
    const observer=new ResizeObserver(()=>{if(stick.current&&scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight;});
    observer.observe(content);observer.observe(scroll.current);return()=>observer.disconnect();
  },[]);

  async function send(event){
    event?.preventDefault();if(historyOnly||heldRetry||inflight.current||busy||switchingModel||!online||(!outgoing.current&&!draft.trim()))return;
    inflight.current=true;setSending(true);setError('');setOpenPopover(null);
    const project=expectedProject(snapshot?.projects);
    const record=outgoing.current||{id:crypto.randomUUID(),text:draft,...(project?{expectedProject:project}:{})};setOutgoing(record);
    try{await api.call('ask',record);setOutgoing(null);setDraft(value=>value===record.text?'':value);stick.current=true;await refresh();}
    catch(e){setError(errorText(e));if(e.code&&e.code!=='network')setOutgoing(null);}
    finally{inflight.current=false;setSending(false);input.current?.focus();}
  }
  async function openWork(event,taskId,delivery){
    const fragment=delivery ? deliveryHash(delivery.projectId,delivery.deliveryId) : null;
    const target=fragment?{projectId:delivery.projectId,deliveryId:delivery.deliveryId}:taskId?{taskId}:{};
    const path='/workbench'+(fragment||(taskId?'#/tasks/all/'+encodeURIComponent(taskId):''));
    if(fragment)requestDeliveryFocus(target);
    const nativeWorkbench=window.webkit?.messageHandlers?.openNovaWorkbench;
    if(nativeWorkbench){
      event?.preventDefault();nativeWorkbench.postMessage(taskId||fragment?target:'open');return;
    }
    if(event&&(event.metaKey||event.ctrlKey||event.shiftKey||event.altKey))return;
    if(!snapshot?.desktop?.browser?.connected||workLink){
      const previous=localWork.current;
      if(previous&&!previous.closed){
        try{
          if(previous.location.origin===location.origin&&['/workbench','/workbench/'].includes(previous.location.pathname)){
            event?.preventDefault();
            if(taskId||fragment)previous.location.hash=path.split('#')[1];
            previous.focus();setWorkLink(null);return;
          }
        }catch{}
      }
      localWork.current=window.open(path,'opennova-workbench','popup,width=1080,height=800');
      if(localWork.current){event?.preventDefault();localWork.current.focus();setWorkLink(null);}
      else if(!event)setWorkLink({path,taskId,delivery});
      return;
    }
    event?.preventDefault();
    if(openingWork)return;
    setOpeningWork(true);setError('');
    try{
      const result=await api.call('desktop-open',target);
      if(result.status!=='completed')throw Error(result.error||'browser_open_unknown');
      if(!result.windows?.workbench||Object.entries(target).some(([key,value])=>result.windows[key]!==value)){setWorkLink({path,taskId,delivery});return;}
      await refresh();
    }catch(e){setError(errorText(e));setWorkLink({path,taskId,delivery});}finally{setOpeningWork(false);}
  }
  async function reopen(fileId){
    setError('');
    try{
      const file=(snapshot?.desktop?.context||snapshot?.workContext)?.file;
      if(file?.id===fileId&&file.imageOperationId)await imageAction('image-open',file.imageOperationId);
      else {
        const result=await api.call('document-open',{id:crypto.randomUUID(),fileId});await refresh();
        if(result.status!=='dispatched')throw Error(result.error||'open_failed');
      }
    }catch(e){setError(errorText(e));}
  }
  async function action(name,id){const result=await api.call(name,{id});await refresh();return result;}
  async function imageAction(name,operationId){
    await api.call(name,{operationId,expectedProject:expectedProject(snapshot.projects)});
    await refresh();
    if(name==='image-select')input.current?.focus();
  }
  async function voiceControl(action){
    if(typeof __OPENNOVA_FRIENDS_BETA__!=='undefined'&&__OPENNOVA_FRIENDS_BETA__)return;
    setVoicePending(true);setError('');
    try{
      const id=crypto.randomUUID();setLastControl(id);
      await api.call('voice-control',{id,action,voiceInstanceId:voice.voiceInstanceId,generation:voice.generation,requestId:voice.requestId});
      await refresh();
    }catch(e){setError(errorText(e));}finally{setVoicePending(false);}
  }
  async function stopReply(){
    setVoicePending(true);setError('');
    try{
      const commands=[];
      if(presentation.stopRequestId)commands.push(api.call('cancel',{id:presentation.stopRequestId}));
      if((typeof __OPENNOVA_FRIENDS_BETA__==='undefined'||!__OPENNOVA_FRIENDS_BETA__)&&needsVoiceStop(voice,presentation.stopRequestId))
        commands.push(api.call('voice-control',{id:crypto.randomUUID(),action:'stop',voiceInstanceId:voice.voiceInstanceId,generation:voice.generation,requestId:voice.requestId}));
      await Promise.all(commands);await refresh();
    }catch(e){setError(errorText(e));}finally{setVoicePending(false);}
  }

  const voiceQuickDisabled=!online||voicePending||presentation.starting||!presentation.canControl;
  const voiceQuickLabel=presentation.starting?'正在开启…':voiceActive?'语音已开':'开启语音';
  const voiceQuickTitle=presentation.canControl
    ?(voiceActive?'点击关闭语音并释放麦克风':'点击开启语音，连接麦克风与外放')
    :presentation.micHint;

  return <main className="nova-app">
    <div className="cc-titlebar" onMouseDown={handleWindowDrag} onDoubleClick={handleWindowZoom}>
      <div className="cc-titlebar-lead">
        <span className="cc-brand-dot" aria-hidden="true"/>
        <span className="cc-titlebar-label">OpenNova<span> · 伴随窗</span></span>
      </div>
      {!friendsBeta&&<ComputerControls api={api} surface="chat" slot={approvalSlot}/>}
      <a className="open-work" href="/workbench" target="opennova-workbench" onClick={openWork} title="打开 OpenNova 工作台">
        <Icon name="open" width="12.5" height="12.5"/>
        <span>{openingWork?'正在打开':'工作台'}</span>
      </a>
    </div>

    <div className="cc-canvas-shell">
      <div className="cc-canvas">
        <header className="nova-header cc-header">
          <div className="cc-presence">
            <NovaRing state={novaState} size="compact"/>
            <div className="cc-presence-copy">
              <div className="cc-presence-title">
                <h1>Nova</h1>
                <span className="cc-conn-dot" data-online={String(online)} title={online?'本机服务已连接':'正在重新连接本机服务'}/>
              </div>
              <p className="cc-presence-sub" data-tone={presenceTone||undefined} role="status">{novaStatus}</p>
            </div>
          </div>
          <div className="cc-header-right">
            <div className="cc-mode-mini" role="group" aria-label="外观模式">
              <button type="button" aria-pressed={theme==='light'} onClick={()=>setTheme('light')}>浅色</button>
              <button type="button" aria-pressed={theme==='dark'} onClick={()=>setTheme('dark')}>深空</button>
            </div>
          </div>
        </header>

        {latestDelivery&&<div className="cc-delivery-notice" role="status">
          <a href={'/workbench'+deliveryHash(latestDelivery.projectId,latestDelivery.deliveryId)} target="opennova-workbench"
            onClick={event=>openWork(event,null,latestDelivery)}>查看「{latestDelivery.projectName}」的新结果 · {latestDelivery.title}</a>
        </div>}
        {workLink&&<div className="connection-banner"><a href={workLink.path} target="opennova-workbench" onClick={event=>openWork(event,workLink.taskId,workLink.delivery)}>{workLink.delivery?'在工作台查看结果':workLink.taskId?'在工作台查看任务':'直接打开工作台'}</a></div>}
        {!online&&<div className="connection-banner" role="status">
          <span>连接中断时可以继续编辑，草稿会保留。正在自动重连…</span>
          <button type="button" className="cc-offline-retry" onClick={()=>void refresh().catch(()=>{})}>重试连接</button>
        </div>}

        <div ref={setApprovalSlot} className="cu-slot"/>
        <div className="chat-scroll" ref={scroll} onClickCapture={e=>{if(e.target.closest('summary'))stick.current=false;}} onScroll={()=>{const s=scroll.current;stick.current=s.scrollHeight-s.scrollTop-s.clientHeight<100;}}>
          <div className="chat-content">
            {!!snapshot?.tasks?.unreadCount&&<TaskNotices tasks={snapshot.tasks.tasks} messages={messages} onOpenTask={openTask}/>}
            {snapshot?.hasMore&&limit<500&&<Button className="history-more nova-secondary" onClick={()=>{stick.current=false;setLimit(Math.min(500,limit+50));}}>加载更早的对话</Button>}
            {snapshot&&!messages.length&&<div className="welcome">
              <NovaRing state={novaState} size="hero"/>
              <h2>一起把想法变成现实</h2>
              <p>{friendsBeta?'在工作台设置中添加对话模型，或直接使用 Spark 快速创作。':'随时聊聊你的想法、开启语音交流，或引用工作台里的内容继续推进。'}</p>
              <div className="cc-welcome-chips">
                {WELCOME_STARTERS.map(prompt=><button key={prompt} type="button" className="cc-starter" onClick={()=>{setDraft(prompt);input.current?.focus();}}>
                  <Icon name="arrowUpRight" width="12.5" height="12.5"/>
                  <span>{prompt}</span>
                </button>)}
              </div>
            </div>}
            {messages.map(message=><ConversationMessage key={message.id} message={message} replyStream={replyStream} roster={roster} botId={bot.id} sessionId={sessionId} actions={actions} tasks={snapshot?.tasks?.tasks} operations={operationsFor(message.id)} busy={busy||historyOnly} online={online} onAction={action} onOpenTask={openTask} onOpenWorkbench={openWork} api={api} project={project} onImageAction={imageAction} onRefresh={refresh} visibleReviewIds={visibleReviewIds}/>)}
            {speechDraft&&<div className="speech-draft" role="status" aria-label="实时语音转写">
              <div className="cc-speech-head">
                <span className="cc-wave" aria-hidden="true"><i/><i/><i/><i/></span>
                <span>语音 · {voice.recognition==='recognizing'?'实时识别中':'正在提交'}</span>
              </div>
              <p>{speechDraft.text||'正在听你说…'}</p>
            </div>}
            {!!earlierReviews.length&&<details className="other-operations"><summary>其他文档修改 · {earlierReviews.length}</summary>{earlierReviews.map(record=><OperationCard key={record.id} record={record} api={api} project={project} offline={!online} disabled={historyOnly||busy||!online} onRefresh={refresh} visibleReviewIds={visibleReviewIds}/>)}</details>}
            {!!unlinked.length&&<details className="other-operations"><summary>其他操作记录 · {unlinked.length}</summary>{unlinked.map(record=><OperationCard key={record.id} record={record} disabled={historyOnly||busy||!online} onAction={action}/>)}</details>}
          </div>
        </div>

        <div className="chat-bottom cc-dock">
          {!openPopover&&<ContextChip context={activeProjectContext(snapshot?.projects,snapshot?.desktop?.context||snapshot?.workContext)} disabled={busy||!online} onOpenFile={reopen} onClear={()=>void action('context-clear').catch(e=>setError(errorText(e)))}/>}

          {showVoiceBar&&<div className="cc-voice-bar" data-muted={String(voice.capture==='muted'||voice.capture==='off')}>
            <button type="button" className="cc-mic-toggle" aria-label={presentation.micActionLabel} title={presentation.micLabel+'；'+presentation.micHint} disabled={!presentation.canUseMic||voicePending} onClick={()=>void voiceControl(presentation.micAction)}>
              <Icon name={voice.capture==='listening'&&presentation.canControl?'mic':'micOff'} width="14" height="14"/>
            </button>
            <div className="cc-voice-meta">
              <strong>{presentation.micLabel}</strong>
              <small>{voice.devices?.activeOutput&&voice.capture==='listening'?`外放 · ${voice.devices.activeOutput}`:presentation.micHint}</small>
              {presentation.problem&&<small className="voice-problem" role="status">{presentation.problem}</small>}
            </div>
            {presentation.canControl&&!presentation.starting&&<div className="cc-voice-btns">
              <button type="button" className="cc-vbtn" disabled={voicePending} onClick={()=>void voiceControl(voice.capture==='off'?'start':'end')}>{voice.capture==='off'?'开始':'结束'}</button>
              <button type="button" className="cc-vbtn" disabled={voicePending} onClick={()=>void voiceControl('retry')} title="重连音频设备">重连</button>
              <button type="button" className="cc-vbtn is-danger" disabled={voicePending} onClick={()=>void voiceControl('disable')} title="释放麦克风和播放设备，继续文字对话">关闭语音</button>
            </div>}
          </div>}

          {!friendsBeta&&!showVoiceBar&&presentation.problem&&<div className="cc-voice-alert" role="status">{presentation.problem}</div>}

          <div className="composer-area">
            {error&&<div className="error cc-inline-error" role="alert">{error}</div>}
            {historyOnly&&<p className="subtle cc-outbox-note">此项目仅可查看历史。请切换项目后继续对话。</p>}
            {heldRetry&&!sending&&<p className="subtle cc-outbox-note">原项目仅可查看历史，请先核对上次发送结果。
              <button type="button" onClick={()=>setOutgoing(null)}>放弃重试并保留草稿</button></p>}
            {outbox&&!heldRetry&&!sending&&<p className="subtle cc-outbox-note">上一条消息的发送状态待确认。重试会发送原消息，新草稿会保留。</p>}
            <div className="wb-composer">
              <textarea
                className="wb-composer-input"
                ref={input}
                aria-label="发送给 OpenNova"
                disabled={historyOnly}
                placeholder={historyOnly?'此项目仅可查看历史':'说说你的想法…（Enter 发送）'}
                value={draft}
                maxLength={8000}
                rows={2}
                onChange={e=>setDraft(e.target.value)}
                onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault();void send();}}}
              />
              <div className="wb-composer-bar">
                <div className="wb-bar-left">
                  <ProjectContext
                    mode="dock"
                    open={openPopover==='project'}
                    onOpenChange={next=>setOpenPopover(next?'project':null)}
                    api={api}
                    view={snapshot?.projects}
                    currentContext={snapshot?.desktop?.context||snapshot?.workContext}
                    onRefresh={refresh}
                    onOpenTask={openTask}
                    disabled={busy||!online}
                  />
                  <ComposerModelSelect api={api} disabled={!online||busy||sending||!!outbox} onSwitching={setSwitchingModel}/>
                </div>
                <div className="wb-bar-right">
                  {!friendsBeta&&<><VoiceDevices
                    mode="dock"
                    open={openPopover==='audio'}
                    onOpenChange={next=>setOpenPopover(next?'audio':null)}
                    api={api}
                    voice={voice}
                    online={online}
                    onRefresh={refresh}
                  />
                  <button
                    type="button"
                    className="cc-tool-btn cc-voice-quick"
                    data-active={String(voiceActive)}
                    disabled={voiceQuickDisabled}
                    title={voiceQuickTitle}
                    aria-label={voiceQuickLabel}
                    onClick={()=>void voiceControl(voiceActive?'disable':'start')}
                  >
                    <Icon name={voiceActive&&voice.capture==='muted'?'micOff':'mic'} width="14" height="14"/>
                    <span>{voiceQuickLabel}</span>
                  </button></>}
                  {presentation.canStop?(
                    <button
                      type="button"
                      className="wb-stop-btn"
                      disabled={voicePending}
                      aria-label={presentation.stopLabel}
                      title={presentation.stopLabel}
                      onClick={()=>void stopReply()}
                    >
                      <span className="wb-stop-square" aria-hidden="true"/>
                    </button>
                  ):(
                    <button
                      type="button"
                      className="wb-send-btn"
                      title={outbox?'重试发送':'发送'}
                      aria-label={sending?'发送中':outbox?'重试发送':'发送'}
                      disabled={historyOnly||heldRetry||!online||busy||sending||switchingModel||(!outbox&&!draft.trim())}
                      onClick={()=>void send()}
                    >
                      <Icon name="send" width="16" height="16"/>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </main>;
}

// A verified delivery can supply a narrower per-file action in a nested provider.
createRoot(document.getElementById('root')).render(
  <MarkdownDelegateProvider resolveFileAction={() => undefined}>
    <DeveloperModeProvider api={api}><App /></DeveloperModeProvider>
  </MarkdownDelegateProvider>
);
