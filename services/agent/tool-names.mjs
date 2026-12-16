// Pure, build-time vocabulary shared by both adapters, the desktop host and
// UI diagnostics. Recognizing a name is never permission to execute it.
export const RECAST_TOOLS=Object.freeze(['recast_first_frame','recast_plan']);
export const PROJECT_CONTEXT_TOOLS=Object.freeze(['project_context','project_list','project_manage','project_reference','project_record']);
export const SKILL_TOOLS=Object.freeze(['skill','skill_list','skill_extract','skill_manage']);
export const PROJECT_TOOLS=Object.freeze(['glob','grep','read','write','edit','bash']);
export const TEAM_TOOLS=Object.freeze(['team_list','team_member','team_overview','team_watch_policy','team_watch_ack']);
export const TASK_CLOSURE_TOOLS=Object.freeze(['background_task_close','background_task_reopen']);
export const RESEARCH_TOOLS=Object.freeze(['web_search','web_fetch','web_request','research_exec','research_derive']);

export const ALLOWED_TOOLS=Object.freeze([
  ...PROJECT_CONTEXT_TOOLS,'project_handoff','project_edition','project_experiment',
  ...SKILL_TOOLS,...PROJECT_TOOLS,...TEAM_TOOLS,...TASK_CLOSURE_TOOLS,...RECAST_TOOLS,
  'background_task_review','background_task_management','background_task_reassign','background_task_dependencies',
  'background_agent_rule','background_agent_automation','background_agent_start','background_agent_message',
  'background_agent_pause','background_agent_continue','background_agent_diff','background_agent_apply',
  'background_task_start','background_task_list','background_task_status',
  'film_production_status','film_production_set_planned_model','film_production_review',
  'background_task_log','background_task_cancel','background_task_retry',
  'browser_open','browser_read','browser_click','browser_fill','browser_scroll','browser_close','nova_show',
  'document_open','document_read','document_generate','document_proposal_decide','research_note',
  'image_generate','gif_generate','gif_review','media_export','project_media_characters',
  'remember','forget','recall','read_own_chat','start_test_task','task_status','cancel_test_task',
]);

const names=new Set([...ALLOWED_TOOLS,...RESEARCH_TOOLS,'research_sources','computer_use']);
export const isKnownTool=name=>names.has(name);
