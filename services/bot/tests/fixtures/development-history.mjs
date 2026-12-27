import {join} from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {developmentProfile} from '../../tasks/self-development.mjs';
import {SkillStore} from '../../skills/store.mjs';
import {TeamSupervisor} from '../../team/supervisor.mjs';

export function developmentHistory(tasks,home,cwd){
  const projectId='fixture-development',bot={capabilities:[]};
  tasks.projects={taskBinding:()=>({projectId,cwd,projectContext:{project:{sceneId:'development'}}})};
  const skills=tasks.skills=new SkillStore({db:tasks.db,home,root:home,tasks,team:{chiefId:'chief',bot:()=>bot}});
  const supervisor=tasks.supervisor=new TeamSupervisor({tasks,reports:tasks.reports});
  supervisor.tick=()=>{};
  const source={taskId:'earlier',runId:'previous',assignmentVersion:1,projectId,reportId:'report-earlier',reviewId:'review-earlier'};
  const original={id:source.taskId,runId:source.runId,kind:'agent',title:'把导航栏样式迁出共享文件',projectId,
    assignmentVersion:1,selfDevelopment:true,candidateReview:developmentProfile(cwd),status:'completed',sourceWorkspace:cwd};
  tasks.put('task',original);
  const patchSha256='a'.repeat(64),dir=tasks.agentHome(original);
  mkdirSync(dir,{recursive:true});
  const receipt=(status='applied',digest=patchSha256)=>writeFileSync(join(dir,'applications.json'),JSON.stringify({
    applied:{status,patchSha256:digest,files:[{path:'services/bot/web/nav-bar.jsx',sha256:'b'.repeat(64)}]}}));
  receipt();
  const report={...source,id:source.reportId,status:'completed',version:1,eventId:'earlier-event',artifacts:[],
    evidence:{candidateReview:{kind:original.candidateReview.kind,status:'passed',patchSha256}}};
  const saveReport=()=>tasks.db.prepare('INSERT OR REPLACE INTO team_report VALUES (?,?)').run(report.id,JSON.stringify(report));
  saveReport();
  const review={...source,id:source.reviewId,status:'accepted'};
  supervisor.put(review);
  const candidate={id:'candidate-earlier',kind:'candidate',source,revision:2,status:'ready',ready:true,programFiles:[],
    name:'style-separation',description:'仅将新增组件样式抽离到独立 CSS，检查主题切换。',content:'PRIVATE_DRAFT_BODY'};
  const save=patch=>skills.put(candidate.id,{...candidate,...patch});
  save();
  return {original,candidate,source,bot,report,saveReport,review,receipt,save};
}
