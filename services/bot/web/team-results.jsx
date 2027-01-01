import React,{useEffect,useRef,useState} from 'react';
import {useDeveloperMode} from './developer-mode.jsx';
import {ResearchSources} from './research-sources.jsx';
import {AssigneeSelect} from './team.jsx';
import {developmentHistoryOnly,taskLabels,taskActivityText,taskUnavailable,taskMediaLabels,taskMediaStatus,filmReportText} from './task-view.mjs';
import {errorText} from './api.mjs';
import {reviewView,reviewLabels,priorityLabels,localDateValue,canEditDependencies,artifactLabel,employeeTask,dependencyReason} from './team-view.mjs';
import {budgetInput,budgetMinutesInput,managementExecutionBudget,managementUsageLabel} from './task-budget.mjs';
import {ResultSkills} from './skills.jsx';
import {diagnosticText} from '../../agent/errors.mjs';

export function TaskPlanningFields({value,tasks=[],onChange,taskId,disabled=false}){
  const selected=value.dependsOn??[];
  const choices=tasks.filter(t=>t.id!==taskId&&!t.managementReview&&!t.parentTaskId);
  const missing=selected.filter(id=>!choices.some(t=>t.id===id));
  return <details className="task-planning"><summary>优先级、截止时间与前置任务</summary>
    <label>优先级<select disabled={disabled} value={value.priority??'normal'} onChange={e=>onChange({priority:e.target.value})}>{Object.entries(priorityLabels).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
    <label>截止时间（选填）<input disabled={disabled} type="datetime-local" value={value.dueAt??''} onChange={e=>onChange({dueAt:e.target.value})}/></label>
    <fieldset className="task-dependencies" disabled={disabled}><legend>前置任务（可多选）</legend>
      {!choices.length&&!missing.length&&<p className="subtle">暂无其他任务可选。</p>}
      {[...choices,...missing.map(id=>({id,title:'未加载任务 '+id}))].map(t=><label className="task-check" key={t.id}><input type="checkbox" checked={selected.includes(t.id)} onChange={e=>onChange({dependsOn:e.target.checked?[...selected,t.id]:selected.filter(id=>id!==t.id)})}/><span>{t.title}{t.status&&<small> · {taskLabels[t.status]||t.status}</small>}</span></label>)}
    </fieldset><p className="subtle">等待前置成果满足条件后开始。前置成果发生变化时，会提示重新核对。</p>
  </details>;
}

function useBoundAction(action){
  const ids=useRef(new Map());
  return async(name,body)=>{
    const key=JSON.stringify([name,body]);if(!ids.current.has(key))ids.current.set(key,crypto.randomUUID());
    return action(name,{...body,actionId:ids.current.get(key)});
  };
}

const mediaRoles={image:'静态图',gif:'GIF 动图',firstFrame:'GIF 首帧',video:'Seedance 原视频',contactSheet:'抽帧检查页',export:'本地导出文件'};

const featureCheckLabels={webBuild:'工作台前端构建',featureTest:'新增功能测试',workbenchRegression:'工作台回归测试'};
const candidateCheckLabels={...featureCheckLabels,build:'正式构建',doctor:'运行环境检查',coldStart:'无音频设备冷启动',warmStart:'复用文字实例',chat:'网页文字对话回显',oldDefault:'默认语音入口',cleanup:'候选端口清理'};

function candidateMessage(view,feature,incomplete,release){
  if(view.latest&&release?.phase==='installed')return '验收通过，已在当前工作台'+(release.version?' '+release.version+' ':'')+'生效。';
  if(view.latest&&release?.phase==='failed')return '升级未完成，已保留开发成果。请在「文件修改」核对失败原因和重试条件。';
  if(view.latest&&release)return release.message||(release.phase==='unknown'?'应用结果待核对。':'已应用到本机源码，安装后才会在工作台生效。');
  if(view.evidenceChanged)return '证据或补丁已变化，需重新验收。';
  if(incomplete)return '最终检查未通过或证据不完整。';
  if(view.review?.status!=='accepted')return '已取得最终回执，可在下方核对各项证据。';
  if(!view.latest)return '该历史版本曾通过技术验收。';
  return feature?'技术验收通过。请在「文件修改」中核对差异并确认是否应用到本机源码。仅应用源码不会自动安装。':'技术验收通过。启用候选版仍需你确认。';
}

function verificationIssue(view,readOnly){
  if(!view.verificationFailed)return '';
  const {commands=[],checks=[],steps=[],candidateReview}=view.report.evidence;
  if(candidateReview)return '候选版仍有未通过的检查或缺少证据，请查看回执和执行记录。';
  const failed=c=>c.status!=='completed'||c.exitCode!=null&&c.exitCode!==0;
  if(commands.some(c=>failed(c)&&!view.covered.has(c.stepId))||checks.some(failed))
    return '仍有命令或检查未通过，本版暂不能验收。'+(readOnly?'':'请查看退出码和日志后决定是否返工。');
  if(steps.some(step=>step.tool!=='task_command'&&step.status!=='completed'))
    return '仍有工具步骤未完成，本版暂不能验收。请查看下方工具记录。';
  return '工作会话未成功结束，本版暂不能验收。已执行的命令结果见下方证据。';
}

export function TeamResults({api,detail,currentRun,action,disabled=false,busy=false}){
  const {enabled}=useDeveloperMode();
  const view=reviewView(detail,currentRun?.id),{report,review,binding}=view;
  const historyOnly=developmentHistoryOnly(detail.task,enabled)||(!enabled&&report?.evidence?.candidateReview?.kind==='workbench-feature');
  const readOnly=historyOnly||taskUnavailable(detail.task);
  const [text,setText]=useState(''),send=useBoundAction(action);
  useEffect(()=>setText(''),[report?.id]);
  if(!report)return null;
  const evidence=report.evidence??{},execution=evidence.execution??{},commands=evidence.commands??[],checks=evidence.checks??[],media=evidence.media??[];
  const reviewed=media.some(operation=>operation.visualReview?.checkedFrameIndices?.length);
  const candidate=evidence.candidateReview;
  const feature=detail.task.selfDevelopment===true||candidate?.kind==='workbench-feature';
  const requiredChecks=feature?Object.keys(featureCheckLabels):candidate?.requiredChecks??candidate?.checks?.map(check=>check.check)??[];
  const incompleteFeature=feature&&(candidate?.kind!=='workbench-feature'||candidate.status!=='passed'||
    requiredChecks.some(id=>!candidate.checks?.some(check=>check.check===id&&check.status==='passed')));
  const film=Boolean(detail.filmProduction||detail.filmMasters?.length),heading=film?'本轮执行报告与验收':'成果与验收';
  const notice=detail.teamReview?.filmNotice;
  const shotNotice=view.latest&&!view.evidenceChanged&&notice?.reportId===report.id&&notice.reviewId===review?.id?notice:null;
  const ReviewControls=shotNotice?'details':'div';
  const commandNumber=id=>commands.findIndex(command=>command.stepId===id)+1;
  const recoveredCommands=commands.flatMap((command,index)=>view.recovered.has(command.stepId)&&!view.verifications.has(command.stepId)?[index+1]:[]);
  const commandNote=id=>view.verifications.has(id)?'（已由命令 '+commandNumber(view.verifications.get(id))+' 复验通过）':
    view.recovered.has(id)?'（后续成片已通过文件核验）':view.covered.has(id)?'（同项最终检查已通过）':'';
  const issue=verificationIssue(view,readOnly);
  async function decide(kind){const result=await send('tasks/review',{...binding,action:kind,text:text.trim()||(kind==='accept'?'用户手动验收通过。':'')});if(result)setText('');}
  return <section className="team-results" aria-label={heading}>
    <div className="task-heading"><h3>{heading}</h3><span>第 {report.version} 版</span></div>
    <div className="team-result-states"><span>{feature?'开发':'执行'}：{taskLabels[report.status]||report.status}</span><span>{shotNotice?'自动验收未完成':(feature?'技术验收：':'验收：')+(reviewLabels[review?.status]||(view.management?.enabled?(view.management.paused?'跟进已暂停':'待自动检查'):'待你验收'))}</span></div>
    {shotNotice&&<p>{shotNotice.text}</p>}
    {!!view.manifestReads?.size&&<p className="subtle">未在子目录找到 package.json，随后已读取工程根目录的文件。这次查找不影响最终验证。</p>}
    {!readOnly&&view.latest&&review?.activity&&taskActivityText(review)&&<p className="subtle" aria-label="总管活动">总管：{taskActivityText(review)}</p>}
    {!historyOnly&&!shotNotice&&<p className="subtle">{employeeTask(detail.task)?'员工交付。':'总管交付。'}{view.management?.enabled?(view.management.paused?'自动检查已暂停，可恢复跟进或手动验收。':'由独立检查核对成果与执行证据，需要你判断时再交给你处理。'):'自动检查已关闭，可启用跟进或手动验收。'}{report.delivery==='delivered'?' 汇报已送达管理记录。':''}</p>}
    {!view.latest&&<p className="team-callout">这是历史成果，仅供查看。{!readOnly&&'请切换到最新执行记录后处理。'}</p>}
    {media.length>0?<p className="subtle">{reviewed?'视觉结论仅覆盖已检查的帧；请打开 GIF 核对真实循环。':'已保存的回执包含生成与文件检查；画面需要另行查看。'}</p>:
      recoveredCommands.length>0?<p className="subtle">命令 {recoveredCommands.join('、')} 检查运行环境时失败。后续导出的成片已通过文件核验，该问题不再阻止验收。</p>:
      !view.verifications.size&&(report.artifacts??[]).some(item=>/\.(?:mp4|mov|webm|m4v|avi|mkv|png|jpe?g|gif|webp|avif|heic|heif|svg|bmp|tiff?)$/i.test(item.name??''))&&<p className="subtle">{film?'本轮报告核对文件交付情况。样片的画面审阅记录见对应镜头。':'图片与视频默认检查是否已生成并交付，无需人工确认画面。'}</p>}
    {[...view.verifications].map(([failed,retry])=><p className="subtle" key={failed}>命令 {commandNumber(failed)} 的验收脚本运行失败。修复后，命令 {commandNumber(retry)} 已对同一成片复验通过。</p>)}
    {view.latest&&view.evidenceChanged&&<p className="team-callout">当前文件或成果快照已有变化，或快照未完整保存。{!readOnly&&'请核对后接续任务，形成新的成果再验收。'}</p>}
    {issue&&<p className="team-callout">{issue}</p>}
    {report.status==='failed'&&commands.length>0&&commands.every(c=>c.status==='completed'&&c.exitCode===0)&&<p className="team-callout">已记录的命令均成功，工作会话后续未完成；这不代表整个任务或验收通过。</p>}
    {execution.diagnostic&&<p className="team-callout">{diagnosticText(execution.diagnostic)}</p>}
    {report.recovery?.kind==='summary_only'&&<p className="subtle">本版仅补充汇总；下方命令证据来自原执行记录，没有重新运行。原失败记录仍保留。</p>}
    <p className="team-result-summary">{filmReportText(report.summary)||'尚无文字摘要，请查看执行证据。'}</p>
    {report.question&&<p className="task-question">{readOnly?'本轮问题：':'需要补充：'}{report.question}</p>}
    {detail.task.acceptanceCriteria&&<details className="task-command"><summary>验收标准</summary><p>{detail.task.acceptanceCriteria}</p></details>}
    {!historyOnly&&(candidate||feature)&&<section aria-label="候选版技术验收"><h4>{feature?'工作台自主开发验收':'候选版技术验收'}</h4>
      <p>{candidateMessage(view,feature,incompleteFeature||candidate?.status!=='passed',detail.task.featureRelease)}</p>
      {candidate?.patchSha256&&<details><summary>查看补丁 SHA-256</summary><code>{candidate.patchSha256}</code></details>}
      {candidate?.reason&&<p>{errorText({message:candidate.reason})} <code>{candidate.reason}</code></p>}
      <ul>{requiredChecks.map(id=>{
        const check=candidate?.checks?.find(c=>c.check===id);
        return <li key={id}>{candidateCheckLabels[id]||id} · {check?.status==='passed'?'通过':'缺少通过证据'}</li>;
      })}</ul>
    </section>}
    <h4>交付文件</h4>
    {report.artifacts?.length?<ul className="task-artifacts team-result-files">{report.artifacts.map(file=><li key={file.id}><div><span>{file.name}</span>{mediaRoles[file.mediaRole]&&<small>{mediaRoles[file.mediaRole]}</small>}{file.sourceStatus==='changed'&&<small>工作目录原件已有新修改，此处为本版成果快照。</small>}{file.sourceStatus==='missing'&&<small>工作目录原件已移除，此处为本版成果快照。</small>}</div><button type="button" disabled={disabled||busy||file.status!=='available'} onClick={()=>void send('tasks/report-artifact',{id:detail.task.id,reportId:report.id,artifactId:file.id})}>{file.status==='available'?'打开成果':artifactLabel(file)}</button></li>)}</ul>:<p className="subtle">此版没有文件成果，可查看摘要与参考来源。</p>}
    <ResearchSources sources={report.sources??[]}/>
    <details className="team-evidence" open><summary>实际执行证据</summary>
      <p>执行状态：{taskLabels[execution.status]||execution.status||'未报告'}{execution.exitCode!=null&&` · 退出码 ${execution.exitCode}`}</p>
      {execution.cleanupConfirmed===false&&<p className="error">作业停止尚未确认，当前不能验收。</p>}
      {commands.map((command,index)=><details className="task-command" key={command.stepId||index}><summary>命令 {index+1} · {taskLabels[command.status]||command.status}{commandNote(command.stepId)}{command.exitCode!=null&&` · 退出码 ${command.exitCode}`}</summary>{command.command&&<pre>{command.command}</pre>}{command.workdir&&<p className="subtle">工作目录：{command.workdir}</p>}<pre className="task-log">{command.log||'没有保存的命令输出。'}</pre></details>)}
      {checks.map(check=><details className="task-command" key={check.runId}><summary>{check.title||'后台检查'} · {taskLabels[check.status]||check.status}{check.exitCode!=null&&` · 退出码 ${check.exitCode}`}</summary>{check.command&&<pre>{check.command}</pre>}<pre className="task-log">{check.log||check.output||'没有保存的检查输出。'}</pre></details>)}
      {media.map(operation=><details className="task-command" key={operation.id}><summary>{taskMediaLabels[operation.operation]||'媒体处理'} · {taskMediaStatus(operation)}</summary>
        {operation.generation?.model&&<p className="subtle">模型：{operation.generation.model}{operation.generation?.taskId?' · 任务 '+operation.generation.taskId:''}</p>}
        {operation.visualReview?.checkedFrameIndices?.length>0&&<p className="subtle">实查 {operation.visualReview.checkedFrameIndices.length}/{operation.visualReview.totalFrames} 帧（索引 {operation.visualReview.checkedFrameIndices.join('、')}）</p>}
        {operation.visualReview?.conclusion&&<p>{operation.visualReview.conclusion}</p>}
        {operation.visualReview?.limitation&&<p className="subtle">{operation.visualReview.limitation}</p>}
        {operation.error&&<p className="error">{errorText({message:operation.error})}</p>}
      </details>)}
      {!!evidence.steps?.length&&<details><summary>工具记录 · {evidence.steps.length} 项</summary><ol className="team-evidence-steps">{evidence.steps.map((step,index)=><li key={step.id||index}><strong>{step.tool}</strong> · {taskLabels[step.status]||step.status}{step.tool==='task_command'&&commandNote(step.id)}{step.exitCode!=null&&` · 退出码 ${step.exitCode}`}<pre>{step.output||'无保存输出'}</pre></li>)}</ol></details>}
      {!commands.length&&!checks.length&&<p className="subtle">本版没有命令或测试记录；完成摘要不代表测试已通过。</p>}
    </details>
    {review?.decision?.summary&&<p className="team-callout">处理意见：{review.decision.summary}</p>}
    {review?.status==='needs_user'&&review.diagnostic&&<p className="team-callout">自动验收未完成：{diagnosticText(review.diagnostic)}</p>}
    {api&&!readOnly&&<ResultSkills api={api} detail={detail} report={report} review={review} latest={view.latest&&!view.evidenceChanged&&!view.verificationFailed} disabled={disabled||busy}/>}
    {!readOnly&&view.latest&&<ReviewControls className="team-review-actions">
      {shotNotice&&<summary>处理本轮执行报告</summary>}
      {review?.canRetry&&<div className="task-actions"><button disabled={disabled||busy} onClick={()=>void send('tasks/management',{...binding,reviewId:review.id,retryReview:true})}>仅重试验收</button><p className="subtle">复用本版成果与证据，继续只读检查；不重新执行原任务。</p></div>}
      {detail.filmProduction&&<p className="subtle">单个镜头的修改意见可在上方对应镜头反馈，也可在{detail.task.projectId?<a href={'/workbench#/work/project/'+encodeURIComponent(detail.task.projectId)}>项目对话</a>:'项目对话'}中指明镜号。</p>}
      <label>{film?'本轮执行报告的问题或返工要求':'回答问题或说明返工要求'}<textarea rows={3} maxLength={4000} value={text} onChange={e=>setText(e.target.value)} placeholder={film?'说明本轮交付需要补充什么，或回答报告中的问题':'说明缺少什么、需要调整什么，或回答总管的问题'}/></label>
      <div className="task-actions"><button type="button" disabled={disabled||!view.canAccept||incompleteFeature} onClick={()=>void decide('accept')}>{film?'通过本轮验收':'验收通过'}</button><button type="button" disabled={disabled||!view.actionable||!text.trim()} onClick={()=>void decide('request_changes')}>{film?'要求本轮返工':'要求返工'}</button>{report.status==='waiting_input'&&<button type="button" disabled={disabled||!view.actionable||!text.trim()} onClick={()=>void decide('answer')}>提交回答</button>}<button type="button" disabled={disabled||!view.actionable||!text.trim()} onClick={()=>void decide('needs_user')}>留待我处理</button></div>
      <p className="subtle">{film?'要求本轮返工会按填写的说明接续这条任务。':'打开文件、验收成果和应用代码是独立操作。验收通过不会自动合入原工程。'}</p>
    </ReviewControls>}
    {!!detail.teamReview?.reviews?.length&&<details className="team-review-history"><summary>验收与处理记录 · {detail.teamReview.reviews.length}</summary><ol>{[...detail.teamReview.reviews].sort((a,b)=>(b.createdAt??0)-(a.createdAt??0)).map(item=><li key={item.id}><strong>{reviewLabels[item.status]||item.status}</strong><small>{item.createdAt?new Date(item.createdAt).toLocaleString('zh-CN'):''}</small><p>{item.decision?.summary||(item.error?errorText({message:item.error}):'等待处理')}</p>{item.decision?.instruction&&<p>接续要求：{item.decision.instruction}</p>}</li>)}</ol></details>}
  </section>;
}

export function TaskCoordination({detail,team,tasks=[],action,disabled=false}){
  const {enabled}=useDeveloperMode();
  const {task}=detail,management=detail.teamReview?.management??task.management;
  const historyOnly=developmentHistoryOnly(task,enabled);
  const readOnly=historyOnly||taskUnavailable(task);
  const [maxReworks,setMaxReworks]=useState(management?.maxReworks??2),[assignee,setAssignee]=useState(task.assignedBotId??''),[handoff,setHandoff]=useState('');
  const [tokenBudget,setTokenBudget]=useState(budgetInput(management?.tokenBudget)),[budgetMinutes,setBudgetMinutes]=useState(budgetMinutesInput(management?.timeBudgetMs));
  const [schedule,setSchedule]=useState({dependsOn:task.dependsOn??[],priority:task.priority??'normal',dueAt:localDateValue(task.dueAt)});
  const send=useBoundAction(action),bound={id:task.id,runId:task.runId};
  useEffect(()=>{setAssignee(task.assignedBotId??'');setHandoff('');setMaxReworks(management?.maxReworks??2);setTokenBudget(budgetInput(management?.tokenBudget));setBudgetMinutes(budgetMinutesInput(management?.timeBudgetMs));setSchedule({dependsOn:task.dependsOn??[],priority:task.priority??'normal',dueAt:localDateValue(task.dueAt)});},[task.id,task.runId,task.assignmentVersion]);
  const budget=managementExecutionBudget({tokenBudget,budgetMinutes}),validBudgets=Number.isInteger(maxReworks)&&maxReworks>=0&&maxReworks<=5&&!!budget;
  const target=assignee||team?.chiefBotId,selected=target===team?.chiefBotId?'':assignee;
  const dependencies=(task.dependsOn??[]).map(id=>tasks.find(t=>t.id===id)??{id,title:id});
  return <section className="task-coordination" aria-label="任务安排">
    {management&&!task.managementReview&&!task.parentTaskId&&<details className="task-management" open><summary>总管跟进</summary>
      {!readOnly&&<label className="task-check"><input type="checkbox" checked={!!management.enabled} disabled={disabled} onChange={e=>void send('tasks/management',{...bound,enabled:e.target.checked})}/>启用成果检查与跟进</label>}
      {!readOnly&&<p className="subtle">{management.enabled?'独立检查成果与执行证据；符合要求自动验收，需要你判断时会提示。':'独立检查会复用已有成果和执行证据，后续按验收意见处理。'}</p>}
      <p className="subtle">已自动返工 {management.usedReworks??0} / {management.maxReworks??2} 次 · {managementUsageLabel(management)}</p>
      {!readOnly&&<><label>最多自动返工次数<input type="number" min={0} max={5} value={maxReworks} onChange={e=>setMaxReworks(Number(e.target.value))}/></label>
      <details><summary>累计执行预算 · {budget&&Object.values(budget).every(value=>value===0)?'不限制':'自定义'}</summary><label>累计 Token 上限<input type="number" min={1000} max={3000000} placeholder="不限制" value={tokenBudget} onChange={e=>setTokenBudget(e.target.value)}/></label><label>累计运行时间（分钟）<input type="number" min={1/60} max={480} step="any" placeholder="不限制" value={budgetMinutes} onChange={e=>setBudgetMinutes(e.target.value)}/></label><p className="subtle">任务执行与独立检查共用累计预算。留空表示不限制；填写上限后，达到上限会停止自动跟进，等待你处理。修改用于后续轮次，当前执行保留本轮预算。</p></details>
      <div className="task-actions"><button type="button" disabled={disabled||!validBudgets} onClick={()=>void send('tasks/management',{...bound,maxReworks,...budget})}>保存跟进设置</button>{management.enabled&&<button type="button" disabled={disabled} onClick={()=>void send('tasks/management',{...bound,paused:!management.paused})}>{management.paused?'恢复总管跟进':'暂停总管跟进'}</button>}</div></>}
      {historyOnly&&!taskUnavailable(task)&&management.enabled&&!management.paused&&<button type="button" disabled={disabled}
        onClick={()=>void send('tasks/management',{...bound,paused:true})}>暂停总管跟进</button>}
      {management.paused&&<p className="team-callout">总管跟进已暂停。{!readOnly&&'恢复后会按当前成果和预算继续检查。'}</p>}
    </details>}
    <details className="task-command"><summary>优先级与依赖</summary><p>优先级：{priorityLabels[task.priority]||'普通'}{task.dueAt?` · 截止 ${new Date(task.dueAt).toLocaleString('zh-CN')}`:''}</p>
      {!!dependencies.length&&<ul>{dependencies.map(t=><li key={t.id}>{t.title}</li>)}</ul>}
      {task.blockedReason&&<p className="team-callout">暂未开始：{dependencyReason(task.blockedReason,tasks)}</p>}
      {!!task.inputsStale?.length&&<p className="team-callout">前置成果有更新，请核对后重新安排任务。</p>}
      {!readOnly&&!task.selfDevelopment&&canEditDependencies(detail)&&<><TaskPlanningFields value={schedule} tasks={tasks} taskId={task.id} disabled={disabled} onChange={patch=>setSchedule({...schedule,...patch})}/><button type="button" disabled={disabled} onClick={()=>void send('tasks/dependencies',{...bound,...schedule,dueAt:schedule.dueAt?new Date(schedule.dueAt).getTime():null})}>保存任务安排</button></>}
    </details>
    {!readOnly&&team&&task.kind==='agent'&&<details className="task-handoff"><summary>交接给其他员工</summary><AssigneeSelect team={team} value={selected} onChange={setAssignee}/><label>交接说明<textarea rows={3} maxLength={4000} value={handoff} onChange={e=>setHandoff(e.target.value)} placeholder="交代当前进度、需要保留的成果和下一步要求"/></label>
      <button type="button" disabled={disabled||task.kind!=='agent'||!target||target===task.assignedBotId||!handoff.trim()||task.handoff?.status==='stopping'} onClick={()=>void send('tasks/reassign',{...bound,assignmentVersion:task.assignmentVersion,assignedBotId:target,summary:handoff.trim(),...(detail.teamReview?.current?.runId===task.runId?{reportId:detail.teamReview.current.id}:{})})}>提交交接</button>
      {task.handoff&&<p className="subtle">{task.handoff.status==='stopping'?'正在停止原作业并准备交接。':'交接记录已保存。'}</p>}
    </details>}
  </section>;
}
