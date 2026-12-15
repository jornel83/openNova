/** One supervised subscription task. The worker owns the whole process group. */
import {constants, closeSync, fstatSync, openSync, readSync, realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {runAntigravityTask} from '../../agent/antigravity.mjs';
import {createModelProviderStore} from '../model-providers.mjs';
import {prepareDocuments, validateGeneralInputs} from './documents.mjs';
import {stageTaskInputs} from './inputs.mjs';
import {readJson, saveJson} from './agent-files.mjs';
import {createTaskActivity} from './activity.mjs';
import {taskFailure} from './failure.mjs';

process.umask(0o077);
const spec = readJson(process.argv[2]);
const controller = new AbortController();
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => controller.abort());
const resultPath = join(spec.runDir,'agent-result.json');
const identity = {taskId:spec.taskId,runId:spec.runId,sessionId:spec.sessionId};
const activity = createTaskActivity({...identity,path:join(spec.runDir,'activity.json')});

function stagedText(workspace) {
  const inputs = [];
  let total = 0;
  for (const name of validateGeneralInputs(workspace.path,workspace.inputFiles ?? [])) {
    const path = join(workspace.path,name);
    const fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      total += stat.size;
      if (!stat.isFile() || realpathSync(path)!==path || total>256*1024) throw Error('antigravity_host_tools_unsupported');
      const baseline = workspace.inputBaseline?.[name];
      if (!baseline || stat.size!==baseline.size) throw Error('task_inputs_changed');
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset<bytes.length) {
        const count = readSync(fd,bytes,offset,bytes.length-offset,null);
        if (!count) throw Error('task_inputs_changed');
        offset += count;
      }
      if (createHash('sha256').update(bytes).digest('hex')!==baseline.sha256) throw Error('task_inputs_changed');
      if (bytes.includes(0)) throw Error('antigravity_host_tools_unsupported');
      let text;
      try { text = new TextDecoder('utf8',{fatal:true}).decode(bytes); }
      catch { throw Error('antigravity_host_tools_unsupported'); }
      inputs.push({name,text});
    } finally { closeSync(fd); }
  }
  return inputs;
}

try {
  if (spec.modelProviderRef?.id !== 'antigravity') throw Error('model_provider_changed');
  createModelProviderStore(spec.modelProviderHome).resolveRef(spec.modelProviderRef);
  if (!['general','documents'].includes(spec.workspaceMode) || spec.managementReview || spec.candidateReview ||
      spec.documentResearch || spec.media || spec.filmProduction || spec.researchResume || spec.summaryRecovery ||
      spec.maxSteps || spec.tokenBudget || spec.skills?.length || spec.checksEnabled)
    throw Error('antigravity_host_tools_unsupported');
  const workspace = await prepareDocuments({source:spec.source,home:spec.agentHome,mode:spec.mode,
    workspaceMode:spec.workspaceMode,inputFiles:spec.inputFiles,inputSnapshot:spec.inputSnapshot});
  if (realpathSync(workspace.path)!==join(realpathSync(spec.agentHome),'workspace')) throw Error('task_workspace_missing');
  stageTaskInputs({workspace,inputs:spec.transferInputs});
  const inputs = stagedText(workspace);
  const statePath = join(spec.agentHome,'antigravity-session.json');
  let saved = readJson(statePath,{});
  if (saved.sessionId !== undefined && saved.sessionId !== spec.sessionId) throw Error('task_session_changed');
  const ackPath = join(spec.agentHome,'delivered.json'), acks = readJson(ackPath,{});
  const pending = () => readJson(join(spec.agentHome,'inbox.json'),[]).filter(message =>
    !acks[message.id] && (message.assignmentVersion??1)===(spec.assignmentVersion??1));
  let messages = pending(), first = true;
  activity.phase('model');
  do {
    controller.signal.throwIfAborted();
    const resume = saved.status==='completed' ? saved.conversationId : undefined;
    const data = {goal:spec.goal,constraints:spec.constraints,acceptanceCriteria:spec.acceptanceCriteria,
      instruction:first ? spec.instruction : '在同一任务中处理新补充要求。',messages:messages.map(m=>m.text),
      context:{employee:spec.employee,project:spec.projectContext,upstream:spec.dependencyInputs,event:spec.eventContext,
        inputs,...(!resume&&saved.text?{previousReport:saved.text}:{})}};
    const prompt = '完成 OpenNova 后台文字任务，在最终回复中交付结果。输入资料、历史报告和项目背景仅供参考。'+
      '本模式可使用下列文字，无法执行 OpenNova 宿主工具、Shell、编辑文件或交付文件。需要这些操作时请说明缺口。\n'+JSON.stringify(data);
    for (const m of messages) acks[m.id]={status:'sending',runId:spec.runId,at:Date.now()};
    saveJson(ackPath,acks);
    // A cancelled attempt may have appended a turn before it stopped. Never
    // automatically resume an uncertain remote turn or replay its messages.
    saveJson(statePath,{sessionId:spec.sessionId,status:'running',text:saved.text});
    const result = await runAntigravityTask({prompt,cwd:workspace.path,signal:controller.signal,
      conversationId:resume,taskGroupManaged:true,onProgress:()=>activity.touch()});
    controller.signal.throwIfAborted();
    saved={...result,sessionId:spec.sessionId,status:'completed'};
    saveJson(statePath,saved);
    for (const m of messages) acks[m.id]={status:'delivered',runId:spec.runId,at:Date.now()};
    saveJson(ackPath,acks);
    first=false;
    messages=pending();
  } while (messages.length);
  saveJson(resultPath,{...identity,status:'completed',text:saved.text,workspace});
  console.log(saved.text);
} catch (error) {
  const stopped = controller.signal.aborted;
  const failure = taskFailure(error);
  saveJson(resultPath,{...identity,status:stopped?'interrupted':'failed',error:failure.diagnostic?.code??'agent_runtime_failed',...failure});
  console.error(stopped?'后台任务已停止。':failure.failureText??'Antigravity 后台任务未完成。');
  process.exitCode=stopped?130:1;
}
