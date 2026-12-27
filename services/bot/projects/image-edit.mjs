/** Ordinary film projects only. The workbench owns the conversation, the host owns each export. */
import {createHash,randomUUID} from 'node:crypto';
import {checkedMediaFile,projectPath} from '../images/generator.mjs';
import {analyzeSplitImage} from '../images/split-vision.mjs';
import {assertImageDirectory,bindImageFiles,restoreImageDirectory} from '../images/image-directory.mjs';
import {applyRelabel,createSplitExporter,prepareRelabel} from '../images/split-export.mjs';

const invalid=()=>{throw Error('image_edit_invalid');};
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(id);
const digest=input=>createHash('sha256').update(JSON.stringify(input)).digest('hex');
const allowed={
  start:['brief','files','allowVision'],swap:['index'],confirm:['index','axis','first'],
  adjust:['index','brief','allowVision'],retry:['index','allowVision'],open:[],
};

function view(w){
  if(!w)return {workflow:null};
  const {projectId,directory,brief,revision,status,history}=w;
  const groups=w.groups.map(({index,name,path,sha256,width,height,status,reason,plan,pieces,moves})=>({
    index,name,path,sha256,width,height,status,reason,axis:plan?.axis,followup:plan?.followup,
    pieces:moves?[]:pieces.map(({label,path,name,width,height,sha256})=>({label,path,name,width,height,sha256}))
      .sort((a,b)=>Number(b.label==='前状态')-Number(a.label==='前状态')),
  }));
  return {workflow:{projectId,directory,brief,revision,status,history,groups}};
}
function briefOf(value){
  if(typeof value!=='string'||!value.trim()||Array.from(value.trim()).length>1000)invalid();
  return value.trim();
}
function selectedGroups(w,body,text){
  if(body.index!==undefined){
    if(!Number.isInteger(body.index)||!w.groups[body.index])invalid();
    return [w.groups[body.index]];
  }
  if(body.action!=='adjust')invalid();
  const indices=new Set();
  for(const m of text.matchAll(/(?:第\s*([0-9一二三四五六七八九十两]+)\s*[组张幅]|图\s*([0-9一二三四五六七八九十两]+))/g)){
    const raw=m[1]||m[2],digits='零一二三四五六七八九十';
    const n=Number(raw)||(raw==='两'?2:raw==='二十'?20:raw.length===2&&raw.startsWith('十')?10+digits.indexOf(raw[1]):digits.indexOf(raw));
    if(!w.groups[n-1])invalid();
    indices.add(n-1);
  }
  if(indices.size)return Array.from(indices,n=>w.groups[n]);
  if(w.groups.length===1||/所有|全部|每[张组幅]|都要|全都/.test(text))return w.groups;
  throw Error('image_edit_choose_group');
}
function halves(axis,first){
  const full={left:0,top:0,right:10000,bottom:10000};
  return {intent:'split',axis,first,regions:[
    {...full,[axis==='x'?'right':'bottom']:5000},
    {...full,[axis==='x'?'left':'top']:5000},
  ]};
}
function message(error) {
  const code=error?.code||error?.message||'';
  if(/image_edit_source_changed|image_reference_changed|invalid_project_media_path|ENOENT|source_changed/.test(code))
    return '素材缺失或内容已变更，请核对原文件后重试。';
  if(/unavailable|runtime_changed|snapshot_changed/.test(code))return '项目目录或本地图片运行环境不可用，请检查后重试。';
  if(/limit_exceeded|too_large|invalid_image_file/.test(code))return '图片尺寸或文件大小超出限制，请更换素材。';
  if(/invalid_media|unsupported|decode|animated|image_format/.test(code))return '无法读取这张图片，请使用静态 PNG、JPG 或 WebP。';
  if(/EEXIST|exists|conflict/.test(code))return '保存位置已有其他文件，未覆盖。请核对后重试。';
  return '未能完成本组处理，请检查素材和目录权限后重试。';
}

function prepareAction(w,body){
  const {action}=body;
  const text=action==='start'||action==='adjust'?briefOf(body.brief):'';
  const targets=action==='start'?w.groups:selectedGroups(w,body,text);
  const correction=action==='adjust'&&/(?:前后|顺序|状态).{0,5}(?:对调|互换|反了|颠倒|弄反|调换|交换)|(?:对调|交换|互换|颠倒|调换).{0,4}前后/.test(text);
  for(const g of targets){
    if(g.moves&&action!=='retry')throw Error('image_edit_changed');
    if(action==='swap'||correction){
      if(!['before','after'].includes(g.plan?.first)||g.pieces.length!==2||g.status!=='ready')invalid();
      prepareRelabel(w,g,g.plan.first==='before'?'after':'before');
      g.status='saving';
    }else if(action==='confirm'){
      if(g.status!=='confirm'||!['x','y'].includes(body.axis)||!['before','after'].includes(body.first))invalid();
      if(g.pieces.length){
        if(g.plan?.axis!==body.axis)invalid();
        prepareRelabel(w,g,body.first);
      }else{
        g.plan=halves(body.axis,body.first);
        g.slots=[];
      }
      g.status='saving';
    }else if(action==='retry'&&g.status==='failed'&&(g.moves||g.failedSave)){
      g.status='saving';
      // A definitive executor failure cannot be replayed. Keep already published siblings.
      if(g.failedSlot!==undefined)delete g.slots[g.failedSlot];
    }else{
      if(body.allowVision!==true)throw Error('image_edit_vision_consent');
      if(action==='retry'&&!['failed','confirm'].includes(g.status))invalid();
      g.instruction=text||g.instruction||w.brief;
      g.status='pending';
    }
    delete g.reason;delete g.failedSave;delete g.failedSlot;
  }
  const which='第 '+(targets[0].index+1)+' 组';
  const command=text||(action==='swap'?which+'前后互换。':action==='confirm'?which+'确认排列及顺序。':'重新处理'+which+'。');
  w.history.push({text:command,at:Date.now()});
}

export function createImageEditService(deps){
  const {ops,projects,readNative,providerRef,getRuntime,events}=deps;
  const db=ops.db,active=new Map(),controller=new AbortController();
  const {signal}=controller;
  const exporter=createSplitExporter(deps);
  db.exec(`CREATE TABLE IF NOT EXISTS opennova_image_edit(project_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS opennova_image_edit_action(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, fingerprint TEXT NOT NULL);`);
  const read=db.prepare('SELECT body FROM opennova_image_edit WHERE project_id=?');
  const save=db.prepare('INSERT INTO opennova_image_edit VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET body=excluded.body');
  const prior=db.prepare('SELECT * FROM opennova_image_edit_action WHERE id=?');
  const register=db.prepare('INSERT INTO opennova_image_edit_action VALUES (?,?,?)');
  const load=id=>JSON.parse(read.get(id)?.body||'null');

  function persist(w){
    w.revision++;
    save.run(w.projectId,JSON.stringify(w));
  }

  async function processGroup(w,g){
    assertImageDirectory(projects,w);
    if(g.status==='pending'){
      g.status='reading';persist(w);
      const bytes=await exporter.preview(w,g,signal);
      signal.throwIfAborted();
      const plan=await analyzeSplitImage({readNative,providerRef:w.providerRef,signal,bytes,mime:'image/jpeg',
        filename:'image-'+(g.index+1)+'.jpg',index:g.index,total:w.groups.length,brief:g.instruction,previous:g.plan});
      signal.throwIfAborted();
      assertImageDirectory(projects,w);
      if(!plan.regions){
        // An inconclusive follow-up must not destroy an already delivered pair.
        g.status=g.pieces.length===2&&g.plan?.first!=='unknown'?'ready':
          plan.intent==='edit'?'edit':plan.intent==='skip'?'skipped':'confirm';
        g.reason=plan.reason||(plan.intent==='skip'?'本次未要求处理这张图。':'请核对这组图片。');
        return;
      }
      g.plan=plan;g.slots=[];g.pieces=[];g.status='saving';persist(w);
    }
    if(g.moves)applyRelabel(w,g,ops);
    else await exporter.savePieces(w,g,()=>persist(w),signal);
    g.status=g.plan.first==='unknown'&&g.pieces.length===2?'confirm':'ready';
    g.reason=g.status==='confirm'?'已按画面位置裁切，请确认前后顺序。':g.plan.reason;
  }

  async function execute(w){
    for(const g of w.groups){
      if(!['pending','saving'].includes(g.status))continue;
      signal.throwIfAborted();
      try {await processGroup(w,g);}
      catch(error){
        if(signal.aborted)return;
        g.failedSave=g.status==='saving';
        if(g.failedSave&&!g.moves&&error.definitive){
          const slot=g.slots?.findIndex(s=>s&&!s.piece);
          if(slot>=0)g.failedSlot=slot;
        }
        g.status='failed';g.reason=message(error);
      }
      persist(w);
    }
    w.status='ready';persist(w);
    events?.publish('delivery.updated',{projectId:w.projectId});
  }
  function schedule(w,restoring=false){
    if(active.has(w.projectId))throw Error('image_edit_busy');
    const work=Promise.resolve().then(()=>{
      if(restoring)restoreImageDirectory(projects,w);
      return execute(w);
    }).catch(()=>{
      if(signal.aborted)return;
      for(const g of w.groups)if(['pending','reading','saving'].includes(g.status)){
        g.status='failed';g.reason='处理意外中断，请重试本组。';
      }
      w.status='ready';persist(w);
    }).finally(()=>active.delete(w.projectId));
    active.set(w.projectId,work);
  }

  function recover(){
    const rows=db.prepare("SELECT body FROM opennova_image_edit WHERE json_extract(body,'$.status')='running'").all();
    for(const row of rows){
      const w=JSON.parse(row.body);
      if(active.has(w.projectId))continue;
      // Never re-send an interrupted vision request automatically.
      for(const g of w.groups)if(['pending','reading'].includes(g.status)){
        g.status='failed';g.reason='上次读图已中断。请确认后重新识别本组。';
      }
      persist(w);schedule(w,true);
    }
  }
  function state({projectId},{forEdit=false}={}){
    if(!validId(projectId))invalid();
    projects.store.get(projectId);
    const w=load(projectId);
    if(w&&forEdit)restoreImageDirectory(projects,w);
    if(w&&projects.store.get(projectId).workspace!==w.directory)throw Error('image_edit_changed');
    return view(w);
  }
  async function action(body,documents){
    const {expectedProject,actionId,action}=body;
    if(!expectedProject||!validId(actionId)||typeof action!=='string'||!Object.hasOwn(allowed,action)||
       Object.keys(body).some(k=>!['actionId','action','expectedProject','revision',...allowed[action]].includes(k)))invalid();
    const selected=projects.validateExpected(expectedProject);
    if(selected.focus!=='work')throw Error('project_state_changed');
    const {projectId}=selected,w=load(projectId);
    if(action==='open'){
      if(!w)invalid();
      restoreImageDirectory(projects,w);
      const piece=w.groups.find(g=>!g.moves&&g.pieces.length)?.pieces[0];
      if(!piece)invalid();
      const path=projectPath(w.directory,piece.path);
      if(checkedMediaFile(path,30*1024*1024).sha256!==piece.sha256)throw Error('image_edit_source_changed');
      const result=await documents.open({id:'split-open-'+digest(actionId),path},{
        selectContext:false,reveal:true,deliveryVersion:JSON.stringify([projectId,piece.operationId,piece.sha256])});
      if(result.status!=='dispatched')throw Error(result.error||'open_failed');
      return {ok:true};
    }
    const signature=digest({...body,expectedProject:projectId});
    const previous=prior.get(actionId);
    if(previous){
      if(previous.project_id!==projectId||previous.fingerprint!==signature)throw Error('image_edit_changed');
      return state({projectId});
    }
    if(w?.status==='running'||active.has(projectId))throw Error('image_edit_busy');
    if(action==='start'?w!==null:!w||w.revision!==body.revision)throw Error('image_edit_changed');
    const next=w??{...bindImageFiles(projects,projectId,body.files),brief:briefOf(body.brief),history:[],revision:0};
    if(w)restoreImageDirectory(projects,next);
    prepareAction(next,body);
    next.status='running';
    next.requestId='photo-'+randomUUID();
    next.skillVersion=getRuntime?.()?.version;
    if(next.groups.some(g=>g.status==='pending'))next.providerRef=providerRef?.();
    projects.store.transaction(()=>{
      register.run(actionId,projectId,signature);
      persist(next);
    });
    schedule(next);
    return view(next);
  }
  return {state,action,recover,async idle(){await Promise.all(active.values());},async close(){
    controller.abort();await Promise.allSettled(active.values());
  }};
}
