export {computerReasonText} from '../../agent/computer-errors.mjs';

const unavailable=code=>code==='app_unavailable'||code==='app_not_running';
export const canOpenPractice=outcome=>outcome?.status==='not_executed'&&outcome.practice===true&&unavailable(outcome.reason);

// These labels describe tool execution, not whether the model replied or the
// user's entire objective was met. A dispatched click alone proves no effect.
export function computerOutcome(steps,count){
  if(!count)return {status:'not_executed',reason:'no_action'};
  if(steps.some(step=>step?.reason==='input_uncertain'))return {status:'uncertain',reason:'input_uncertain'};
  if(count!==steps.length||steps.some(step=>!step?.code&&!step?.reason))return {status:'uncertain',reason:'incomplete'};
  const failure=steps.find(step=>step.reason);
  // A later timeout or error cannot prove that an earlier click had no effect.
  if(steps.some(step=>['click_dispatched','preview_dispatched'].includes(step.code)))
    return {status:'uncertain',...(failure?{reason:failure.reason}:{})};
  if(failure){
    const {reason,practice,action}=failure;
    const noRead=steps.length===1&&['read','windows'].includes(action)&&[
      'app_unavailable','app_not_running','app_ambiguous','app_identity','window_unavailable',
      'permission_denied','system_permission','denied','timeout','locked','session_unavailable','stopped',
    ].includes(reason);
    return {status:noRead?'not_executed':'failed',reason,...(noRead&&practice&&unavailable(reason)?{practice:true}:{})};
  }
  const read=steps.findLast(step=>step.action==='read');
  if(read?.code==='read_timeout')return {status:'failed'};
  return {status:'completed'};
}
