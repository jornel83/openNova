/** Skills share the original dialogue channel and never create their own employee identity. */
import {createHash} from 'node:crypto';
export {SKILL_TOOLS} from '../../agent/tool-names.mjs';
export const SKILL_INSTRUCTIONS='技能：先 skill_list 查看当前技能、版本及员工绑定；明确匹配技能时先用 skill 加载完整说明。派工可用 skillNames 指定已绑定技能，空数组表示不使用；技能内容与资源按执行轮固定。技能仅提供工作方法，不扩大原任务范围、执行权限、预算或验收要求。用户要求保存做法时先查询已验收任务生成的候选，再用 skill_manage promote；尚无候选或提炼失败时，先查询任务详情取得当前 taskId/runId/reportId/reviewId，用 skill_extract 在后台只读整理，完成后再保存。提炼成功只代表草稿已准备好，不代表已启用；更新、停用、回退和员工绑定均遵从用户要求。不要把一次成功说成通用可靠能力；私有资料、凭据和具体用户事实不写入共享技能。根据用户目标自主选择适用技能。已有程序能满足需求时，派工应保留相应技能，执行方加载后在自己的工作区核对、复用和改进副本。需要视频生成模型时通过使用 video-production 的后台任务完成，优先用 video_generate 接受提示词、首尾帧或参考素材。用户指定百炼 HappyWan 时派工注明 happywan 或 happywan-prime，使用媒体生成中配置的密钥，无需在消息里传递。宿主按原任务编号跟进，收到 MP4 回执后交付。';
export function skillTools(skills,getRequest){
  const actionId=(name,args)=>{
    const request=getRequest();if(!request||request.cancelled||request.signal?.aborted)throw Error('bridge_request_required');
    return createHash('sha256').update(request.id+'\0'+name+'\0'+JSON.stringify(args)).digest('hex');
  };
  return [
    ['skill_list','查询可用技能、版本、待保存经验及员工技能绑定。',{botId:{type:'string'},includeDisabled:{type:'boolean'}},args=>skills.catalog(args)],
    ['skill_extract','从指定已验收成果后台整理技能草稿；不重新执行原任务。先查询任务详情取得当前来源标识。',{
      taskId:{type:'string',required:true},runId:{type:'string',required:true},reportId:{type:'string',required:true},reviewId:{type:'string',required:true},
    },args=>skills.candidate({...args,actionId:actionId('extract',args)})],
    ['skill_manage','按用户要求管理技能、员工绑定和沉淀设置。先查 skill_list。用户要求回归评估时，用 evaluate 对支持的改进草稿后台运行历史输入和两版程序副本，交给总管判断。skill_list 的 evaluations 返回进度、决定及实际升级情况。仅要求评估时不得自行发布或更改策略。',{
      action:{type:'string',required:true,enum:['save','promote','enable','disable','rollback','assign','policy','evaluate','repair']},
      evaluationId:{type:'string',description:'用户要求修复执行失败或优化质量退化的技能时，对 canRepair 为真的评估记录用 repair，仅填 evaluationId 和可选的 autoPromote。后台另存修改并独立复测，最多三轮。达到升级指标与实际切换默认版分开确认。'},
      autoRepair:{type:'boolean',description:'仅 policy，开启自动评估后可选择在执行失败或音画指标降幅超限时自动修复及复测。'},
      name:{type:'string'},description:{type:'string'},content:{type:'string'},revision:{type:'number',description:'evaluate 使用候选 revision 和 candidateId。更新已有技能使用正式技能 revision。保存新名称时省略或填 0。assign 使用员工 assignment.revision，policy 使用 policy.revision。'},candidateId:{type:'string'},
      version:{type:'string'},botId:{type:'string'},names:{type:'array',items:{type:'string'}},autoCandidate:{type:'boolean'},autoEnable:{type:'boolean'},
      autoEvaluate:{type:'boolean',description:'仅 policy，用于后续草稿自动评估。'},autoPromote:{type:'boolean',description:'仅在用户明确要求自动升级时开启。evaluate 仅本轮有效，policy 影响后续评估。'},
    },args=>skills.mutate({...args,actionId:actionId('manage',args)})],
  ];
}
