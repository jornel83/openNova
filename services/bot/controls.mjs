/** One command path for voice, terminal and browser clients. */
import {isFixedRecast} from './fixed-recast-policy.mjs';
import {computerRetryOffer} from './desktop/computer-retry.mjs';
import {createDeliveryInbox} from './projects/delivery-inbox.mjs';
import {ProjectTrash} from './projects/trash.mjs';
import {createTeamBoard} from './team/board.mjs';
import {listProjectDeliveries} from './projects/deliveries.mjs';
import {validDesktopDestination} from './projects/delivery-destination.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {statSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {supportsChatImages} from '../agent/chat-vision.mjs';
import {generatedImageVersion} from './images/preview.mjs';
import {readDocumentProposal} from './documents/proposals.mjs';
import {documentUndoChoices} from './documents/decision-tool.mjs';
import {readProjectEdition,readProjectEditionArtifact} from './projects/edition-export.mjs';
import {readChatImage,requestChatImages,uploadChatImage} from './projects/chat-images.mjs';
import {uploadProjectAsset,readProjectMediaPreview,requestProjectAssets} from './projects/assets.mjs';
import {experimentControl} from './experiments/service.mjs';
import {isProjectResult,publicRequest} from './operations.mjs';
import {modelSettingsRoutes} from './model-settings-controls.mjs';
import {appVersion} from './tasks/feature-release.mjs';
import {friendsBeta,betaRestricted} from './friends-beta.mjs';
import {browserAccessControl} from './browser-access.mjs';
import {mediaCredentialControl,mediaCredentialRoutes} from './images/ark-credentials.mjs';
import {sparkAccessControl} from './images/spark-api.mjs';
import {sparkQuickControl} from './spark-quick.mjs';
import {acceptFilmArtifact,filmShotFeedback,previewFilmArtifact} from './tasks/film-production-evidence.mjs';
import {deliveryControl,prepareDeliveryFeedback,resolveDeliveryMedia} from './projects/delivery-actions.mjs';
import {composeFilm} from './tasks/film-compose.mjs';
import {prepareRecastStoryboard} from './tasks/recast-preparation.mjs';
import {assertRecastChatAllowed,trackDispatch} from './tasks/recast-session.mjs';
import {controlRecastPreparation} from './tasks/recast-preparation.mjs';
import {recastStoryboard} from './tasks/recast-storyboard.mjs';
import {reviseRecastStoryboard} from './tasks/recast-revision.mjs';
import {createEdition,discardEdition,editionOptions} from './tasks/recast-edition.mjs';
import {PROJECT_CONTINUATION_TEXT} from './projects/continuation.mjs';
import {requireDeveloperMode} from './developer-mode.mjs';
import {openDevelopmentProject} from './projects/development.mjs';

function approvalPreview(record) {
  if(record.kind==='tool'||record.operation!=='file')return record;
  // Earlier proposals stored a full minus/plus diff; recover the immutable old
  // content from it, never from the possibly changed live file.
  const lines=(record.diff||'').split('\n').slice(2),before=[];
  for(const line of lines){if(!line.startsWith('-'))break;before.push(line.slice(1));}
  const text=before.join('\n');
  const valid=record.beforeHash===null||createHash('sha256').update(text).digest('hex')===record.beforeHash;
  return {...record,beforeContent:record.beforeHash===null?null:valid?text:null,previewValid:valid};
}

function operationRecords(ops,state,messages){
  const visible=r=>!(r.socialImage||r.proposal||r.operation==='document_proposal_decide'||isProjectResult(r))||(state?.focus==='work'&&r.projectId===state.projectId);
  const selected=messages&&ops.snapshotOperations?.(state,messages);
  if(selected)return selected.filter(visible);
  const records=[...ops.list('approval'),...ops.list('tool')].filter(visible).sort((a,b)=>b.createdAt-a.createdAt);
  if(!messages)return records;
  const recentDecisions=new Set(records.slice(0,30).filter(r=>r.operation==='document_proposal_decide').map(r=>r.proposalId));
  const ids=new Set(messages.map(m=>m.id));
  return records.filter((r,i)=>i<30||ids.has(r.requestId)||recentDecisions.has(r.proposal?.id)||
    ['pending','conflict'].includes(r.proposal?.status)||['pending','applying','running'].includes(r.status));
}

function requestConversation(ops,limit,{projectId,unclassified,includeProjectEntries}){
  const messages=[];
  for(const record of ops.requestHistory?.()??ops.list('request')){
    const visible=unclassified?record.projectId===undefined:projectId===undefined||record.projectId===projectId||
      (projectId!==null&&includeProjectEntries&&record.projectId==null&&record.entryProject?.focus==='work'&&record.entryProject.projectId===projectId);
    if(!visible)continue;
    if(messages.length===limit)return {messages:messages.reverse(),hasMore:true};
    messages.push(record);
  }
  return {messages:messages.reverse(),hasMore:false};
}

export function createControls({home,ops,requests,tasks,team,skills,notifications,memory,projects,health,memoryView,shutdown,desktopOpen,browserAccess,pickDirectory,context,documents,documentGenerator,imageEdit,aiEdit,music,socialImage,images,imagePipeline,shortVideo,events,voice,voiceDevices,research,replyStream,modelSettings,activeModelProvider,validateChatImage,browserState=()=>({connected:false}),voiceState=()=>({connected:false}),trash=new ProjectTrash({projects,tasks})}) {
  let deliveryInbox, teamBoard;
  return async function handle(path,body,interactiveWeb=false){
    if(friendsBeta&&betaRestricted(path,body))throw Error('unknown_route');
    if(path==='/browser-access'){
      if(interactiveWeb!==true||!browserAccess)throw Error('browser_access_forbidden');
      return browserAccessControl(body,browserAccess);
    }
    if(path==='/developer-mode')return tasks.developerMode.control(body,{interactiveWeb,requests,tasks});
    if(path==='/spark-quick'){
      if(interactiveWeb!==true)throw Error('spark_api_forbidden');
      return sparkQuickControl(body,home);
    }
    if(path==='/spark-access'){
      // The one-time guest credential must never be issued to tools or the CLI.
      if(interactiveWeb!==true)throw Error('spark_api_owner_required');
      return sparkAccessControl(body,home);
    }
    if(['/short-video-state','/short-video-action','/short-video-media'].includes(path)){
      if(interactiveWeb!==true||!shortVideo)throw Error('short_video_unavailable');
      if(path==='/short-video-state')return shortVideo.state(body);
      if(path==='/short-video-media')return shortVideo.media(body);
      return trash.writing(body,()=>shortVideo.action(body,documents));
    }
    if(path==='/media-image-model'||path==='/project-image-action'){
      if(interactiveWeb!==true)throw Error('image_model_consent');
      if(path==='/media-image-model')return imagePipeline.settings(body);
      return trash.writing(body,()=>images.action(body));
    }
    if(['/social-image-config','/social-image-state','/social-image-action','/social-image-media','/social-image-save'].includes(path)){
      if(interactiveWeb!==true||!socialImage)throw Error('social_image_unavailable');
      if(path==='/social-image-config')return socialImage.config();
      if(path==='/social-image-state')return socialImage.state(body);
      if(path==='/social-image-media')return socialImage.media(body);
      if(path==='/social-image-save')return trash.writing(body,()=>socialImage.saveCopy(body,pickDirectory));
      return trash.writing(body,()=>socialImage.action(body));
    }
    if(['/music-state','/music-action','/music-media'].includes(path)){
      if(!interactiveWeb||!music)throw Error('music_unavailable');
      if(path==='/music-state')return music.state(body);
      if(path==='/music-media')return music.media(body);
      return trash.writing(body,()=>music.action(body,pickDirectory));
    }
    if(path==='/project-delivery-inbox'||path==='/project-delivery-seen'){
      deliveryInbox??=createDeliveryInbox({ops,tasks,projects},listProjectDeliveries);
      return path==='/project-delivery-inbox'?deliveryInbox.read():deliveryInbox.seen(body);
    }
    if(modelSettingsRoutes.includes(path.slice(1)))return modelSettings(path,body);
    if(mediaCredentialRoutes.includes(path.slice(1))){
      if(body?.provider==='spark'&&Object.hasOwn(body,'inviteCode')&&interactiveWeb!==true)throw Error('spark_api_forbidden');
      return mediaCredentialControl(path,body,process.env,home);
    }
    if(path==='/projects')return projects.view();
    if(path==='/project-deliveries'){
      projects.store.get(body.projectId);
      return listProjectDeliveries({ops,tasks,projects},body);
    }
    if(path==='/project-detail'&&interactiveWeb===true&&body.uploadDraft===true){
      // Opt in only for a pending photo upload. Scope a local retry to the
      // workspace, chat session and active account. Never export credentials,
      // profile labels or session IDs. Unknown identities stay in memory.
      const id=body.projectId,project=projects.store.get(id);
      const session=projects.sessions?.scopeOf(id)?.sessionId;
      if(!session||project.status!=='active'||!modelSettings)return {};
      const {activeProvider,providers}=await modelSettings('/model-settings',{});
      const provider=providers.find(p=>p.id===activeProvider);
      let account;
      if(activeProvider==='chatgpt'&&provider?.connected)account=provider.accountLabel;
      else if(provider?.hasApiKey&&home){
        // Provider settings are atomically replaced on an API account change.
        const file=statSync(join(home,'model-providers.json'),{throwIfNoEntry:false});
        if(file)account=[file.ino,file.mtimeMs];
      }
      if(!account||session!==projects.sessions.scopeOf(id)?.sessionId)return {};
      return {uploadScope:createHash('sha256').update(JSON.stringify([
        'project-upload-v1',id,project.workspace,session,activeProvider,account,
      ])).digest('hex')};
    }
    if(path==='/project-detail')return projects.detail(body.projectId??body.id);
    if(path==='/project-action'){
      if(['prepare-delete','delete'].includes(body?.action)){
        if(interactiveWeb!==true)throw Error('project_delete_unavailable');
        return requests.exclusive(()=>trash.action(body));
      }
      return requests.exclusive(()=>projects.action(body));
    }
    if(path==='/project-development-open')return requests.exclusive(()=>openDevelopmentProject(projects,body));
    if(path==='/project-reference'){
      if(['image_edit_upload','chat_upload','short_video_upload','social_image_upload'].includes(body.source?.kind))throw Error('invalid_project_reference_source');
      return requests.exclusive(()=>projects.reference(body));
    }
    if(['/ai-edit-state','/ai-edit-action','/ai-edit-config','/beauty-state','/beauty-action'].includes(path)){
      if(!aiEdit)throw Error('ai_edit_unavailable');
      if(path==='/beauty-state')return aiEdit.beautyState(body);
      if(path==='/beauty-action')return trash.writing(body,()=>aiEdit.beautyAction(body,documents));
      if(path==='/ai-edit-config')return aiEdit.config(body);
      return path==='/ai-edit-state'?aiEdit.state(body):trash.writing(body,()=>aiEdit.action(body,documents));
    }
    if(path==='/image-edit-state'||path==='/image-edit-action'){
      if(!imageEdit)throw Error('image_edit_unavailable');
      if(path==='/image-edit-action'&&body.action==='start'&&body.expectedProject?.projectId&&
         aiEdit?.beautyState?.({projectId:body.expectedProject.projectId}).workflow)throw Error('image_edit_changed');
      return path==='/image-edit-state'?imageEdit.state(body):trash.writing(body,()=>imageEdit.action(body,documents));
    }
    if(path==='/project-record')return requests.exclusive(()=>projects.record(body));
    if(path==='/project-chat-image-upload')return trash.writing(body,()=>uploadChatImage(ops,projects,body,validateChatImage));
    if(path==='/project-chat-image-preview'){
      projects.store.get(body.projectId);
      return readChatImage(ops,body.projectId,body.id);
    }
    if(path==='/project-asset-upload'&&body.slot==='social-image'&&interactiveWeb!==true)throw Error('social_image_unavailable');
    if(path==='/project-asset-upload'&&body.slot==='short-video'&&interactiveWeb!==true)throw Error('short_video_unavailable');
    if(path==='/project-asset-upload')return trash.writing(body,()=>uploadProjectAsset({projects,requests},body));
    if(path==='/project-media-preview')return readProjectMediaPreview({projects},body);
    if(path==='/project-directory-pick'){
      if(Object.keys(body||{}).length>0)throw Error('invalid_project_action');
      if(!pickDirectory)throw Error('directory_picker_unavailable');
      return pickDirectory();
    }
    if(path==='/project-edition'||path==='/project-edition-file'){
      if(!body.expectedProject||typeof body.sourceId!=='string'||body.sourceId.length>200)throw Error('invalid_project_edition');
      const state=projects.validateExpected(body.expectedProject);
      if(state.focus!=='work')throw Error('project_state_changed');
      if(path==='/project-edition')return readProjectEdition(ops,state.projectId,body.sourceId);
      if(typeof body.artifactId!=='string'||body.artifactId.length>200)throw Error('invalid_project_edition');
      const file=await readProjectEditionArtifact(ops,state.projectId,body.sourceId,body.artifactId);
      projects.validateExpected(body.expectedProject);
      return {bytes:file.bytes,contentType:file.format==='pdf'?'application/pdf':'application/vnd.openxmlformats-officedocument.wordprocessingml.document'};
    }
    if(path==='/project-experiments'||path==='/experiment-evidence')return experimentControl(path,{ops,projects},body);
    if(path==='/skills')return skills.catalog(body);
    if(path==='/skill-action')return requests.exclusive(()=>skills.mutate(body));
    if(path==='/skill-history')return skills.store.history(body.name);
    if(path==='/skill-candidate')return requests.exclusive(()=>skills.candidate(body));
    if(path==='/team')return team?.view()??null;
    if(path==='/team-board'||path==='/team-board-item'){
      teamBoard??=createTeamBoard({db:ops.db,team,projects,events});
      return path==='/team-board'?teamBoard.read(body):teamBoard.mutate(body);
    }
    if(path==='/team-member')return requests.exclusive(()=>team.mutate(body));
    if(path==='/team-overview')return team.overview.view(body);
    if(path==='/team-watch')return tasks.watch.view(body);
    if(path==='/team-watch-policy')return requests.exclusive(()=>tasks.watch.configure(body));
    if(path==='/team-watch-ack')return requests.exclusive(()=>tasks.watch.acknowledge(body));
    if(path==='/background-tasks')return tasks.list({...body,...(projects&&!body.allProjects&&body.projectId===undefined?{projectId:projects.state().projectId}:{})});
    if(path==='/background-video-preview')return tasks.video.preview(body.id,body.recordId);
    if(path==='/background-film-production-compose')return trackDispatch(tasks,body?.expectedProject?.projectId,'compose',
      ()=>composeFilm(tasks,projects,body));
    if(path==='/recast-storyboard')return recastStoryboard(tasks,projects,body);
    if(path==='/recast-edition-options')return editionOptions(tasks,projects,body);
    if(path==='/recast-edition-create')return createEdition(tasks,projects,body);
    if(path==='/recast-edition-discard')return discardEdition(tasks,projects,body);
    if(path==='/recast-preparation-control')return controlRecastPreparation(tasks,projects,body,recastStoryboard);
    if(path==='/recast-production-control'){
      if(!body?.expectedProject)throw Error('project_state_changed');
      const state=projects.validateExpected(body.expectedProject);
      if(state.focus!=='work'||tasks.row('task',body.taskId).projectId!==state.projectId)throw Error('project_task_mismatch');
      await tasks.controlRecastProduction(body);
      return recastStoryboard(tasks,projects,{expectedProject:body.expectedProject});
    }
    if(path==='/recast-storyboard-prepare')return prepareRecastStoryboard(tasks,projects,body,recastStoryboard);
    if(path==='/recast-storyboard-revise')return trackDispatch(tasks,body?.expectedProject?.projectId,'revise',
      ()=>reviseRecastStoryboard(tasks,projects,body));
    if(path==='/recast-storyboard-confirm')return trackDispatch(tasks,body?.expectedProject?.projectId,'confirm',
      ()=>recastStoryboard(tasks,projects,body,{confirm:true}),body?.videoModel);
    if(path==='/recast-storyboard-retry')return trackDispatch(tasks,body?.expectedProject?.projectId,'retry',
      ()=>recastStoryboard(tasks,projects,body,{retry:true}));
    if(path==='/recast-storyboard-restore')return recastStoryboard(tasks,projects,body,{restore:true});
    if(path==='/recast-storyboard-regenerate')return trackDispatch(tasks,body?.expectedProject?.projectId,'retake',
      ()=>recastStoryboard(tasks,projects,body,{regenerate:true}));
    if(path==='/background-film-planned-model'){
      if(!body?.expectedProject)throw Error('project_state_changed');
      const state=projects.validateExpected(body.expectedProject);
      if(state.focus!=='work'||tasks.row('task',body.id).projectId!==state.projectId)throw Error('project_task_mismatch');
      const {id,version,runId,filmRevision,shotIds,model}=body;
      return tasks.setPlannedFilmModel({id,version,runId,filmRevision,shotIds,model,projectId:state.projectId});
    }
    if(path==='/background-film-model-switch'){
      // This dedicated workbench click has no model-facing tool. Build the only
      // permissible scope here; generic continuation payloads cannot supply authority.
      const fields=['expectedProject','id','version','runId','filmRevision','shotId','model','outputDir','confirmation'];
      if(!body?.expectedProject||Object.keys(body).some(k=>!fields.includes(k))||
          fields.filter(k=>!['expectedProject','filmRevision'].includes(k)).some(k=>typeof body[k]!=='string'||!body[k]||body[k].length>600)||
          !Number.isSafeInteger(body.filmRevision))throw Error('invalid_film_retry');
      const {id,version,runId,filmRevision,shotId,model,outputDir,confirmation}=body;
      const state=projects.validateExpected(body.expectedProject),task=tasks.row('task',id);
      if(state.focus!=='work'||task.projectId!==state.projectId)throw Error('project_task_mismatch');
      if(task.filmProduction?.version!==version)throw Error('film_revision_changed');
      const actionId='switch-'+createHash('sha256').update(confirmation).digest('hex');
      if(!task.filmActions?.some(a=>a.id===actionId)&&task.filmProduction.shots.find(s=>s.id===shotId)?.model===model)
        throw Error('invalid_film_retry');
      return tasks.continue({id,runId,filmRevision,actionId,expectedProjectId:state.projectId,text:confirmation,
        filmScope:{generateShots:[shotId],allowEdit:false,retries:[{shotId,model,outputDir}]}},
        {workbenchConfirmation:confirmation}).filmProduction;
    }
    if(['/background-film-production-status','/background-film-production-review','/background-film-production-preview'].includes(path)){
      if(!body.expectedProject)throw Error('project_state_changed');
      const state=projects.validateExpected(body.expectedProject);
      if(state.focus!=='work'||tasks.row('task',body.id).projectId!==state.projectId)throw Error('project_task_mismatch');
      if(path==='/background-film-production-status')return tasks.filmStatus(body.id,{shotId:body.shotId,forReview:true});
      if(path==='/background-film-production-review'){
        return acceptFilmArtifact(tasks,state.projectId,{id:body.id,sha256:body.sha256,shotId:body.shotId,
          sourceId:'workbench-'+randomUUID(),quote:body.shotId?'用户在工作台认可此版本镜头。':'用户在工作台认可此版本完整小样。'});
      }
      const result=await previewFilmArtifact(tasks,body);
      projects.validateExpected(body.expectedProject);
      return result;
    }
    if(path==='/background-task')return tasks.detail(body.id);
    if(path==='/background-task-start')return requests.exclusive(()=>{
      let prior;try{prior=tasks.row('task',body.id);}catch{}
      if(!prior&&projects){if(body.webClient&&!body.expectedProject)throw Error('project_state_changed');projects.validateExpected(body.expectedProject);}
      const {webClient,...input}=body;return tasks.create(input,{source:'web'});
    });
    if(path==='/background-task-cancel')return tasks.cancel(body.id,body.runId);
    if(path==='/background-task-close')return tasks.closeTask(body);
    if(path==='/background-task-reopen')return tasks.reopenTask(body);
    if(path==='/background-task-retry')return tasks.retry(body);
    if(path==='/background-task-read')return tasks.read(body);
    if(path==='/background-task-log')return tasks.log(body);
    if(path==='/background-task-admission')return {foregroundBusy:!!(requests.active||requests.mutation)};
    if(path==='/background-task-rule')return tasks.ruleCreate(body);
    if(path==='/background-task-rule-toggle')return tasks.ruleToggle(body);
    if(path==='/background-task-automation')return tasks.automationPause(body);
    if(path==='/background-task-check')return tasks.createCheck(body);
    if(path==='/background-task-message')return tasks.message(body);
    if(path==='/background-task-pause')return tasks.pause(body);
    if(path==='/background-task-continue'){
      if(body.filmScope===undefined)return tasks.continue(body);
      if(!body.expectedProject)throw Error('project_state_changed');
      const state=projects.validateExpected(body.expectedProject);
      if(state.focus!=='work'||tasks.row('task',body.id).projectId!==state.projectId)throw Error('project_task_mismatch');
      return tasks.continue({...body,expectedProjectId:state.projectId});
    }
    if(path==='/background-task-diff')return tasks.diff(body);
    if(path==='/background-task-apply')return requests.exclusive(()=>tasks.applyChanges(body));
    if(path==='/background-task-feature-upgrade'){
      if(!interactiveWeb||!tasks.featureUpgrade)throw Error('feature_upgrade_unavailable');
      requireDeveloperMode(tasks.developerMode);
      return requests.exclusive(()=>tasks.featureUpgrade.request(body));
    }
    if(path==='/tasks/review')return tasks.review(body,{trustedNativeSpecAnswer:true});
    if(path==='/tasks/management')return tasks.configureManagement(body);
    if(path==='/tasks/reassign')return tasks.reassign(body);
    if(path==='/tasks/dependencies')return tasks.setDependencies(body);
    if(path==='/tasks/report-artifact'){
      const file=await tasks.reportArtifact(body);
      return requests.exclusive(()=>documents.open({id:body.actionId||randomUUID(),path:file.path},file.mediaRole?{selectContext:false,allowVideo:file.mediaRole==='video'}:undefined));
    }
    if(path==='/background-task-open'){
      const file=tasks.artifact(body);
      return requests.exclusive(()=>documents.open({id:body.actionId,path:file.path}));
    }
    if(path==='/research/http'){if(!research?.httpFromScript)throw Error('research_helper_disabled');return research.httpFromScript(body);}
    if(path==='/voice/publish')return voice.publish(body);
    if(path==='/voice/poll')return voice.poll(body.voiceInstanceId);
    if(path==='/voice/ack')return voice.ack(body);
    if(['/voice-devices','/voice-device-settings','/voice-devices-select'].includes(path)){
      if(!voiceDevices)throw Error('voice_devices_unavailable');
      return path==='/voice-devices'?voiceDevices.list():path==='/voice-device-settings'?voiceDevices.settings():voiceDevices.select(body);
    }
    if(path==='/task-notification-next')return notifications?.next(body)??{notification:null};
    if(path==='/task-notification-claim')return notifications?.claim(body)??{notification:null};
    if(path==='/task-notification-active')return notifications?.active(body)??{valid:false};
    if(path==='/task-notification-ack')return notifications?.ack(body)??{acknowledged:false};
    if(path==='/voice/cancel-request')return publicRequest(await requests.cancel(body.id));
    if(path==='/voice-control'){
      if(!voice)throw Error('voice_unavailable');
      // Device changes go through inventory validation and durable settings first.
      if(body.action==='devices')throw Error('invalid_voice_control');
      const receipt=voice.enqueue(body);
      if(['stop','end'].includes(body.action)&&receipt.requestId)await requests.cancel(receipt.requestId);
      return receipt;
    }
    if(path==='/desktop-open'){
      if(!validDesktopDestination(body))throw Error('invalid_desktop_request');
      if(!desktopOpen)throw Error('browser_not_enabled');
      return desktopOpen(body);
    }
    if(path==='/health')return health();
    if(path==='/app-version')return appVersion??{};
    if(path==='/stream-snapshot'){
      if(!events)throw Error('events_not_enabled');
      const {state,cursor}=events.snapshot(()=>({result:publicRequest(research?.refresh(ops.request(body.id))??ops.request(body.id)),stream:replyStream?.snapshot(body.id)??null}));
      return {...state,cursor};
    }
    if(path==='/snapshot'){
      const limit=Number.isInteger(body.limit)?Math.max(20,Math.min(500,body.limit)):50;
      const readState=()=>{
      const scope={projectId:body.projectId,unclassified:body.unclassified===true,includeProjectEntries:body.includeProjectEntries===true};
      const conversation=notifications?.conversation(limit,scope)??requestConversation(ops,limit,scope);
      const state=projects?.state(),approvals=operationRecords(ops,state,conversation.messages);
      const undoable=new Set(approvals.some(r=>r.operation==='document_generate'&&r.proposal?.status==='applied')?
        documentUndoChoices(ops,state).map(row=>row.id):[]);
      const workContext=context?.capture()??{kind:'none'};
      const retryId=computerRetryOffer(conversation.messages,projects);
      const binding=requests.active?.networkResume&&(requests.active.binding??requests.active.savedBinding);
      const activeRecoveryProject=binding?.projectId?{id:binding.projectId,name:binding.projectContext?.project?.name??null}:null;
      const stream=replyStream?.snapshot();
      const scoped=body.projectId!==undefined||body.unclassified===true;
      return {activeRecoveryProject,projects:projects?.view()??null,team:team?.view()??null,tasks:tasks?.list({limit:50,...(projects?{projectId:projects.state().projectId}:{})})??null,replyStream:stream&&(!scoped||conversation.messages.some(m=>m.id===stream.requestId))?stream:null,workContext,desktop:{context:workContext,browser:browserState(),voice:voice?.snapshot()??voiceState()},health:health(),busy:!!(requests.active||requests.mutation),activeId:requests.active?.id??null,
        ...(body.includeDeliveries===true&&typeof body.projectId==='string'?{deliveries:listProjectDeliveries({ops,tasks,projects},{projectId:body.projectId})}:{}),
        messages:conversation.messages.map(r=>{
          if(r.kind!=='request')return r;
          const row=publicRequest(research?.refresh(r)??r);
          return retryId&&row.id===retryId?{...row,computerRetryAvailable:true}:row;
        }),hasMore:conversation.hasMore,
        approvals:approvals.map(r=>
          r.operation==='document_generate'&&r.proposal?.status==='applied'?{...r,proposal:{...r.proposal,undoAvailable:undoable.has(r.proposal.id)}}:approvalPreview(r))};};
      if(!events)return readState();
      const {state,cursor}=events.snapshot(readState);return {...state,cursor};
    }
    if(path==='/context-clear'){context?.clearSelection();return {context:context?.capture()??{kind:'none'}};}
    if(path==='/document-proposal'){
      if(typeof body.id!=='string'||!body.id||body.id.length>200||!body.expectedProject||Object.keys(body).some(k=>!['id','expectedProject'].includes(k)))throw Error('invalid_document_proposal');
      const state=projects?.validateExpected(body.expectedProject);
      if(state?.focus!=='work')throw Error('project_state_changed');
      return readDocumentProposal({ops,projectId:state.projectId,id:body.id});
    }
    if(path==='/document-proposal-action')return requests.exclusive(async()=>{
      if(typeof body.id!=='string'||!body.id||body.id.length>200||typeof body.actionId!=='string'||!body.actionId||body.actionId.length>180||
        !['confirm','discard','undo'].includes(body.action)||!body.expectedProject||Object.keys(body).some(k=>!['id','action','actionId','expectedProject'].includes(k)))throw Error('invalid_document_proposal');
      const state=projects.validateExpected(body.expectedProject);
      if(state.focus!=='work')throw Error('project_state_changed');
      const binding={...state,cwd:projects.project().workspace,context:context.capture()};
      const id='document-panel-decision-'+createHash('sha256').update(body.actionId).digest('hex');
      const request={id,projectId:state.projectId,binding};
      const isCurrent=()=>{const now=projects.state();return now.projectId===state.projectId&&now.focus==='work'&&now.revision===state.revision;};
      const result=await documentGenerator.decide({id:body.id,action:body.action},{id,request,isCurrent});
      if(result.contextSelected&&isCurrent())projects.saveContext();
      return result;
    });
    if(path==='/image-preview')return generatedImageVersion({ops,projects},body,{allowGif:true,allowProjectId:true});
    if(path==='/gif-open')return requests.exclusive(async()=>{
      if(Object.keys(body).some(key=>!['operationId','expectedProject'].includes(key)))throw Error('invalid_image_preview');
      const {artifact}=await generatedImageVersion({ops,projects},{...body,artifact:'gif'},{allowGif:true});
      const opened=await documents.open({id:randomUUID(),path:artifact.path},{selectContext:false});
      if(opened.status!=='dispatched')throw Error(opened.error||'open_failed');
      return {status:opened.status,path:artifact.path};
    });
    if(path==='/image-select'||path==='/image-open')return requests.exclusive(async()=>{
      const {file}=await generatedImageVersion({ops,projects},body);
      const fixed=isFixedRecast(projects,body.expectedProject);
      if(fixed&&path==='/image-select')throw Error('recast_local_first_frames_required');
      if(path==='/image-open'){
        const opened=await documents.open({id:randomUUID(),path:file.path},fixed?{selectContext:false}:undefined);
        if(opened.status!=='dispatched')throw Error(opened.error||'open_failed');
      }
      if(!fixed){context.selectFile(file);projects.saveContext();}
      return {file};
    });
    if(path==='/delivery-media'&&interactiveWeb===true)return resolveDeliveryMedia({ops,tasks,projects},body);
    if(path==='/delivery-apply')return requests.exclusive(()=>deliveryControl(path,{ops,tasks,projects,events},body));
    if(['/delivery-preview','/delivery-open','/delivery-accept','/delivery-answer','/delivery-cancel','/delivery-review-run'].includes(path))
      return deliveryControl(path,{ops,tasks,projects,documents,events},body);
    if(path==='/document-open'){
      if(!documents)throw Error('documents_not_enabled');
      if(typeof body.id!=='string'||typeof body.fileId!=='string'||Object.keys(body).some(k=>!['id','fileId'].includes(k)))throw Error('invalid_document_request');
      return requests.exclusive(()=>{const file=documents.file(body.fileId);return documents.open({id:body.id,path:file.path,applicationId:file.applicationId});});
    }
    if(path==='/ask'){
      if(typeof body.id!=='string'||!body.id)throw Error('invalid_request');
      let prior;try{prior=ops.request(body.id);}catch(error){if(error.message!=='unknown_id')throw error;}
      const {expectedProject,filmShot,projectScoped,continuationOf,deliveryRef,shortVideoRef}=body;
      if(body.shortVideoContext!==undefined)throw Error('invalid_request');
      if(shortVideoRef!==undefined){
        if(interactiveWeb!==true||body.source!=='web'||projectScoped!==true||!shortVideo?.feedback||
          continuationOf!==undefined||filmShot!==undefined||deliveryRef!==undefined||body.assetIds!==undefined)
          throw Error('short_video_feedback_invalid');
        if(prior&&!isDeepStrictEqual(prior.shortVideoRef,shortVideoRef))throw Error('request_conflict');
      }else if(prior?.shortVideoRef&&!prior.continuationOf)throw Error('request_conflict');
      if(projectScoped!==undefined&&projectScoped!==true)throw Error('invalid_request');
      if(projectScoped&&(!projects||!expectedProject))throw Error('project_state_changed');
      if(prior&&prior.continuationOf!==continuationOf)throw Error('request_conflict');
      if(continuationOf!==undefined&&(!projectScoped||typeof continuationOf!=='string'||!continuationOf||
        body.text!==PROJECT_CONTINUATION_TEXT||filmShot!==undefined||deliveryRef!==undefined||body.imageIds!==undefined))throw Error('invalid_request');
      if(prior&&(!!prior.projectScoped!==!!projectScoped||(projectScoped&&(
        expectedProject.projectId!==prior.entryProject?.projectId||expectedProject.revision!==prior.entryProject?.revision))))throw Error('request_conflict');
      if(projects&&body.webClient&&!expectedProject&&!prior)throw Error('project_state_changed');
      if(deliveryRef!==undefined&&(!projectScoped||filmShot!==undefined))throw Error('invalid_delivery_action');
      if(prior?.deliveryRef&&deliveryRef===undefined)throw Error('request_conflict');
      if(prior?.filmShot&&filmShot===undefined)throw Error('request_conflict');
      if(body.assetIds!==undefined&&(!projectScoped||continuationOf!==undefined||filmShot!==undefined))throw Error('invalid_project_attachments');
      if(prior?.assets&&body.assetIds===undefined)throw Error('request_conflict');
      if(prior?.images&&body.imageIds===undefined)throw Error('request_conflict');
      if(!prior&&projects?.validateExpected&&expectedProject)
        assertRecastChatAllowed(tasks,projects,projects.validateExpected(expectedProject));
      const images=body.imageIds===undefined?undefined:requestChatImages(ops,projects,expectedProject,body.imageIds,prior);
      if(images&&!prior&&activeModelProvider&&!supportsChatImages(activeModelProvider()))throw Error('chat_image_model_unsupported');
      const assets=body.assetIds===undefined?undefined:requestProjectAssets(projects,expectedProject,body.assetIds,prior);
      const input=(images||assets)&&typeof body.text==='string'&&!body.text.trim()
        ?(assets?'请查看这些附件。':'请分析这些参考图片。'):body.text;
      // Preserve the original review snapshot on an identical retry, even if a
      // newer cut exists. New feedback always binds to the host's verified state.
      const video=shortVideoRef===undefined?null:prior?
        {ref:prior.shortVideoRef,context:prior.shortVideoContext}:
        shortVideo.feedback({projectId:expectedProject.projectId,ref:shortVideoRef,images:images??[]});
      // A request with the same id may have arrived during a remount scan.
      // Repeat admission from scratch, including project, images and prior.
      if(video?.pendingVerification){
        await video.pendingVerification;
        return handle(path,body,interactiveWeb);
      }
      const feedback=deliveryRef===undefined?null:prepareDeliveryFeedback({ops,tasks,projects},{expectedProject,deliveryRef,prior,input});
      const text=filmShot===undefined?(feedback?.text??input):filmShotFeedback({tasks,projects,prior,expectedProject,filmShot,text:input});
      const record=requests.submit(body.id,text,body.source||'text',{expectedProject,...projectScoped?{projectScoped}:{},...continuationOf?{continuationOf}:{},...filmShot?{filmShot}:{},...feedback?{deliveryRef:feedback.ref,deliveryTitle:feedback.title,deliveryContext:feedback.context}:{},
        ...video?{shortVideoRef:video.ref,shortVideoContext:video.context}:{},...images?{images}:{},...assets?{assets}:{}},interactiveWeb===true);
      if(images){
        const retain=ops.db.prepare('UPDATE project_chat_image SET staged_at=NULL WHERE id=? AND project_id=?');
        for(const image of images)retain.run(image.id,image.projectId);
      }
      return publicRequest(record);
    }
    if(path==='/result'){const record=ops.request(body.id);return publicRequest(research?.refresh(record)??record);}
    if(path==='/cancel'){
      const state=voice?.snapshot();
      let deliveryError;
      try{if(state?.connected&&state.requestId===body.id)voice.enqueue({id:body.controlId||randomUUID(),action:'stop',voiceInstanceId:state.voiceInstanceId,generation:state.generation,requestId:body.id});}
      catch(error){deliveryError=error;}
      const result=await requests.cancel(body.id);
      if(deliveryError)throw deliveryError;
      return publicRequest(result);
    }
    if(path==='/approvals')return ops.list('approval');
    if(path==='/operations')return operationRecords(ops,projects?.state());
    if(path==='/approve')return requests.exclusive(()=>ops.get(body.id).operation==='file'?ops.approveFile(body.id):memory.approve(body.id));
    if(path==='/reject')return requests.exclusive(()=>ops.reject(body.id));
    if(path==='/tasks')return ops.list('task').map(r=>ops.task(r.id));
    if(path==='/task')return ops.task(body.id);
    if(path==='/cancel-task')return ops.cancelTask(body.id);
    if(path==='/memory')return memoryView();
    if(path==='/shutdown')return shutdown();
    throw Error('unknown_route');
  };
}
