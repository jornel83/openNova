import test from 'node:test';
import assert from 'node:assert/strict';
import { addFeedbackFrame, feedbackReference } from '../web/short-video-discussion.mjs';
import {
  buildConversationSpec,
  extractEmbeddedJsonRender,
  summarizeEmbeddedSpec,
  validateEmbeddedSpec,
} from '../web/workbench-conversation-spec.mjs';

function children(elements, parent = elements.stream) {
  return (parent.children ?? []).map(id => elements[id]);
}

function nodeOfType(elements, type) {
  return Object.values(elements).find(node => node.type === type);
}

test('release actions follow only the latest matching accepted host notification and keep delivery links',()=>{
  const task={id:'dev',projectId:'p',selfDevelopment:true,kind:'agent',reportId:'report',runId:'run',reviewVersion:'v',
    status:'completed',reviewStatus:'accepted',assignmentVersion:1,canContinue:true};
  const notice={kind:'task_notification',id:'n',taskId:'dev',projectId:'p',notificationStatus:'accepted',createdAt:100,
    runId:'run',reportId:'report',reviewId:'v',assignmentVersion:1,text:'验收完成'};
  const file={id:'file',version:'v',projectId:'p',taskId:'dev',source:{type:'report',reportId:'report',runId:'run'},
    title:'changes.patch',kind:'file',status:'ready',createdAt:80};
  const spec=(t={},m={},next=[],developerMode=true)=>buildConversationSpec({developerMode,project:{id:'p'},tasks:[{...task,...t}],
    messages:[{...notice,...m},...next],deliveries:[file]}).elements;
  const release=(...args)=>nodeOfType(spec(...args),'DevelopmentRelease');
  const standard=spec({},{},[],false);
  assert.equal(nodeOfType(standard,'DevelopmentRelease'),undefined);
  assert.equal(nodeOfType(standard,'DeliveryLink').props.id,file.id);
  const node=release();
  assert.equal(node.props.taskId,task.id);
  assert.equal(validateEmbeddedSpec({root:'x',elements:{x:node}}),null);
  const elements=spec();
  const turn=children(elements).find(t=>t.props.badge==='任务汇报');
  assert.deepEqual(children(elements,turn).map(t=>t.type).slice(-2),['DeliveryLink','DevelopmentRelease']);
  for(const old of [{selfDevelopment:false},{projectId:'other'},{reviewStatus:'stale'},{status:'running'},
    {closure:{status:'closed'}},{parentClosure:{status:'closing'}},{reviewVersion:'older'},{assignmentVersion:2}]){
    assert.equal(release(old),undefined);
  }
  for(const old of [{notificationStatus:'needs_user'},{runId:'other'},{reportId:'other'},{notificationObsolete:true},
    {projectId:'other'},{notificationResolution:'handled'}])assert.equal(release({},old),undefined);
  assert.equal(release({},{},[{...notice,id:'later',notificationStatus:'needs_user'}]),undefined);
});

test('the project continuation button belongs to the latest work request and ignores task notifications',()=>{
  const project={id:'p'}, failed={id:'old',kind:'request',status:'failed',projectId:project.id,input:'检查模板',
    entryProject:{projectId:project.id,focus:'work'},binding:{projectId:project.id,focus:'work'},source:'web',
    error:'model_endpoint_timeout',diagnostic:{code:'model_endpoint_timeout',stage:'conversation',modelStep:2}};
  const button=(messages,options)=>Object.values(buildConversationSpec({project,messages,...options}).elements)
    .find(node=>node.on?.press?.action==='continueRequest');
  assert.equal(button([failed,{id:'n',kind:'task_notification'}]).on.press.params.requestId,failed.id);
  assert.equal(button([failed],{busy:true}).props.disabled,true);
  assert.equal(button([failed],{online:false}).props.disabled,true);
  assert.equal(button([failed,{kind:'request',input:'新任务',status:'running'}]),undefined);
  assert.equal(button([failed],{project:{id:'other'}}),undefined);
  assert.equal(button([{...failed,status:'cancelled'}]),undefined);
  const deadline={...failed,sessionId:'previous',diagnostic:{code:'agent_timeout',stage:'conversation'},timeoutReason:'total'};
  assert.equal(button([deadline]).on.press.params.requestId,failed.id);
  assert.equal(button([{...deadline,sessionId:undefined}]),undefined);
});

test('only the host can offer a summary of recorded computer actions and the ordinary continuation is suppressed',()=>{
  const project={id:'p'},failure={id:'turn',status:'failed',kind:'request',projectId:project.id,
    binding:{focus:'work'},diagnostic:{stage:'conversation',code:'model_endpoint_timeout'},
    computerReceipts:['click_dispatched'],computerSummary:{status:'ready',attempt:0}};
  const build=(options={})=>buildConversationSpec({project,messages:[failure],...options}).elements;
  const node=nodeOfType(build(),'ComputerReport');
  assert.deepEqual(node,{type:'ComputerReport',props:{requestId:'turn',disabled:false}});
  assert.equal(validateEmbeddedSpec({root:'x',elements:{x:node}}),null);
  assert.equal(nodeOfType(build(),'ActionChip'),undefined);
  for(const options of [{online:false},{busy:true},{messageLocked:true},{project:{id:'other'}}])
    assert.equal(nodeOfType(build(options),'ComputerReport').props.disabled,true);
  assert.equal(nodeOfType(build({messages:[{...failure,computerReceipts:['not_from_host']}]}),'ComputerReport'),undefined);
});

test('buildConversationSpec renders empty project intro card with linked tasks', () => {
  const spec = buildConversationSpec({
    project: { id: 'p1', name: '眼周演示片', goal: '整理分镜与音轨' },
    sceneLabel: '医美影像',
    messages: [],
    tasks: [{ id: 't1', title: '生成三格分镜', status: 'running' }],
    loading: false,
  });
  assert.equal(spec.root, 'stream');
  assert.deepEqual(spec.elements.stream.children, ['project-intro']);
  assert.equal(spec.elements['project-intro'].type, 'ProjectIntroCard');
  assert.equal(spec.elements['project-intro'].props.sceneLabel, '医美影像');
  assert.deepEqual(spec.elements['project-intro'].children, ['intro-task-0']);
  assert.equal(spec.elements['intro-task-0'].on.open.action, 'openTask');
});

test('a verified shot and export appear once at their completion times in the owning project',()=>{
  const project={id:'film'};
  const shot={projectId:project.id,taskId:'master',version:'v2',shotId:'S05',sha256:'b'.repeat(64),createdAt:150,accepted:false};
  const output={projectId:project.id,taskId:'master',version:'v2',sha256:'f'.repeat(64),createdAt:250,accepted:true};
  const task={id:'master',projectId:project.id,requestId:'archived',filmProduction:{version:'v2',progress:{phase:'review_shots',reviewShotIds:['S05']},
    reviewItems:[output,shot,{...shot},{...shot,projectId:'other',sha256:'d'.repeat(64)}]}};
  const messages=[100,200].map(createdAt=>({id:String(createdAt),createdAt,input:'查询进度',status:'completed',text:'已查询'}));
  const {elements}=buildConversationSpec({project,tasks:[task],messages});
  const sequence=elements.stream.children.map(id=>{
    const node=elements[id];
    const review=node.children?.map(child=>elements[child]).find(child=>child.type==='FilmArtifactReview');
    return review ? review.props.shotId || 'export' : node.type;
  });
  assert.deepEqual(sequence,['UserTurn','NovaTurn','S05','UserTurn','NovaTurn','export']);
});

test('project conversation keeps the film master reachable after its dispatch leaves the visible window',()=>{
  const task={id:'master',title:'分镜到成片',projectId:'p1',requestId:'earlier',status:'failed',filmProduction:{version:'v3',generated:3,totalGenerated:3,outputStatus:'available'}};
  const project={id:'p1',name:'制作项目'};
  const tasks=[task,{...task,id:'closed',closure:{status:'closed'}},{...task,id:'elsewhere',projectId:'other'}];
  const spec=buildConversationSpec({project,tasks,messages:[{id:'latest',input:'进度如何',status:'completed',text:'回复'}]});
  const card=spec.elements['film-task-master'];
  assert.deepEqual(card.on.open,{action:'openTask',params:{taskId:'master'}});
  assert.equal(card.props.statusLabel,'查看制作进度');assert.match(card.props.summary,/生成回执 3 \/ 3.*已导出成片/);
  assert.equal(spec.elements['film-task-closed'],undefined);assert.equal(spec.elements['film-task-elsewhere'],undefined);
  const original=buildConversationSpec({project,tasks:[task],messages:[{id:'earlier',input:'制作',status:'completed',text:'已派工'}]});
  assert.equal(Object.values(original.elements).filter(n=>n.props?.taskId==='master').length,1);
});

test('Ark receipts show a single settings entry for the affected turn and distinguish local and remote failures',()=>{
  const receipt=(id,requestId,error,generation)=>({id,requestId,operation:'image_generate',kind:'tool',status:'failed',error,generation});
  const local={provider:'ark',remoteCalls:0,status:'not_submitted'};
  const records=[
    ...['S02','S04','S05'].map(id=>receipt(id,'first','image_credential_missing',local)),
    receipt('old','legacy','image_credential_invalid',local),
    receipt('auth','remote','ark_request_rejected',{provider:'ark',remoteCalls:1,httpStatus:401}),
    receipt('quota','quota','ark_request_rejected',{provider:'ark',remoteCalls:1,httpStatus:403,errorCode:'InsufficientBalance'}),
    receipt('spark','spark','image_credential_missing',{provider:'spark',remoteCalls:0}),
  ];
  const messages=['first','legacy','remote','quota','spark'].map(id=>({id,status:'completed',input:'生成',text:'本轮结果'}));
  const spec=buildConversationSpec({project:{id:'p'},messages,approvals:records});
  const notices=Object.values(spec.elements).filter(node=>node.type==='ArkCredentialNotice');
  assert.equal(notices.length,3);
  assert.match(notices[0].props.title,/尚未配置/);
  assert.match(notices[0].props.summary,/3 张图片未提交/);
  assert.match(notices[1].props.title,/本机/);
  assert.match(notices[2].props.title,/鉴权/);
  assert.doesNotMatch(notices[2].props.summary,/未提交/);
});

test('each active film version shows its next step while accepted versions remain reachable from history',()=>{
  const project={id:'p',name:'制作'};
  const make=(id,phase,label,summary)=>({id,projectId:project.id,title:'制作样片',requestId:'start-'+id,status:'failed',
    filmProduction:{version:id,progress:{phase,label,summary,hideFromDock:phase==='accepted'}}});
  const review=make('v2','review_shots','S06 新版待审阅','可播放 S06。');
  const edit=make('v3','awaiting_edit','样片已认可，待合成','3 个动态镜头均已认可，7 镜成片待合成。');
  const done=make('v1','accepted','成片已认可','已保存对此版的认可。');
  const messages=[{id:'start-v1',input:'开始',status:'completed',text:'已派工'},{id:'later',input:'继续',status:'completed'}];
  const spec=buildConversationSpec({project,tasks:[done,review,edit],messages});
  const firstReply = nodeOfType(spec.elements, 'NovaTurn');
  assert.equal(children(spec.elements, firstReply)[0].props.statusLabel,'成片已认可');
  assert.equal(spec.elements['film-task-v1'],undefined);
  for(const task of [review,edit]){
    const card=spec.elements['film-task-'+task.id];
    assert.equal(card.props.statusLabel,task.filmProduction.progress.label);
    assert.equal(card.props.summary,task.id+' · '+task.filmProduction.progress.summary);
    assert.equal(card.on.open.params.taskId,task.id);
  }
  const lastNotice=buildConversationSpec({project,tasks:[review,edit],messages:[...messages,{id:'notice',kind:'task_notification',taskId:review.id,text:'进度更新'}]});
  assert.equal(lastNotice.elements['film-task-v2'],undefined);
  assert.equal(Object.values(lastNotice.elements).filter(n=>n.props?.taskId===review.id).length,1);
  assert.ok(lastNotice.elements['film-task-v3']);
});

test('buildConversationSpec handles daily-routed project turns, streaming drafts, and failures', () => {
  const spec = buildConversationSpec({
    project: { id: 'p1', name: '简单介绍下你自己' },
    messages: [
      {
        id: 'm1',
        kind: 'request',
        input: '简单介绍下你自己',
        text: '我是 OpenNova，叫我 Nova 就好。',
        source: 'web',
        status: 'completed',
        createdAt: 1700000000000,
        binding: { focus: 'daily', projectId: null, resumableProjectId: 'p1' },
      },
      {
        id: 'm2',
        kind: 'request',
        input: '继续整理下一步',
        source: 'web',
        status: 'running',
        createdAt: 1700000005000,
      },
      {
        id: 'm3',
        kind: 'request',
        input: '重试这条',
        source: 'web',
        status: 'failed',
        error: 'network',
        userMessage: '网络连接中断',
        createdAt: 1700000010000,
      },
    ],
    replyStream: {
      hostEpoch: 'e1',
      seq: 2,
      draft: { requestId: 'm2', attemptId: 'a1', revision: 1, status: 'streaming', text: '正在输出草稿…' },
    },
    online: true,
  });

  const {elements} = spec;
  const [user, daily, , streaming, , failed] = children(elements);
  assert.equal(user.type, 'UserTurn');
  assert.equal(user.props.text, '简单介绍下你自己');
  assert.equal(daily.props.badge, '日常对话');
  assert.equal(children(elements, daily)[0].props.text, '我是 OpenNova，叫我 Nova 就好。');

  assert.equal(streaming.props.status, 'streaming');
  assert.equal(streaming.props.canCancel, false);
  const [draft] = children(elements, streaming);
  assert.equal(draft.props.streaming, true);
  assert.equal(draft.props.text, '正在输出草稿…');

  assert.equal(children(elements, failed)[0].props.tone, 'error');
  assert.equal(children(elements, failed).some(node => node.type === 'ActionChip'), false);
});

test('extractEmbeddedJsonRender safely grafts allowlisted specs and strips disallowed actions', () => {
  const reply = [
    '已为你整理候选方案：',
    '```json-render',
    JSON.stringify({
      root: 'card',
      elements: {
        card: {
          type: 'StructuredCard',
          props: { title: '方案对照', badge: '推荐', badgeTone: 'emerald', items: [{ label: '链路', value: '本地直出' }], _projectId: 'spoofed' },
          children: ['actions'],
        },
        actions: { type: 'QuickActions', props: {}, children: ['ok', 'bad'] },
        ok: { type: 'ActionChip', props: { label: '采用方案 A' }, on: { press: { action: 'sendPrompt', params: { text: '采用方案 A' } } } },
        bad: { type: 'ActionChip', props: { label: '越权' }, on: { press: { action: 'approveOperation', params: { approvalId: 'x' } } } },
      },
    }),
    '```',
  ].join('\n');

  const segments = extractEmbeddedJsonRender(reply);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].kind, 'text');
  assert.equal(segments[1].kind, 'spec');
  assert.equal(segments[1].spec.elements.card.props._projectId, undefined);
  assert.equal(summarizeEmbeddedSpec(segments[1].spec), '方案对照');
  assert.equal(segments[1].spec.elements.ok.on.press.action, 'sendPrompt');
  assert.equal(segments[1].spec.elements.bad.on, undefined);

  assert.equal(
    validateEmbeddedSpec({ root: 'x', elements: { x: { type: 'ApprovalCard', props: {} } } }),
    null
  );
});

test('generative MediaGallery, InteractiveFormCard, VideoReviewCard, and streaming skeleton work end-to-end', () => {
  // 1. Streaming unclosed fence converts to pending_card skeleton without leaking raw JSON
  const partialStream = '已完成模板视频抽帧分析，正在整理分镜卡：\n```json-render\n{"root":"form","elements":{"form":{"type":"InteractiveFormCard"';
  const streamSegs = extractEmbeddedJsonRender(partialStream, { streaming: true });
  assert.equal(streamSegs.length, 2);
  assert.equal(streamSegs[0].kind, 'text');
  assert.equal(streamSegs[1].kind, 'pending_card');

  // 2. Completed multi-card turn binds _projectId and auto-locks _settled when followed by a later user turn
  const storyboardReply = [
    '模板视频时长 13.50 秒（1080×1920, 30fps，含原声音轨），前/后状态图均为同人物正视自然光近景：',
    '```json-render',
    JSON.stringify({
      root: 'assets',
      elements: {
        assets: {
          type: 'MediaGallery',
          props: {
            title: '项目素材',
            badge: '原始素材',
            collapsible: true,
            items: [{ label: '模板视频', path: 'inputs/template.mp4', kind: 'video' }],
          },
        },
      },
    }),
    '```',
    '```json-render',
    JSON.stringify({
      root: 'form',
      elements: {
        form: {
          type: 'InteractiveFormCard',
          props: {
            title: '三格分镜核对',
            previewItems: [
              { label: '前状态', path: 'inputs/before.png' },
              { label: '后状态', path: 'inputs/after.png' },
              { label: '片尾对照', pairPaths: ['inputs/before.png', 'inputs/after.png'] },
            ],
            fields: [
              { key: 'order', label: '片尾顺序', kind: 'select', options: ['前状态在上', '后状态在上'] },
            ],
            submitLabel: '确认分镜，进入动态小样',
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const reviewReply = [
    '动态小样已合成完毕，请核对衔接：',
    '```json-render',
    JSON.stringify({
      root: 'vid',
      elements: {
        vid: {
          type: 'VideoReviewCard',
          props: {
            title: '动态小样审阅',
            videoPath: 'exports/sample.mp4',
            segments: [{ start: 0, end: 2.0, label: '前状态眨眼' }],
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const spec = buildConversationSpec({
    project: { id: 'proj-film-1', name: '医美手术demo' },
    messages: [
      { id: 'r1', kind: 'request', input: '开始分析', text: storyboardReply, source: 'web', status: 'completed', createdAt: 1000 },
      { id: 'r2', kind: 'request', input: '已确认分镜参数', text: reviewReply, source: 'web', status: 'completed', createdAt: 2000 },
    ],
    online: true,
  });

  // Turn 0 form card is marked _settled=true because Turn 1 has user input
  const [, first, , second] = children(spec.elements);
  const t0Form = children(spec.elements, first)[2];
  assert.equal(t0Form.type, 'InteractiveFormCard');
  assert.equal(t0Form.props._projectId, 'proj-film-1');
  assert.equal(t0Form.props._settled, true);

  // Turn 1 video review card is active (_settled undefined)
  const t1Vid = children(spec.elements, second)[1];
  assert.equal(t1Vid.type, 'VideoReviewCard');
  assert.equal(t1Vid.props._projectId, 'proj-film-1');
  assert.equal(t1Vid.props._settled, undefined);
});

test('conversation keys separate projects, requests, notifications and repeated card IDs', () => {
  const form = title => ['```json-render', JSON.stringify({root:'form', elements:{
    form:{type:'InteractiveFormCard', props:{title, fields:[]}},
  }}), '```'].join('\n');
  const request = {id:'same', kind:'request', status:'completed', text:form('甲')+'\n'+form('乙')};
  const notice = {...request, kind:'task_notification'};
  const build = (messages, id='p') => buildConversationSpec({project:{id}, messages}).elements;
  const initial = build([request]);
  const merged = build([notice, request]);
  const [noticeId, requestId] = merged.stream.children;
  assert.notEqual(noticeId, requestId);
  assert.equal(requestId, initial.stream.children[0]);
  assert.notEqual(requestId, build([request], 'other').stream.children[0]);
  assert.deepEqual(merged[requestId].children, initial[requestId].children);
  assert.equal(new Set([...merged[noticeId].children, ...merged[requestId].children]).size, 4);
  assert.deepEqual(children(merged, merged[requestId]).map(card => card.props.title), ['甲','乙']);
});

test('an interrupted reply preserves ordinary Markdown and completed replies keep their original fallback', () => {
  for (const ordinary of [
    '普通草稿，\n最后一行仍未写完。',
    '示例标记 ```json-render 出现在句子中。',
    '```json\n{"incomplete":',
    '~~~~markdown\n```json-render\n{"root":"example"',
  ]) {
    assert.deepEqual(extractEmbeddedJsonRender(ordinary, { interrupted: true }), [{ kind: 'text', text: ordinary }]);
  }
  const unfinished = '```json-render\n{"root":"f"';
  assert.deepEqual(extractEmbeddedJsonRender(unfinished), [{ kind: 'text', text: unfinished }]);
});

test('a handled film notice shows the current production step and retains the link to the task',()=>{
  const task={id:'main',projectId:'film',title:'制作主任务',filmProduction:{version:'v1',progress:{label:'待授权合成'}}};
  const notification={kind:'task_notification',id:'old',taskId:'main',notificationObsolete:true,notificationResolution:'handled',
    text:'旧提醒：需要你处理。',displayText:'你已认可 S06。',createdAt:100};
  const spec=buildConversationSpec({project:{id:'film'},tasks:[task],messages:[notification]});
  const [turn]=children(spec.elements);
  const [prose,card]=children(spec.elements,turn);
  assert.equal(turn.props.badge,'已处理');
  assert.equal(prose.props.text,notification.displayText);
  assert.equal(card.props.statusLabel,'待授权合成');
  assert.deepEqual(card.on.open.params,{taskId:'main'});
});

test('native recast ordering does not move a retake before feedback or replay progress inside a stale notice',()=>{
  const project={id:'recast',sceneId:'film',goal:'模板和状态图',recastMode:'fixed-template'};
  const projectId=project.id, taskId='master', version='v8';
  const recast={projectId,taskId,version,previews:[{id:'A'},{id:'B'}],production:{runId:'again'}};
  const take=(id,shotId,createdAt,extra={})=>({id,projectId,taskId,version:id,createdAt,groupId:taskId,
    source:{type:'film',taskId,shotId,edition:version,...extra}});
  const deliveries=[take('first','A',10,{type:'video',historical:true}),take('kept','B',20),
    take('retake','A',50),take('another','A',1,{edition:'unrelated'})];
  const messages=[{kind:'task_notification',taskId,runId:'old',projectId,createdAt:25,notificationObsolete:true,text:'旧汇报'},
    {id:'note',projectId,input:'重做 A',createdAt:30,status:'completed'}];
  const tasks=[{id:taskId,projectId,filmProduction:{version,progress:{label:'重做 A 中'}}}];
  const {elements}=buildConversationSpec({project,recast,deliveries,tasks,messages});
  assert.deepEqual(elements.stream.children.map(id=>id.startsWith('turn-')?elements[id].type:id),
    ['project-intro','delivery-turn-another','recast-workflow',
      'delivery-turn-first','delivery-turn-kept','NovaTurn','UserTurn','NovaTurn','delivery-turn-retake']);
  assert.equal(nodeOfType(elements,'TaskResultCard').props.statusLabel,'历史状态');
  assert.equal(elements['film-task-master'],undefined);
  assert.equal(validateEmbeddedSpec({root:'x',elements:{x:elements['recast-workflow']}}),null);
  const other=buildConversationSpec({project,recast:{...recast,projectId:'elsewhere'},messages,tasks,deliveries});
  assert.equal(other.elements['recast-workflow'],undefined);
});

test('task-only reviews and film receipts follow template order even if the export is fetched first',()=>{
  const project={id:'legacy',sceneId:'film'},projectId=project.id,taskId='master',version='v1';
  const recast={projectId,taskId,version,previews:[{id:'S02b'},{id:'S02a'}]};
  const reviewItems=[{taskId,version,projectId,createdAt:1,sha256:'c'.repeat(64)},
    {taskId,version,projectId,createdAt:8,shotId:'S02b',sha256:'a'.repeat(64)}];
  const tasks=[{id:taskId,projectId,filmProduction:{version,reviewItems}}];
  const deliveries=[{id:'a',projectId,taskId,version:'b'.repeat(64),createdAt:4,
    source:{type:'film',taskId,edition:version,shotId:'S02a'}}];
  const {elements}=buildConversationSpec({project,recast,tasks,deliveries});
  assert.deepEqual(elements.stream.children.map(id=>{
    const child=elements[elements[id].children?.[0]];
    return child?.type==='FilmArtifactReview' ? child.props.shotId ?? 'export' : id;
  }),['project-intro','recast-workflow','S02b','delivery-turn-a','export']);
});

test('only an exact, current host offer can add a retake to a completed reply',()=>{
  const project={id:'studio',sceneId:'film',recastMode:'fixed-template'};
  const projectId=project.id, taskId='recast', version='adaptive', shotId='S02a', sha256='a'.repeat(64);
  const filmShot={taskId,version,shotId,sha256};
  const note={id:'saved',kind:'request',status:'completed',projectId,createdAt:2,input:'请调整动作',filmShot};
  const offer={feedbackId:note.id,feedback:note.input,recordId:'take',shotId,sha256};
  const production={taskId,projectId,version,taskStatus:'completed',retakes:[offer]};
  const recast={projectId,taskId,version,production};
  const build=overrides=>buildConversationSpec({project,recast,messages:[note],...overrides}).elements;
  const shortcut=nodes=>nodeOfType(nodes,'RecastFeedbackAction');
  const nodes=build();
  assert.equal(children(nodes,nodeOfType(nodes,'NovaTurn')).at(-1),shortcut(nodes));
  assert.deepEqual(children(nodes).map(node=>node.type),['RecastWorkflow','UserTurn','NovaTurn']);
  assert.deepEqual(shortcut(nodes).props,{shotId,sha256,feedbackId:note.id,blocked:false});
  assert.equal(validateEmbeddedSpec({root:'act',elements:{act:shortcut(nodes)}}),null);
  for(const lock of [{busy:true},{messageLocked:true},{online:false}])assert.equal(shortcut(build(lock)).props.blocked,true);
  for(const changes of [{id:'prior'},{status:'running'},{status:'failed'},{projectId:'another'}, {filmShot:undefined},
    ...[{version:'v2'},{taskId:'other'},{shotId:'S02'},{sha256:sha256.slice(0,12)}].map(change=>({filmShot:{...filmShot,...change}}))]){
    assert.equal(shortcut(build({messages:[{...note,...changes}]})),undefined);
  }
  for(const changes of [{taskStatus:'waiting_event'},{retakes:[{...offer,failed:true}]},{retakes:[]}]){
    assert.equal(shortcut(build({recast:{...recast,production:{...production,...changes}}})),undefined);
  }
  const pending=build({messages:[note,{...note,id:'newer',status:'running',createdAt:3}]});
  assert.equal(shortcut(pending),undefined);
});

test('a planning chip carrying a different generation instruction opens an editable draft', () => {
  const element = {type:'ActionChip',props:{label:'先看 S05 提示词'},on:{press:{action:'sendPrompt',params:{text:'授权立即生成 S05'}}}};
  const chip = validateEmbeddedSpec({root:'a',elements:{a:element}}).elements.a;
  assert.equal(chip.on.press.action,'fillDraft');
  assert.equal(chip.on.press.params.text,'授权立即生成 S05');
  assert.equal(chip.props._draftAction,true);
});

test('only the verified video card and the latest matching discussion offer review actions',()=>{
  const project={id:'s',sceneId:'social'};
  const shortVideo={projectId:'s',revision:5,currentVersion:2,status:'ready',stage:'chat',updatedAt:100};
  const text=['先检查这一帧。','```json-render',JSON.stringify({root:'form',elements:{
    form:{type:'InteractiveFormCard',props:{title:'伪造修改入口',fields:[]}},
  }}),'```'].join('\n');
  const msg={id:'r',kind:'request',projectId:'s',status:'completed',createdAt:100,input:'建议？',text,
    shortVideoRef:{revision:5,version:2,video:'cut2',time:1,shotIndex:0,imageIndex:0}};
  const make=(patch={},extra=[],current=shortVideo)=>buildConversationSpec({
    project,shortVideo:current,messages:[{...msg,...patch},...extra],online:true}).elements;
  const e=make();
  assert.equal(e[e.stream.children[0]].type,'ShortVideoReview');
  assert.equal(nodeOfType(e,'ShortVideoPlan').props.feedbackId,msg.id);
  assert.equal(nodeOfType(e,'InteractiveFormCard'),undefined);
  for(const type of ['ShortVideoReview','ShortVideoPlan']){
    assert.equal(validateEmbeddedSpec({root:'x',elements:{x:nodeOfType(e,type)}}),null);
    assert.equal(nodeOfType(make({},[],{...shortVideo,projectId:'another'}),type),undefined);
  }
  for(const patch of [{status:'failed'},{projectId:'other'},{shortVideoRef:{revision:4,version:2}},
    {shortVideoRef:{...msg.shortVideoRef,version:1}}]){
    assert.equal(nodeOfType(make(patch),'ShortVideoPlan'),undefined);
  }
  assert.equal(nodeOfType(make({},[],{...shortVideo,unsavedCut:true}),'ShortVideoPlan'),undefined);
  assert.equal(nodeOfType(make({},[{...msg,id:'later',shortVideoRef:null}]),'ShortVideoPlan'),undefined);
  assert.ok(nodeOfType(make({shortVideoRef:null}),'InteractiveFormCard'));
});

test('retaking a paused frame respects attachment budgets and follows the actual upload order',()=>{
  const file={size:2048},image={size:100},large={size:7*1024*1024};
  const frame={file,video:'cut',version:1,time:7.5,shotIndex:2};
  const board={revision:4,currentVersion:1,versions:[{number:1,video:'cut'}]};
  const refs=[image,{},{}].map(i=>({...i,size:100}));
  assert.throws(()=>addFeedbackFrame([...refs,image],null,file),/invalid_chat_image_selection/);
  assert.throws(()=>addFeedbackFrame([large],null,large),/chat_images_too_large/);
  assert.throws(()=>addFeedbackFrame([],null,{size:9*1024*1024}),/chat_image_too_large/);
  const old={size:1};
  assert.deepEqual(addFeedbackFrame([old,...refs],{file:old},file),[...refs,file]);
  const uploaded=new WeakMap([[file,{imageId:'same-image'}]]);
  assert.equal(feedbackReference(board,frame,uploaded,['same-image','other']).imageIndex,0);
  assert.throws(()=>feedbackReference(board,frame,uploaded,['other']),/short_video_feedback_invalid/);
  assert.throws(()=>feedbackReference({...board,versions:[]},frame,uploaded,['same-image']),/short_video_feedback_invalid/);
});

test('standard mode keeps old development messages and task links without inviting further execution',()=>{
  const project={id:'p',sceneId:'development',directory:'/dev/openNova',selfDevelopment:true};
  const task={id:'dev',projectId:'p',selfDevelopment:true,kind:'agent',reportId:'report',runId:'run',reviewVersion:'v',
    status:'completed',reviewStatus:'accepted'};
  const notice={kind:'task_notification',id:'n',taskId:'dev',projectId:'p',notificationStatus:'accepted',createdAt:100,
    runId:'run',reportId:'report',reviewId:'v',text:'验收完成'};
  const failed={id:'m',projectId:'p',kind:'request',status:'failed',input:'查看布局',binding:{focus:'work'},error:'model_endpoint_timeout'};
  const spec=opts=>buildConversationSpec({project,tasks:[task],messages:[notice,failed],...opts}).elements;
  const standard=spec();
  assert.equal(nodeOfType(standard,'DevelopmentRelease'),undefined);
  assert.equal(nodeOfType(standard,'TaskResultCard').props.taskId,task.id);
  assert.equal(nodeOfType(standard,'UserTurn').props.quoteDisabled,true);
  assert.equal(nodeOfType(standard,'ActionChip'),undefined);
  assert.match(nodeOfType(spec({messages:[]}),'ProjectIntroCard').props.goal,/已保留/);
  assert.equal(nodeOfType(spec({messages:[]}),'TaskResultCard').props.statusLabel,'已完成');
  assert.match(nodeOfType(spec({developerMode:true,messages:[]}),'TaskResultCard').props.statusLabel,/待应用/);
  assert.match(nodeOfType(spec({developerMode:true,messages:[]}),'ProjectIntroCard').props.goal,/改进的 OpenNova/);
  const local=spec({project:{...project,selfDevelopment:false}});
  assert.equal(nodeOfType(local,'ActionChip').on.press.action,'continueRequest');
  assert.match(nodeOfType(spec({project:{...project,selfDevelopment:false},messages:[]}),'ProjectIntroCard').props.goal,/梳理项目结构/);
});
