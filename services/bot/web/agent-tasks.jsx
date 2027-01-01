import React,{useEffect,useRef,useState} from 'react';
import {supportsSelfDevelopment} from '../projects/scenes.mjs';
import {useDeveloperMode} from './developer-mode.jsx';
import {AssigneeSelect} from './team.jsx';
import {EventRules} from './event-rules.jsx';
import {ResearchSources} from './research-sources.jsx';
import {TaskPlanningFields} from './team-results.jsx';
import {errorText} from './api.mjs';
import {arkCredentialNotice} from './operation-view.mjs';
import {ArkCredentialNotice} from './ark-credential-notice.jsx';
import {activeTask,developmentHistoryOnly,taskLabels,appendTaskLog,taskUnavailable,taskMediaLabels,taskMediaStatus} from './task-view.mjs';
import {agentExecutionBudget,executionBudgetLabel} from './task-budget.mjs';
import {TaskSkillSelect,TaskSkillUsage,TaskVideoProgress} from './skills.jsx';
import {skillSelection} from './skill-view.mjs';
import {createPortal} from 'react-dom';
import {DevelopmentRelease} from './development-release.jsx';
import {FeaturePreview} from './feature-preview.jsx';
const fresh={assignedBotId:'',workspaceMode:'general',inputs:'',title:'',goal:'',constraints:'',acceptanceCriteria:'',permission:'full',minutes:'',maxSteps:'',tokenBudget:'',autoContinue:0,managementEnabled:null,maxReworks:2,dependsOn:[],priority:'normal',dueAt:'',skillMode:'auto',skillNames:[]};
const developmentScope='员工在独立工作树中修改工作台前端、添加测试并运行验证器。验收通过后，可选择只应用源码，或构建并升级正式版。未经你确认不会安装。';
export function useTaskProjectBinding(projects){
  const {enabled}=useDeveloperMode();
  const [draft,setDraft]=useState(null),captured=useRef(null),state=projects?.state;
  const project=projects?.projects?.find(project=>project.id===state?.projectId);
  const historyOnly=!enabled&&!!project?.selfDevelopment;
  const current=state?{projectId:state.projectId,revision:state.revision}:null;
  // The local marker must not change the host's expectedProject payload.
  const confirm=()=>{
    captured.current=current;
    setDraft(current?{...current,selfDevelopment:project?.selfDevelopment}:null);
  };
  const capture=()=>{if(!captured.current&&current)confirm();return captured.current;};
  const reset=()=>{captured.current=null;setDraft(null);};
  const stale=!!draft&&(!current||draft.projectId!==current.projectId||draft.revision!==current.revision);
  const unavailable=!!projects&&(!state?.projectId||!Number.isSafeInteger(state.revision)||state.focus!=='work'||project?.status==='archived');
  return {capture,reset,confirm,stale,unavailable,historyOnly,restrictedDraft:!enabled&&!!draft?.selfDevelopment,blocked:stale||unavailable||historyOnly,project,name:project?.name||state?.projectId};
}
export function TaskProjectNotice({binding,retrying,disabled}){
  if(retrying)return <p className="subtle" role="status">重试只核对原项目中的同一任务，当前项目和编辑内容不会替换原提交。</p>;
  if(binding.unavailable)return <p className="subtle" role="status">当前不在可执行的工作项目中，请从项目入口选择或接续项目后再新建任务。</p>;
  if(binding.stale)return <p className="subtle" role="status">当前项目已变化，任务草稿已保留。请核对后再提交到{binding.name}。<button type="button" disabled={disabled} onClick={binding.confirm}>确认使用当前项目</button></p>;
  return binding.name?<p className="subtle">任务所属项目：{binding.name}</p>:null;
}
export function RestrictedTaskDraft({retrying,disabled,discard}){
  return <div className="task-create">
    <p role="status">{retrying?'上次提交结果待核对，请先查看任务记录。':'这份任务草稿当前不可用。'}</p>
    <button type="button" disabled={disabled} onClick={discard}>放弃草稿并新建</button>
  </div>;
}
export function AgentTaskForm({api,action,onSelect,disabled,team,tasks=[],projects}){
  const [form,setForm]=useState(fresh),[submitting,setSubmitting]=useState(false),submission=useRef(null),inflight=useRef(false);
  const binding=useTaskProjectBinding(projects);
  const budget=agentExecutionBudget(form);
  const research=form.workspaceMode==='research';
  const {enabled}=useDeveloperMode();
  const selfDevelopment=form.workspaceMode==='self-development';
  // Never reinterpret a hidden template as a normal task, or replay its
  // retained request after a lost response and a mode/project switch.
  const restricted=binding.restrictedDraft||(!enabled&&(selfDevelopment||submission.current?.selfDevelopment));
  const sourceMissing=selfDevelopment&&(!binding.project?.directory||!supportsSelfDevelopment(binding.project.sceneId));
  const managementEnabled=selfDevelopment||(form.managementEnabled??true);
  const blocked=binding.blocked||sourceMissing||!budget||(!selfDevelopment&&!research&&form.skillMode==='explicit'&&!form.skillNames.length);
  const field=(key,value)=>setForm({...form,[key]:value});
  async function submit(e){
    e.preventDefault();if(binding.historyOnly||restricted||disabled||inflight.current||!submission.current&&blocked)return;
    if(!submission.current){
      const {skillMode,skillNames,currentFile,documentOutputPath,...fields}=form,expectedProject=binding.capture();
      // Other templates may have retained drafts for files, dependencies and tools.
      const settings=selfDevelopment?{
        title:form.title,goal:form.goal,constraints:form.constraints,acceptanceCriteria:form.acceptanceCriteria,
        workspaceMode:'code',selfDevelopment:true,permission:'full',skillNames:[],inputFiles:[],autoContinue:0,
      }:{
        ...fields,...(research?{workspaceMode:'documents',documentResearch:true,currentFile:!!currentFile,
          ...(form.permission==='full'&&documentOutputPath?.trim()?{documentOutputPath:documentOutputPath.trim()}:{})}:{}),
        ...(research?{skillNames:[]}:skillSelection(skillMode,skillNames)),
        inputFiles:form.inputs.split('\n').map(s=>s.trim()).filter(Boolean),
        autoContinue:!research&&form.permission==='full'?Number(form.autoContinue):0,
        dueAt:form.dueAt?new Date(form.dueAt).getTime():null,
      };
      submission.current={...settings,...budget,assignedBotId:form.assignedBotId||undefined,id:crypto.randomUUID(),kind:'agent',
        managementEnabled,maxReworks:Number(form.maxReworks),...(expectedProject?{expectedProject:{...expectedProject}}:{})};
    }
    inflight.current=true;setSubmitting(true);
    try{
      const result=await action('background-task-start',submission.current,{rethrow:true});
      if(result){submission.current=null;binding.reset();setForm(fresh);onSelect(result.task.id);}
    }catch(error){if(error.code!=='network')submission.current=null;}finally{inflight.current=false;setSubmitting(false);}
  }
  if(binding.historyOnly)return null;
  if(restricted)return <RestrictedTaskDraft retrying={!!submission.current} disabled={disabled||submitting}
    discard={()=>{submission.current=null;binding.reset();setForm(fresh);}}/>;
  return <details className="task-create"><summary>新建 Agent 工作任务</summary><form onSubmit={submit} onChangeCapture={binding.capture}>
    <TaskProjectNotice binding={binding} retrying={!!submission.current} disabled={disabled||submitting}/>
    <label>任务模板<select value={form.workspaceMode} onChange={e=>field('workspaceMode',e.target.value)}><option value="general">通用工作（默认）</option><option value="research">文件研究（固定版本）</option><option value="code">代码工程</option>{enabled&&<option value="self-development">OpenNova 自主开发</option>}<option value="documents">文本资料整理</option></select></label>
    <p className="subtle">{selfDevelopment?'可为 OpenNova 工作台前端新增或修改功能。从「软件开发 → OpenNova 自主开发」打开源码，也可使用已关联本机 OpenNova Git 源码的通用项目。':research?'使用提交时的文件版本。切换项目不影响研究；重启后从已确认的进度继续。':form.workspaceMode==='code'?'复制当前代码工程到独立工作目录，可查看差异并按需应用成果。':form.workspaceMode==='documents'?'将指定的文本资料复制到独立工作目录，成果单独保存。':'创建独立工作目录，可按需带入文件，保存脚本、报告和其他成果。'}</p>
    {sourceMissing&&!binding.blocked&&!submission.current&&<p className="error" role="alert">{errorText({code:'self_development_source_required'})}</p>}
    <AssigneeSelect team={team} value={form.assignedBotId} onChange={v=>setForm({...form,assignedBotId:v,skillNames:[]})}/>
    {!selfDevelopment&&form.workspaceMode!=='code'&&<label>输入文件{research?'（文件名或路径，每行一个）':'（项目内相对路径，每行一个）'}<textarea rows={3} required={form.workspaceMode==='documents'||research&&!form.currentFile} value={form.inputs} onChange={e=>field('inputs',e.target.value)}/></label>}
    {research&&<><label className="task-check"><input type="checkbox" checked={!!form.currentFile} onChange={e=>field('currentFile',e.target.checked)}/>引用提交时的当前文件</label>
      {form.permission==='full'&&<label>Word 或 PDF 保存路径（选填）<input value={form.documentOutputPath??''} onChange={e=>field('documentOutputPath',e.target.value)} placeholder="例如：研究报告.docx，不能与现有文件重名"/></label>}</>}
    <label>任务名称<input required maxLength={160} value={form.title} onChange={e=>field('title',e.target.value)}/></label>
    <label>任务目标<textarea required rows={4} maxLength={8000} value={form.goal} onChange={e=>field('goal',e.target.value)}/></label>
    <label>约束<textarea rows={3} maxLength={4000} value={form.constraints} onChange={e=>field('constraints',e.target.value)}/></label>
    <label>验收标准（选填）<textarea rows={3} maxLength={4000} value={form.acceptanceCriteria} onChange={e=>field('acceptanceCriteria',e.target.value)} placeholder={selfDevelopment?'说明希望看到的效果和需要保留的原有行为':'例如：交付报告，列出来源，验证脚本退出码为 0'}/></label>
    {api&&!research&&!selfDevelopment&&<TaskSkillSelect api={api} botId={form.assignedBotId||team?.chiefBotId} mode={form.skillMode} names={form.skillNames} onChange={({mode,names})=>setForm({...form,skillMode:mode,skillNames:names})} disabled={disabled}/>}
    <label className="task-check"><input type="checkbox" disabled={selfDevelopment} checked={managementEnabled} onChange={e=>field('managementEnabled',e.target.checked)}/>自动检查成果并跟进</label>
    {managementEnabled&&<label>最多自动返工次数<input type="number" required min={0} max={5} value={form.maxReworks} onChange={e=>field('maxReworks',Number(e.target.value))}/></label>}
    {selfDevelopment?<p className="subtle">系统会自动匹配相关的已验收任务经验和已启用技能，供本轮开发参考。{developmentScope}</p>:<>
    <p className="subtle">{managementEnabled?'无论总管还是员工执行，完成后都会独立检查成果与实际执行证据；符合要求自动验收，需要你判断时再交给你处理。':'自动检查已关闭，完成后由你查看并验收成果。'}</p>
    <TaskPlanningFields value={form} tasks={tasks} onChange={patch=>setForm({...form,...patch})}/>
    <label>执行权限<select value={form.permission} onChange={e=>field('permission',e.target.value)}><option value="full">{research?'读取并生成成果（默认）':'完整执行（Full Access，默认）'}</option><option value="read-only">只读</option></select></label>
    <p className="subtle">{form.permission==='read-only'?'读取资料并查询信息；不生成文件。':research?'可以读取固定资料并生成研究成果，默认保存到任务目录。':'可读写当前系统用户有权访问的任意目录，并使用已接入的命令、联网及浏览器工具。成果默认保存在独立目录，仍遵守任务约束。'}</p>
    {!research&&form.permission==='full'&&<><label className="task-check"><input type="checkbox" checked={!!form.autoContinue} onChange={e=>field('autoContinue',e.target.checked?2:0)}/>测试完成后自动接续</label>{!!form.autoContinue&&<label>最多自动接续次数<input required type="number" min={1} max={5} value={form.autoContinue} onChange={e=>field('autoContinue',Number(e.target.value))}/></label>}<p className="subtle">默认关闭。启用后允许 Agent 提交后台验证，结果到达时按规则接续；规则有效期 24 小时。</p></>}
    </>}
    <details><summary>执行预算 · {budget&&Object.values(budget).every(value=>value===0)?'不限制':'自定义'}</summary><p className="subtle">默认不限制；需要上限时填写，留空可取消该项限制。</p><label>最多模型步骤<input type="number" min={1} max={128} placeholder="不限制" value={form.maxSteps} onChange={e=>field('maxSteps',e.target.value)}/></label><label>Token 预算<input type="number" min={1000} max={1000000} placeholder="不限制" value={form.tokenBudget} onChange={e=>field('tokenBudget',e.target.value)}/></label><label>最长运行时间（分钟）<input type="number" min={1/60} max={120} step="any" placeholder="不限制" value={form.minutes} onChange={e=>field('minutes',e.target.value)}/></label></details>
    <button className="task-primary" disabled={disabled||submitting||!submission.current&&blocked} type="submit">{submitting?'正在提交…':submission.current?'重试原任务提交':'提交 Agent 任务'}</button>
  </form></details>;
}
const deliveryLabels={pending:'待处理',sending:'正在提交',delivered:'已接收',unknown:'接收情况待核对'};
export function AgentTaskDetail({api,detail,currentRun,action,disabled,busy,onSelect,releaseSlot}){
  const {task}=detail,[text,setText]=useState(''),[diff,setDiff]=useState(null),[applied,setApplied]=useState(false);
  const {enabled}=useDeveloperMode();
  const historyOnly=developmentHistoryOnly(task,enabled);
  const featureApplied=task.selfDevelopment&&(applied||!!task.featureRelease||detail.applications?.some(record=>record.status==='applied'));
  const stopped=taskUnavailable(task)||featureApplied;
  const unavailable=stopped||historyOnly;
  const readonly=(task.permission??(task.mode==='analysis'?'read-only':'full'))==='read-only';
  const codeWorkspace=!task.workspaceMode||task.workspaceMode==='code';
  const selfDevelopment=task.selfDevelopment===true;
  const awaitingAcceptance=selfDevelopment&&task.reviewStatus!=='accepted';
  const research=task.documentResearch&&task.inputSnapshot?.version===2;
  const permissionLabel=readonly?'只读':research?'读取并生成成果':task.policyVersion>=2?'完整执行（Full Access）':'可写（历史权限）';
  const currentReport=detail.teamReview?.current;
  const patch=currentReport?.evidence?.candidateReview;
  const receipt=detail.applications?.find(item=>item.status==='applied');
  const release=task.featureRelease;
  const samePatch=patch?.status==='passed'&&patch.patchCurrent!==false&&patch.patchSha256&&
    (receipt??diff)?.patchSha256===patch.patchSha256&&currentReport?.runId===task.runId;
  const retryInstall=release?.phase==='failed';
  const historicalInstall=release?.phase==='superseded';
  const currentAttempt=!currentRun||currentRun.id===task.runId;
  const showRelease=enabled&&selfDevelopment&&task.status==='completed'&&!taskUnavailable(task)&&currentAttempt&&
    !readonly&&codeWorkspace&&!awaitingAcceptance&&(!featureApplied||!!release);
  const canRecheck=selfDevelopment&&task.canContinue&&['failed','interrupted','completed'].includes(task.status)&&
    !['accepted','reviewing','queued'].includes(task.reviewStatus)&&currentReport?.runId===task.runId&&
    currentReport?.evidence?.candidateReview?.patchSha256&&currentReport.evidence.candidateReview.status!=='passed'&&
    currentReport.evidence.candidateReview.patchCurrent!==false;
  const hasReport=[detail.teamReview?.current,...(detail.teamReview?.history??[])].some(r=>r?.runId===currentRun?.id);
  const actions=useRef(new Map());
  useEffect(()=>{setDiff(null);setApplied(false);},[task.id,task.runId]);
  useEffect(()=>{setDiff(null);},[currentReport?.id,release?.phase,currentAttempt,historyOnly]);
  async function dispatch(name,extra={}){
    const key=JSON.stringify([name,task.runId,extra]);if(!actions.current.has(key))actions.current.set(key,crypto.randomUUID());
    return action(name,{id:task.id,runId:task.runId,actionId:actions.current.get(key),messageId:actions.current.get(key),...extra});
  }
  async function send(name){const result=await dispatch(name,{text});if(result)setText('');}
  const showFiles=!unavailable&&(!selfDevelopment||currentAttempt)&&<button type="button" className="wb-btn-secondary"
    disabled={disabled||!task.canContinue} onClick={async()=>{
      if(showRelease&&diff){setDiff(null);return;}
      const value=await dispatch('background-task-diff');if(value){setDiff(value);setApplied(false);}
    }}>{showRelease&&diff?'收起文件差异':'查看文件差异'}</button>;
  const applySource=(!selfDevelopment||currentAttempt)&&!unavailable&&diff&&!diff.empty&&!applied&&
    <button type="button" className="wb-btn-secondary"
      disabled={disabled||busy||!task.canContinue||awaitingAcceptance||!!(selfDevelopment&&patch&&!samePatch)}
      onClick={async()=>{
        const value=await dispatch('background-task-apply',{revision:diff.revision});
        if(value?.application?.status==='applied')setApplied(true);
      }}>应用到原工程</button>;
  const changes=!historyOnly&&!readonly&&codeWorkspace&&<>
    {showRelease?<DevelopmentRelease task={task} detail={detail} diff={diff} action={action} disabled={disabled||busy}>
      {showFiles}{applySource}
    </DevelopmentRelease>:<>
      <h4>文件修改</h4>
      {selfDevelopment?<p className="subtle">{!currentAttempt?'请切回最新执行记录查看本轮修改。':
        featureApplied?'源码已更新，无需再次应用。下一次迭代请新建自主开发任务。':
        '可以预览修改。当前版本尚未通过验收，暂不能应用到原工程。'}</p>:
        <p className="subtle">这里只显示独立工作目录的待应用修改，外部目录修改不包含在内。{!unavailable&&'先查看差异，再应用到原工程；原文件已变化时会停止，不会自动提交 Git。'}</p>}
      {showFiles&&<div className="task-actions">{showFiles}</div>}
    </>}
    {release?.message&&currentAttempt&&!(showRelease&&historicalInstall)&&<p role={retryInstall?'alert':'status'} className={retryInstall?'error':'task-intro'}>{release.message}</p>}
    {currentAttempt&&(retryInstall||historicalInstall)&&release.logPath&&<details className="task-command">
      <summary>{historicalInstall?'历史升级日志位置':'本次升级日志位置'}</summary><p>{release.logPath}</p>
    </details>}
    {diff&&<><p className="subtle">{diff.empty?'没有待应用的修改。':`${diff.files.length} 个文件：${diff.files.join('、')}`}</p>
      {!diff.empty&&<>{selfDevelopment&&<FeaturePreview diff={diff}/>}<pre className="task-log" aria-label="文件差异">{diff.patch}</pre></>}
    </>}
    {applied&&!release&&<p className="task-intro" role="status">已应用到原工程。</p>}
    {!showRelease&&applySource&&<div className="task-actions">{applySource}</div>}
    {!!detail.applications?.length&&<details className="task-command"><summary>应用记录</summary>{detail.applications.map(a=><p key={a.actionId}>{a.status==='applied'?'已应用':'应用结果待核对，请检查原文件'} · {new Date(a.createdAt).toLocaleString()}</p>)}</details>}
  </>;
  return <div className="agent-task">
    <p className="task-intro">{historyOnly?'历史记录':selfDevelopment?'OpenNova 自主开发 · 工作台前端':permissionLabel+' · '+(research?'文件研究（固定版本）':({general:'通用工作',code:'代码工程',documents:'文本资料整理'})[task.workspaceMode??'code'])} · {executionBudgetLabel(task)}</p>
    {!historyOnly&&selfDevelopment&&<p className="subtle">{developmentScope}</p>}
    {!historyOnly&&!selfDevelopment&&!readonly&&!research&&task.policyVersion>=2&&<p className="subtle">可访问当前系统用户有权访问的任意目录；仍须遵守下方目标与约束，系统权限不会自动提升。</p>}
    {!historyOnly&&!selfDevelopment&&!readonly&&!research&&!(task.policyVersion>=2)&&<p className="subtle">此任务保留创建时的工具权限。新建任务可使用通用执行能力。</p>}
    <details className="task-command" open><summary>目标与约束</summary><p>{task.goal}</p>{task.constraints&&<p>{task.constraints}</p>}</details>
    <TaskSkillUsage detail={detail} currentRun={currentRun}/>
    {(detail.filmProduction||task.awaiting?.kind!=='video'||currentRun?.id!==task.runId)&&<TaskVideoProgress api={api} detail={detail} currentRun={currentRun}/>}
    <TaskMediaProgress detail={detail} currentRun={currentRun}/>
    {currentRun?.researchResume&&<p className="subtle">服务重启后已接续本轮研究，沿用原文件版本和已确认的工具结果。</p>}
    {currentRun?.instruction&&<p className="task-intro">本轮接续要求：{currentRun.instruction}</p>}
    {!historyOnly&&currentRun?.id===task.runId&&currentRun.summaryRecovery&&<p className="subtle">本轮仅补汇总。已收到的自动接续事件继续保留，等待你明确“接续任务”后再按原规则处理。</p>}
    {task.question&&<p className="task-question" role="status">{unavailable?'本轮问题：':'需要补充信息：'}{task.question}</p>}
    {!stopped&&(activeTask(task)||task.status==='waiting_event')&&!['cancelling','pausing'].includes(task.status)&&<div className="task-actions"><button disabled={disabled} onClick={()=>void dispatch('background-task-pause')}>暂停任务</button></div>}
    {!unavailable&&<><label>补充要求或接续说明<textarea rows={3} maxLength={4000} value={text} onChange={e=>setText(e.target.value)} placeholder="例如：保留原接口，并补充测试"/></label>
    <p className="subtle">补充要求在当前轮次结束后处理。任务已停止时，请点击“接续任务”；需要立即停下请先暂停。</p>
    <div className="task-actions"><button disabled={disabled||!text.trim()} onClick={()=>void send('background-task-message')}>保存补充要求</button>{task.canContinue&&<button disabled={disabled} onClick={()=>void send('background-task-continue')}>接续任务</button>}{task.canRecoverSummary&&currentRun?.id===task.runId&&<button disabled={disabled||busy} onClick={()=>void dispatch('background-task-continue',{summaryOnly:true,reportId:detail.teamReview?.current?.id})}>仅补汇总</button>}</div>
    {canRecheck&&<div className="task-actions"><button type="button" disabled={disabled||busy||!!text.trim()}
      onClick={()=>void dispatch('background-task-continue',{verifyOnly:true,reportId:currentReport.id})}>仅重新验证</button>
      <span className="subtle">保留现有源码，重跑构建和测试，按跟进设置交由总管验收。</span></div>}
    {task.canRecoverSummary&&<p className="subtle">已保存的工具步骤成功，可仅补充汇总；该操作不运行命令或修改文件。继续做其他工作请使用“接续任务”。</p>}</>}
    {!!detail.messages?.length&&<details className="task-command"><summary>补充记录（{detail.messages.length}）</summary>{detail.messages.map(m=><p key={m.id}><strong>{Object.hasOwn(deliveryLabels,m.delivery?.status)?deliveryLabels[m.delivery.status]:deliveryLabels.unknown}</strong> · {m.text}</p>)}</details>}
    {currentRun?.progress&&<p className="subtle">本轮：{currentRun.progress.steps} 个模型步骤 · {currentRun.progress.toolCalls} 次工具调用 · {currentRun.progress.estimatedTokens?'约 ':''}{currentRun.progress.totalTokens||'暂未报告'} Token{currentRun.progress.estimatedTokens?'（估算）':''}</p>}
    {!historyOnly&&!selfDevelopment&&(task.policyVersion>=2||task.workspaceMode!=='documents')&&<EventRules detail={detail} currentRun={currentRun} action={action} disabled={disabled} readOnly={unavailable} onSelect={onSelect}/>}
    <h4>执行步骤</h4>
    {currentRun?.jobs?.length?<ol className="agent-steps">{currentRun.jobs.map(j=><AgentStep key={j.id} api={api} taskId={task.id} runId={currentRun.id} job={j}/>)}</ol>:<p className="subtle">尚无工具执行记录。</p>}
    {!hasReport&&currentRun?.result&&<><h4>本轮报告</h4><pre className="task-report">{currentRun.result.text||errorText({message:currentRun.result.error})}</pre></>}
    {!hasReport&&<ResearchSources sources={currentRun?.result?.sources??[]}/>}
    {showRelease&&releaseSlot?createPortal(changes,releaseSlot):changes}
    {detail.workspace&&<details className="task-command"><summary>独立工作目录</summary><p>{detail.workspace.path}</p></details>}
  </div>;
}

function TaskMediaProgress({detail,currentRun}){
  const records=(detail.media?.records??[]).filter(item=>item.runId===currentRun?.id||item.id===currentRun?.mediaResume?.operationId||item.id===currentRun?.result?.awaiting?.mediaOperationId);
  if(!records.length)return null;
  const credentialNotice=arkCredentialNotice(records);
  return <details className="task-video-progress" open><summary>图片与 GIF 进度</summary>{records.map(item=><article key={item.id}>
    <strong>{taskMediaLabels[item.operation]||'媒体处理'} · {taskMediaStatus(item)}</strong>
    {item.generation?.taskId&&<p className="subtle">{item.generation.provider==='spark'?'Spark':'Seedance'} 任务 {item.generation.taskId}</p>}
    {item.error&&<p className="error">{errorText({message:item.error})}</p>}
    {item.localFollow==='stopped'&&<p className="subtle">远端任务可能仍在运行；接续时可以跟进以前的任务。</p>}
  </article>)}{credentialNotice&&<ArkCredentialNotice {...credentialNotice}/>}</details>;
}

function AgentStep({api,taskId,runId,job}){
  const [open,setOpen]=useState(false),[log,setLog]=useState(null),[error,setError]=useState('');
  useEffect(()=>{
    if(!open||job.tool!=='task_command')return;
    let stopped=false,timer,current={runId,offset:0,text:'',earlier:false};
    const refresh=async()=>{
      let more=false;
      try{const chunk=await api.call('background-task-log',{id:taskId,runId,stepId:job.id,offset:current.offset});
        if(stopped)return;current=appendTaskLog(current,chunk,24000);setLog(current);setError('');more=chunk.hasMore;
      }catch(e){if(!stopped)setError(errorText(e));}
      if(!stopped)timer=setTimeout(refresh,more?30:1000);
    };void refresh();return()=>{stopped=true;clearTimeout(timer);};
  },[open,taskId,runId,job.id]);
  return <li><details onToggle={e=>setOpen(e.currentTarget.open)}><summary>{job.tool} · {taskLabels[job.status]||job.status}{job.exitCode!=null&&` · 退出码 ${job.exitCode}`}</summary>
    <pre>{JSON.stringify(job.arguments,null,2)}</pre>
    {job.tool==='task_command'?<><pre className="task-log" aria-label="命令步骤日志">{log?.text||job.error||'暂时没有输出。'}</pre>{error&&<p role="alert">{error}</p>}{(log?.earlier||log?.truncated)&&<p className="subtle">这里只显示最近的已保存日志；完整路径见下方。</p>}</>:<pre className="task-log">{job.output||job.error||'执行中…'}</pre>}
    {job.logPath&&<p className="subtle">完整命令日志：{job.logPath}</p>}
  </details></li>;
}
