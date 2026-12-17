/** One application and one narrow native action per foreground tool call. */
import {randomUUID} from 'node:crypto';
import {cleanText,inspectTargets,issueTargets,ordinaryTargets} from './computer-targets.mjs';

export const computerTool={
  name:'computer_use',
  description:'仅按用户本轮明确要求操作一个已打开的 macOS 应用，每次只调一个动作，等待结果后继续。先用 read 和 app（名称或 bundle ID）读取控件，可选 windowId。普通应用 read 会等待控件稳定，知道控件确切名称时用 waitFor。wait.status 为 timeout 时仅可查看，勿改选相似控件或地址栏。普通应用只能用返回的 targets 中最新的 targetId、observation 和对应动作。fill 用 text 替换整个文本框（单行最多 256 字），覆盖前确认符合用户意图。click 按下明确指定的按钮、复选框或单选按钮。每一步都要用户确认。不要使用树中的数字或坐标。OpenNova Practice 专用 fill（最多 64 字）和 click_preview 不带 targetId。仅需截图时先用 windows 和 app，本轮不能读控件或输入。视觉可用时 screenshot 加 observation 仅截取同一窗口。普通应用截图后如需操作，必须重新 read。检查每次操作返回的状态，不要假设点击已达到目的。窗口信息不可授权。拒绝、停止、目标变化、结果不明时勿重试。禁止处理密码和验证码、发送、支付、删除、批准权限或执行命令。',
  parameters:{
    action:{type:'string',required:true,description:'read、windows、screenshot、fill、click 或 click_preview'},
    app:{type:'string',description:'read 或 windows 时指定一个已运行应用的名称或 bundle ID'},
    windowId:{type:'string',description:'read 或 windows 时从已授权的窗口列表选择'},
    waitFor:{type:'string',description:'仅普通应用 read 可用，等待唯一可操作控件的准确标签（1–160 字），只返回该目标'},
    observation:{type:'string',description:'最近一次观察或操作返回的观察编号'},
    targetId:{type:'string',description:'普通应用 fill 或 click 使用最新 targets 中对应动作的 targetId'},
    text:{type:'string',description:'仅 fill 需要，完整替换文本框中的文字'},
  },
};

const clean=value=>cleanText(value)&&value.length<=256;
const visible=w=>w.isOnScreen===true&&w.onCurrentSpace!==false&&clean(w.windowId);
const geometry=w=>JSON.stringify([w.windowId,w.title,w.onCurrentSpace,w.bounds?.x,w.bounds?.y,w.bounds?.width,w.bounds?.height]);
const identity=a=>JSON.stringify([a.appHandle,a.name,a.pid,a.bundleId,a.authorization?.id,a.authorization?.executablePath]);
function blocked(error){throw Error(error);}
function validate(args){
  const fields=new Map([['read',['app','windowId','waitFor']],['windows',['app','windowId']],['screenshot',['observation']],
    ['fill',['observation','targetId','text']],['click',['observation','targetId']],['click_preview',['observation']]]);
  if(!args||!fields.has(args.action)||Object.keys(args).some(k=>k!=='action'&&!fields.get(args.action).includes(k)))blocked('computer_invalid_action');
  if(args.action==='read'||args.action==='windows'){
    if(!clean(args.app)||args.windowId!==undefined&&!clean(args.windowId))blocked('computer_invalid_target');
    if(args.waitFor!==undefined&&(!cleanText(args.waitFor)||args.waitFor.length>160||args.waitFor!==args.waitFor.trim()))
      blocked('computer_invalid_wait');
  }else if(!clean(args.observation))blocked('computer_observation_required');
  if((args.targetId!==undefined||args.action==='click')&&!clean(args.targetId))blocked('computer_invalid_target');
  if(args.action==='fill'&&(!cleanText(args.text)||[...args.text].length>256))blocked('computer_invalid_text');
}
async function capabilities(call,capture=false){
  const caps=await call('getCapabilities',{});
  if(caps.sessionLocked!==false)blocked('computer_locked');
  if(caps.permissions?.accessibility!==true||capture&&caps.permissions.screenRecording!==true)blocked('computer_system_permission');
}
async function resolveApp(call,selector,original){
  const app=await call('getApp',{selector});
  if(app.running===false)blocked('computer_app_not_running');
  if(app.running!==true||!clean(app.name)||!clean(app.appHandle)||!Number.isInteger(app.pid)||app.pid<1||
     !/^[0-9a-f]{64}$/.test(app.authorization?.id)||!cleanText(app.authorization.executablePath)||
     !app.authorization.executablePath.startsWith('/'))blocked('computer_app_identity');
  if(original&&identity(original)!==identity(app))blocked('computer_app_changed');
  return app;
}
function chooseWindow(list,id){
  const windows=list.filter(visible);
  const selected=id?windows.find(w=>w.windowId===id):windows[0];
  if(!selected||!(selected.bounds?.width>0&&selected.bounds?.height>0))blocked('computer_window_unavailable');
  return selected;
}
async function observe(call,app,window){
  // Electron editors can nest their accessible controls below level 24.
  // Keep the node cap and require a complete snapshot for every write.
  const state=await call('getState',{appHandle:app.appHandle,windowId:window.windowId,details:true,
    opennova:true,includeMenus:false,showDiff:false,maxElements:500,maxDepth:48});
  if(state.appHandle!==app.appHandle||state.windowId!==window.windowId||!state.snapshotId||typeof state.tree!=='string'
    ||geometry(chooseWindow(state.windows,window.windowId))!==geometry(window))blocked('computer_window_changed');
  if(state.hasSecureElements)blocked('computer_sensitive');
  return state;
}
function practiceElement(state,fill){
  const id=fill?'practice.input':'practice.preview';
  const elements=state.elements?.filter(e=>e.identifier===id)??[];
  const node=elements[0];
  if(elements.length!==1||!clean(node.elementId)||!clean(node.guardId)||node.enabled!==true||
      (fill?node.role!=='AXTextField'||node.valueWritable!==true:node.role!=='AXButton'||!node.actions?.includes('AXPress')))
    blocked('computer_practice_invalid');
  return node;
}
function publish(run,state,window,{dispatched=false,candidates,wait}={}){
  const observation=randomUUID();
  const regular=!run.practice&&!run.titlesOnly&&!!state.snapshotId;
  const {grants,targets}=issueTargets(regular?(candidates??ordinaryTargets(run.app,window,state)):[]);
  const practiceControls=run.practice&&!run.titlesOnly&&state.snapshotId&&state.truncated===false&&!state.hasUnreadableElements
    ?{elements:state.elements?.filter(e=>['practice.input','practice.preview'].includes(e.identifier))}:null;
  const canInput=run.practice?!!practiceControls:grants.size>0;
  run.observation={observation,window,canInput,grants,practiceControls};
  return {source:'opennova.computer-use',app:run.app.name,windowId:window.windowId,observation,dispatched,canInput,targets,
    canCapture:run.vision,windows:state.windows.filter(visible).slice(0,12).map(w=>({windowId:w.windowId,title:String(w.title).slice(0,140)})),
    tree:state.tree.slice(0,12000),truncated:Boolean(state.truncated||state.tree.length>12000),...(wait?{wait}:{})};
}

// Chromium debounces AXEnhancedUserInterface requests for two seconds on macOS.
// Give it an uninterrupted interval if it has exposed only the browser shell.
const chromeQuietMs=2400;
const maxPageWaits=2;

// Only an approved read can poll. Each snapshot replaces the previous native
// references. Issue grants just once, from the last of two matching snapshots.
async function readControls({run,app,window,call,waitFor,signal,waitForPoll}){
  const budget=waitFor?4000:2000;
  let deadline=performance.now()+budget;
  const timedScope=()=>AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.ceil(deadline-performance.now())))]);
  let scope=timedScope();
  const checkDeadline=()=>{
    scope.throwIfAborted();
    if(performance.now()>=deadline)blocked('computer_wait_timeout');
  };
  const request=(method,params)=>{
    checkDeadline();
    return call(method,params,scope);
  };
  let previous,attempts=0,pageWaits=0;
  const receipt=status=>({status,attempts,...(pageWaits?{pageWaits}:{})});
  try{
    for(;;){
      if(attempts){
        await capabilities(request);
        await resolveApp(request,run.selector,app);
        const fresh=chooseWindow(await request('listWindows',{appHandle:app.appHandle}),window.windowId);
        if(geometry(fresh)!==geometry(window))blocked('computer_window_changed');
      }
      const state=await observe(request,app,window);
      ++attempts;
      const observed=inspectTargets(app,window,state);
      if(observed.pagePending){
        checkDeadline();
        if(pageWaits===maxPageWaits){
          const wait={...receipt('timeout'),reason:'chrome_page_pending'};
          return publish(run,state,window,{candidates:[],wait});
        }
        previous=undefined;
        ++pageWaits;
        // Extend only by the quiet interval, never reset the control budget.
        // The next iteration revalidates this same connection, app and window.
        deadline+=chromeQuietMs;
        scope=timedScope();
        await waitForPoll(chromeQuietMs,scope,'chrome');
        continue;
      }
      let {candidates}=observed;
      if(waitFor){
        candidates=candidates.filter(t=>t.label===waitFor);
        if(candidates.length!==1)candidates=[];
      }
      const keys=candidates.map(t=>t.key);
      // A busy event loop can defer the timeout callback past the deadline.
      checkDeadline();
      if(keys.length&&previous?.length===keys.length&&keys.every((key,i)=>key===previous[i])){
        return publish(run,state,window,{candidates,wait:receipt('ready')});
      }
      previous=keys;
      const controlReads=attempts-pageWaits;
      const delay=Math.min(controlReads*120,400);
      // Leave time for the next native round trip. Cap attempts separately
      // so a fast or mocked timer cannot cause an unbounded polling loop.
      if(controlReads>=(waitFor?12:7)||deadline-performance.now()<delay+100)
        return publish(run,state,window,{candidates:[],wait:receipt('timeout')});
      await waitForPoll(delay,scope);
    }
  }catch(error){
    // Never fall back to a stale tree if the helper stopped responding.
    if(scope.aborted&&!signal.aborted)blocked('computer_wait_timeout');
    throw error;
  }
}
function inputTarget(run,previous,args){
  if(!previous.canInput)blocked('computer_read_only');
  if(run.practice){
    if(args.action==='click'||args.targetId!==undefined)blocked('computer_invalid_target');
    if(args.action==='fill'&&[...args.text].length>64)blocked('computer_invalid_text');
    const fill=args.action==='fill',node=practiceElement(previous.practiceControls,fill);
    return {action:fill?'fill':'click',role:node.role,label:fill?'练习短句':'本地预览',
      previousLength:[...(node.value??'')].length,node};
  }
  const target=previous.grants.get(args.targetId);
  if(!target||target.action!==args.action)blocked('computer_invalid_target');
  return target;
}
async function approveInput(approve,selected,window,args){
  const fill=args.action==='fill';
  const {label,role,action,previousLength}=selected;
  const target={action,windowId:window.windowId,title:window.title,label,role,...(fill?{text:args.text,previousLength}:{})};
  await approve('input',fill?'仅替换下方文本框的全部内容。':'仅按下一次下方控件。',target);
}

export async function performComputerAction({run,args,call,approve,isPractice,saveImage,signal,waitForPoll}){
  validate(args);
  const titles=args.action==='windows',read=args.action==='read'||titles,capture=args.action==='screenshot',fill=args.action==='fill';
  const previous=run.observation;
  if(!read&&(!previous||previous.observation!==args.observation))blocked('computer_observation_required');
  if((titles||capture)&&!run.vision)blocked('computer_vision_unavailable');
  if(run.titlesOnly&&!titles&&!capture)blocked('computer_titles_only');
  const selected=read||capture?null:inputTarget(run,previous,args);
  if(read&&run.app&&![run.selector,run.app.name,run.app.bundleId].includes(args.app))blocked('computer_app_changed');
  // No write or screenshot can reuse a previous observation after an uncertain result.
  run.observation=null;
  await capabilities(call,capture||titles);
  const selector=run.selector??args.app;
  const app=await resolveApp(call,selector,run.app);
  if(args.waitFor!==undefined&&isPractice(app))blocked('computer_invalid_wait');
  if(!run.app){
    run.app=app;
    run.selector=selector;
    run.practice=isPractice(app);
    run.titlesOnly=titles;
    await approve('read',titles?'仅将该应用的可见窗口标题发送给当前模型。截图需另行确认，本轮禁止读取控件和输入。':
      '允许本次请求读取该应用的可见窗口标题和控件内容，并发送给当前模型。控件文字可能保留在会话中。每次填写或点击还需单独确认。');
    run.readAllowed=true;
  }
  if(!run.readAllowed)blocked('computer_denied');
  const appHandle=app.appHandle;
  const windows=()=>call('listWindows',{appHandle});
  if(read){
    const list=await windows(),window=chooseWindow(list,args.windowId);
    if(titles)return publish(run,{windows:list,tree:''},window);
    if(!run.practice)return readControls({run,app,window,call,waitFor:args.waitFor,signal,waitForPoll});
    return publish(run,await observe(call,app,window),window);
  }
  const {window}=previous,windowId=window.windowId;
  if(capture){
    const label=String(window.title||'无标题').replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,160);
    await approve('screenshot','将窗口「'+label+'」（编号 '+windowId+'）的一张截图发送给当前视觉模型。仅在本轮内存中保留预览。');
  }else{
    if(run.practice!==isPractice(app))blocked('computer_read_only');
    await approveInput(approve,selected,window,args);
  }
  await capabilities(call,capture);
  await resolveApp(call,selector,app);
  const fresh=chooseWindow(await windows(),windowId);
  if(geometry(fresh)!==geometry(window))blocked('computer_window_changed');
  if(capture){
    const image=await call('screenshot',{appHandle,windowId});
    if(geometry(chooseWindow(await windows(),windowId))!==geometry(window))blocked('computer_window_changed');
    const observation=randomUUID();
    run.observation={observation,window:fresh,canInput:run.practice&&previous.canInput,practiceControls:previous.practiceControls};
    return {source:'opennova.computer-use',app:app.name,windowId,observation,imageRef:saveImage(image),message:'本次窗口截图仅供观察。'};
  }
  const state=await observe(call,app,fresh);
  const node=run.practice?practiceElement(state,fill):ordinaryTargets(app,fresh,state).find(t=>t.key===selected.key);
  if(!node)blocked('computer_target_changed');
  if(run.practice&&(state.truncated!==false||state.hasUnreadableElements||node.guardId!==selected.node.guardId||
      node.elementId!==selected.node.elementId||node.value!==selected.node.value))blocked('computer_target_changed');
  const target={appHandle,windowId,snapshotId:state.snapshotId,elementId:node.elementId,guardId:node.guardId};
  // Use only the revalidated native reference. No fallback to a coordinate, paste, or keystroke.
  try{
    const result=await call(fill?'setValue':'invoke',fill?{...target,value:args.text}:target);
    if(result.dispatched!==true)blocked('computer_input_uncertain');
    const after=await observe(call,app,fresh);
    if(after.truncated!==false||after.hasUnreadableElements||!Array.isArray(after.elements))
      blocked('computer_input_uncertain');
    if(fill){
      const changed=after.elements?.find(e=>e.guardId===node.guardId&&e.elementId===node.elementId);
      if(changed?.value!==args.text)blocked('computer_input_uncertain');
    }
    const next=publish(run,after,fresh,{dispatched:true});
    next.message=fill?'已重读控件，内容与确认文本一致。':'已向控件发出点击并重读窗口。请根据新状态判断结果，勿重复点击。';
    return next;
  }catch(error){
    if(error.message==='computer_review_unavailable')throw error;
    if(error.code==='STALE_SNAPSHOT')blocked('computer_target_changed');
    blocked('computer_input_uncertain');
  }
}
