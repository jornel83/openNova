/** In-memory authority for one interactive project request. No saved application grants. */
import {setTimeout as sleep} from 'node:timers/promises';
import {createHash,randomUUID} from 'node:crypto';
import {computerReason,computerReasonText} from '../../agent/computer-errors.mjs';
import {supportsComputerVision} from '../../agent/computer-vision.mjs';
import {performComputerAction} from './computer-actions.mjs';
import {computerReview} from './computer-review.mjs';
import {computerApprovalLog} from './computer-approval-log.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');
const heartbeatMs=6500;
const questionMs=90000;
const providerLabels={chatgpt:'ChatGPT',openai:'OpenAI',google:'Google',deepseek:'DeepSeek',compatible:'兼容接口'};
const contextKey=({projectId,focus,revision})=>JSON.stringify([projectId,focus,revision]);
const routeKey=({id,model,baseUrl})=>JSON.stringify([id,model,baseUrl||'']);
const publicReason=error=>computerReasonText(computerReason(error));

export function createComputerUse({db,native,requests,project,session,models,now=Date.now,logDirectory,
  waitForPoll=(ms,signal)=>sleep(ms,undefined,{signal})}){
  const journal=computerReview(db),instanceId=randomUUID();
  const diagnostics=computerApprovalLog(logDirectory,now);
  let review=journal.pending(),dispatching=null;
  // Only identify a racing answer. Never retain the prompt, target or a reusable grant.
  let lastAnswer=null,failure=null;
  let enabled=false,disposed=false,run=null,setup=null,guide=null,revision=0,notice='',lastSeen=0,armed=null;
  const closing=new Set();
  const available=Boolean(native.available);
  const route=()=>JSON.stringify([models.activeRef(),routeKey(models.active())]);
  const reason=()=>{
    if(review)return '上次电脑操作的结果需要手动核对。';
    if(!available)return '需要带电脑操作辅助程序的 macOS 版本。';
    if(project().focus!=='work')return '请先进入工作项目，电脑操作仅在当前项目的前台对话中可用。';
    if(models.active().id==='antigravity')return '当前模型通道不提供电脑操作，请手动选择支持工具调用的模型。';
    return '';
  };
  function valid(binding){
    if(!enabled||!binding||disposed||requests.closed||now()-lastSeen>heartbeatMs)return false;
    const a=requests.active;
    return a===binding.owner&&a.interactiveWeb===true&&!a.cancelled&&!a.signal.aborted&&!a.projectChanged&&
      !a.networkResume&&!a.execution?.detached&&!a.restoringSelection&&a.binding?.focus==='work'&&
      a.binding.projectId===binding.projectId&&a.sessionId===binding.sessionId&&session()===binding.sessionId&&
      contextKey(project())===binding.project&&route()===binding.route;
  }
  // The host calls this synchronously on authenticated web admission, before
  // project routing. A later switch change must not widen an admitted turn.
  function admit(source,record){
    return enabled&&!disposed&&!reason()&&source==='web'&&!record.continuationOf&&!record.filmShot&&!record.deliveryRef&&
      record.entryProject?.focus==='work'&&record.entryProject.projectId===project().projectId;
  }
  function arm(active,record){
    failure=null;
    if(!active.computerOnly||!record.computerOnly||!active.interactiveWeb||active.networkResume||
        !admit(record.source,record)||active.binding?.focus!=='work'||active.binding.projectId!==record.entryProject.projectId||
        contextKey(record.entryProject)!==contextKey(project()))return;
    const binding={owner:active,sessionId:active.sessionId,projectId:active.binding.projectId,project:contextKey(project()),route:route()};
    if(valid(binding))armed=binding;
  }
  function permits(agent){
    return valid(armed)&&(agent?.session?.id??agent?.id)===armed.sessionId;
  }
  function disposeClient(resource){
    resource.controller.abort();
    const done=Promise.resolve(resource.client).then(client=>client?.close()).catch(()=>{}).finally(()=>closing.delete(done));
    closing.add(done);
    return done;
  }
  function clearImage(r){
    r.image?.data.fill(0);
    r.image=null;
  }
  function finish(r,text='',cancel=false,reason='computer_stopped'){
    if(!r||r!==run)return;
    run=null;armed=null;
    ++revision;notice=text;
    r.owner.signal.removeEventListener('abort',r.onAbort);
    clearImage(r);
    r.pending?.trace.host(reason==='computer_timeout'?'timeout':'stopped');
    r.pending?.reject(Error(reason));
    r.pending=null;
    if(r.reservation){
      // Even if a late response arrives, a stopped run cannot clear its marker.
      review=r.reservation;
      enabled=false;
      notice=computerReasonText('input_uncertain');
      dismissGuide();
    }
    const stopped=disposeClient(r);
    if(cancel&&requests.active===r.owner&&!r.owner.cancelled)void requests.cancel(r.owner.id).catch(()=>{});
    return stopped;
  }
  function current(r){
    if(!r||run!==r||!valid(r))throw Error('computer_stopped');
    r.controller.signal.throwIfAborted();
  }
  function expire(){
    if(!run){
      const a=requests.active;
      if(a?.computerOnly&&!a.cancelled&&(armed&&!valid(armed)||a.computerPreparing&&now()-lastSeen>heartbeatMs)){
        armed=null;
        notice='控制窗口失联或上下文已变化，电脑操作已停止。';++revision;
        void requests.cancel(a.id).catch(()=>{});
      }
      return;
    }
    if(!valid(run))finish(run,'控制窗口失联或上下文已变化，电脑操作已停止。',true);
    else if(run.pending&&run.pending.question.expiresAt<=now())finish(run,computerReasonText('timeout'),true,'computer_timeout');
  }
  const timer=setInterval(()=>{try{expire();}catch{finish(run,'电脑操作已停止。',true);}},500);
  timer.unref();
  function status(){
    const selected=models.active(),why=reason();
    const provider=providerLabels[selected.id]??selected.id;
    let host='';
    if(selected.baseUrl){try{host=new URL(selected.baseUrl).host;}catch{}}
    const preparing=requests.active?.computerPreparing&&!requests.active.cancelled;
    return {instanceId,review,enabled,available,eligible:!why,reason:why,model:selected.model,provider:host?provider+' · '+host:provider,
      vision:supportsComputerVision(selected),active:!!(run||armed||preparing),runId:run?.id??null,app:run?.app?.name??'',
      permission:run?.readAllowed?(run.titlesOnly?'本轮仅读取窗口标题，截图另行确认':'本轮可读取窗口，截图与输入另行确认'):'',
      question:run?.pending?.question??null,previewId:run?.image?.id??null,notice,revision};
  }
  function approve(r,kind,summary,target){
    current(r);
    if(r.pending)throw Error('computer_busy');
    const {promise,resolve,reject}=Promise.withResolvers();
    const question={questionId:randomUUID(),kind,app:r.app.name,...(target?{target}:{}),
      summary:summary+'\n'+r.app.authorization.executablePath,expiresAt:now()+questionMs};
    r.pending={question,resolve,reject,trace:diagnostics.begin(question.questionId,kind)};
    ++revision;
    return promise;
  }
  async function execute(args,exec){
    if(!permits(exec.agent)||!exec.callId)throw Error('computer_unavailable');
    if(run?.busy||setup)throw Error('computer_busy');
    if(!run){
      const r={...armed,id:randomUUID(),controller:new AbortController(),vision:supportsComputerVision(models.active()),calls:new Set(),receipts:new Map()};
      lastAnswer=null;
      run=r;
      r.onAbort=()=>finish(r,'本次电脑操作已停止。');
      r.owner.signal.addEventListener('abort',r.onAbort,{once:true});
    }
    const r=run;
    current(r);
    if(r.calls.has(exec.callId)||r.calls.size>=24)throw Error('computer_duplicate_or_limit');
    r.calls.add(exec.callId);
    r.busy=true;notice='正在核对应用和窗口。';++revision;
    const signal=AbortSignal.any([r.controller.signal,exec.signal]);
    const aborted=()=>finish(r,'本次电脑操作已停止。');
    exec.signal.addEventListener('abort',aborted,{once:true});
    try{
      signal.throwIfAborted();
      clearImage(r);
      r.client??=native.connect(r.controller.signal);
      const client=await r.client;
      const call=async(method,params,scope=signal)=>{
        current(r);scope.throwIfAborted();
        const write=method==='setValue'||method==='invoke';
        if(write){
          try{r.reservation=journal.begin(method==='setValue'?'fill':'click');}
          catch{throw Error('computer_review_unavailable');}
          dispatching=r;
        }
        let result;
        try{result=await client.request(method,params,scope);}
        catch(error){
          // This specific native rejection is guaranteed to precede dispatch.
          // The same error from the subsequent observation is NOT proof of that.
          if(write&&error.code==='STALE_SNAPSHOT'&&run===r){
            journal.clear(r.reservation.id);
            r.reservation=null;
          }
          throw error;
        }
        current(r);scope.throwIfAborted();
        return result;
      };
      const value=await performComputerAction({args,run:r,call,signal,isPractice:native.isPractice,
        waitForPoll:(ms,scope,phase)=>{
          current(r);
          const waiting=phase==='chrome'?'Chrome 暂时只显示浏览器外框，正在等待网页控件。':'正在等待窗口控件加载并核对目标。';
          if(notice!==waiting){notice=waiting;++revision;}
          return waitForPoll(ms,scope);
        },
        approve:(kind,summary,target)=>approve(r,kind,summary,target),
        saveImage:({data,mediaType})=>{
          current(r);
          if(!Buffer.isBuffer(data)||!data.length||data.length>2*1024*1024||!['image/png','image/jpeg'].includes(mediaType))
            throw Error('computer_invalid_window_image');
          r.image={data,mediaType,callId:exec.callId,id:randomUUID()};
          return r.image.id;
        }});
      current(r);
      notice=value.dispatched?(value.message||'已在练习应用中操作并重读窗口。'):r.image?'已获取本次窗口截图。':
        args.action==='windows'?'已读取可见窗口标题。':value.wait?.reason==='chrome_page_pending'?
          'Chrome 仍未提供网页控件，本次只读。请核对网页是否已显示，再重新读取。':value.wait?.status==='timeout'?
          '未等到稳定且可操作的目标，本次只读。请核对窗口和控件名称。':'已读取窗口控件。';
      const text=JSON.stringify(value);
      r.receipts.set(exec.callId,digest(text));
      if(r.reservation){
        if(!value.dispatched)throw Error('computer_input_uncertain');
        journal.clear(r.reservation.id);
        r.reservation=null;
      }
      return text;
    }catch(error){
      const code=r.reservation?'input_uncertain':computerReason(error);
      const message=computerReasonText(code);
      // A failure is not an authorization. Keep just a one-turn match for
      // the canonical Harness error, separate from the live run and images.
      if((run===r||code==='denied')&&valid(r)){
        const {owner,sessionId,projectId,project,route}=r;
        failure={owner,sessionId,projectId,project,route,callId:exec.callId,hash:digest('Error: '+message),code};
      }
      await finish(r,message);
      throw Error(message);
    }finally{
      if(dispatching===r)dispatching=null;
      exec.signal.removeEventListener('abort',aborted);
      r.busy=false;++revision;
    }
  }
  function allowsReceipt({sessionId,requestId,selected,callId,receipt,signal}){
    const r=run;
    return !!r&&valid(r)&&!r.busy&&!signal?.aborted&&sessionId===r.sessionId&&requestId===r.owner.id&&
      typeof receipt==='string'&&r.receipts.get(callId)===digest(receipt)&&routeKey(selected)===routeKey(models.active());
  }
  function readFailure({sessionId,requestId,selected,callId,receipt,signal}){
    const f=failure;
    if(!f||run||!valid(f)||signal?.aborted||sessionId!==f.sessionId||requestId!==f.owner.id||
       callId!==f.callId||typeof receipt!=='string'||receipt.length>1024||f.hash!==digest(receipt)||
       !selected||routeKey(selected)!==routeKey(models.active()))return;
    return f.code;
  }
  function readImage(request){
    const frame=run?.image;
    if(!frame||frame.callId!==request.callId||!allowsReceipt(request))return null;
    return {data:frame.data,mediaType:frame.mediaType};
  }
  function dismissGuide(){
    if(guide){disposeClient(guide);guide=null;}
  }
  // A guide is owned by its native connection. Keep just that connection
  // until the OS grant, an explicit dismissal, teardown or a bounded timeout.
  async function followGuide(op,client,permission){
    const signal=op.controller.signal;
    try{
      for(let i=0;i<120;i++){
        await sleep(1000,null,{signal,ref:false});
        if(guide!==op)return;
        const {permissions}=await client.request('getCapabilities',{},signal);
        if(guide!==op)return;
        if(permissions[permission]){
          notice=permission==='accessibility'?'系统显示辅助功能已开启。需要截图时请再次检查系统权限。':'系统显示屏幕录制已开启。';
          ++revision;
          return;
        }
      }
      if(guide===op){notice='系统授权等待超时，请在设置完成后重新检查权限。';++revision;}
    }catch{if(guide===op){notice='请再次检查系统权限。';++revision;}}
    finally{if(guide===op)dismissGuide();}
  }
  async function control(body){
    if(disposed)throw Error('computer_closed');
    const {action}=body;
    // A UI report cannot renew a grant, trigger expiry, or change state.
    if(action==='diagnostic'){
      const prompt=run?.pending;
      if(!prompt||run.id!==body.runId||prompt.question.questionId!==body.questionId||
          prompt.question.expiresAt<=now()||!valid(run))throw Error('computer_expired');
      prompt.trace.report(body);
      return {ok:true};
    }
    expire();
    if(action==='status'){lastSeen=now();return status();}
    if(action==='acknowledge'){
      if(!review||review.id!==body.id)throw Error('computer_expired');
      if(dispatching||closing.size)throw Error('computer_busy');
      journal.clear(review.id);
      review=null;
      ++revision;notice='已记录手动核对。电脑操作保持关闭，不会重新执行。';
      return status();
    }
    if(action==='disable'||action==='stop'||action==='revoke'){
      lastAnswer=null;failure=null;
      dismissGuide();
      if(action==='disable')enabled=false;
      armed=null;
      const message=action==='disable'?'电脑操作已关闭。':action==='revoke'?'当次授权已撤销。':'电脑操作已停止。';
      if(run)finish(run,message,true);
      else if(requests.active?.computerOnly&&!requests.active.cancelled)void requests.cancel(requests.active.id).catch(()=>{});
      if(setup){disposeClient(setup);setup=null;}
      ++revision;notice=review?computerReasonText('input_uncertain'):message;
      await Promise.allSettled([...closing]);
      return status();
    }
    if(action==='enable'){
      if(reason())throw Error('computer_unavailable');
      if(!enabled&&requests.active&&!requests.active.computerOnly)throw Error('bot_busy');
      if(!enabled){enabled=true;notice='仅本次启动有效。每次请求都需要重新授权。';++revision;}
      lastSeen=now();
      return status();
    }
    if(!enabled||reason())throw Error('computer_disabled');
    if(action==='answer'||action==='preview'){
      if(action==='answer'&&lastAnswer&&lastAnswer.expiresAt>now()&&
          lastAnswer.runId===body.runId&&lastAnswer.questionId===body.questionId&&['allow','deny'].includes(body.decision)){
        throw Object.assign(Error('computer_expired'),{acceptedDecision:lastAnswer.decision});
      }
      const r=run;
      if(!r||r.id!==body.runId||!valid(r))throw Error('computer_expired');
      if(action==='preview'){
        if(!r.image||body.previewId!==r.image.id)throw Error('computer_expired');
        return {url:'data:'+r.image.mediaType+';base64,'+r.image.data.toString('base64')};
      }
      const prompt=r.pending;
      if(!prompt||prompt.question.questionId!==body.questionId||!['allow','deny'].includes(body.decision))throw Error('computer_expired');
      lastAnswer={runId:r.id,questionId:prompt.question.questionId,decision:body.decision,expiresAt:prompt.question.expiresAt};
      r.pending=null;++revision;
      prompt.trace.host(body.decision);
      if(body.decision==='allow')prompt.resolve();
      else{prompt.reject(Error('computer_denied'));finish(r,computerReasonText('denied'));}
      return status();
    }
    if(!['permissions','practice','reveal'].includes(action))throw Error('computer_invalid_request');
    if(requests.active||run||setup)throw Error('computer_busy');
    if(action!=='reveal')dismissGuide();
    let practiceOpened=false;
    const op={controller:new AbortController()};
    setup=op;
    try{
      const signal=op.controller.signal;
      if(action==='practice'){const message=await native.practice(signal);signal.throwIfAborted();notice=message;practiceOpened=true;}
      else{
        op.client=native.connect(signal);
        const client=await op.client;
        signal.throwIfAborted();
        const {permission,message}=action==='reveal'?{message:await client.reveal()}:await client.permissions();
        signal.throwIfAborted();
        notice=message;
        if(permission){guide=op;setup=null;void followGuide(op,client,permission);}
      }
    }catch(error){if(setup===op)notice=publicReason(error);}
    finally{
      if(setup===op){setup=null;await disposeClient(op);}
      ++revision;
    }
    return action==='practice'?{...status(),practiceOpened}:status();
  }
  return {admit,arm,permits,execute,control,readImage,allowsReceipt,readFailure,hasReview:()=>!!review,
    async end(owner){
      if(failure?.owner===owner)failure=null;
      if(armed?.owner===owner)armed=null;
      if(run?.owner===owner)await finish(run,'本轮已结束，应用授权和截图已清除。');
    },
    async close(){
      disposed=true;enabled=false;armed=null;failure=null;clearInterval(timer);
      // Mark the owning request cancelled before yielding for native teardown
      // or the log flush. A rejected pending prompt must not start a reply.
      finish(run,'',true);dismissGuide();
      if(setup){disposeClient(setup);setup=null;}
      await Promise.allSettled([...closing,diagnostics.flush()]);
    }};
}
