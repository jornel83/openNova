/** Removal changes the live catalog only. Run snapshots and their archives
 * never depend on the current head, including after a restart or a new save. */
import {verifySkillSnapshot} from './bundle.mjs';

const live=c=>!['promoted','removed','ignored'].includes(c.status);
const linked=(c,name)=>live(c)&&(c.baseSkill?.name??c.name)===name;
const busy=(store,name)=>store.rows('evaluation').some(e=>e.name===name&&['running','queued','repairing'].includes(e.status));

export function managementCatalog(store,value){
  const candidates=store.rows('candidate').filter(live).reverse().map(c=>{
    if(c.ownerId)return c;
    // Legacy candidates can outlive their source. Avoid rechecking artifacts on every poll.
    let report;
    try{report=store.tasks?.reports?.raw?.(c.source?.reportId);}
    catch(error){if(error.message!=='unknown_team_report')throw error;}
    return {...c,ownerId:report?.assignedBotId??store.team?.chiefId};
  });
  const skills=value.skills.map(s=>({...s,relatedIds:candidates.filter(c=>linked(c,s.name)).map(c=>c.id).sort()}));
  return {...value,skills,candidates};
}

function matches(actual,expected){
  return Array.isArray(expected)&&expected.length===actual.length&&[...expected].sort().every((id,i)=>id===actual[i]);
}

export function manageSkill(store,body){
  const {name,action,actionId}=body;
  if(action==='ignore'){
    const c=store.row(body.candidateId);
    if(c?.kind!=='candidate'||!['ready','failed'].includes(c.status)||body.revision!==c.revision)throw Error('skill_candidate_changed');
    if(busy(store,c.name))throw Error('skill_management_busy');
    store.put(c.id,{...c,status:'ignored',ready:false,revision:c.revision+1});
    return {candidateId:c.id};
  }
  if(action==='restore'){
    const removed=store.row('head:'+name);
    if(removed?.kind!=='deleted'||removed.deletionId!==body.deletionId||body.revision!==removed.revision)throw Error('skill_changed');
    const {original,owners,versions,related}=removed;
    verifySkillSnapshot(store.row('version:'+name+':'+original.version));
    for(const id of owners){
      const current=store.assignment(id);
      if(!current.names.includes(name)&&current.names.length>=20)throw Error('invalid_skill_assignment');
    }
    for(const version of versions){
      const key='version:'+name+':'+version;
      store.put(key,{...store.row(key),kind:'version'});
    }
    for(const {id,status,ready} of related){
      const c=store.row(id);
      if(c?.removedBy!==removed.deletionId)throw Error('skill_candidate_changed');
      store.put(id,{...c,status,ready,removedBy:undefined,revision:c.revision+1});
    }
    const head={...original,revision:removed.revision+1,updatedAt:store.now()};
    store.put('head:'+name,head);
    return {name,revision:head.revision,owners};
  }
  const head=store.head(name);
  store.checkRevision(body,head);
  if(action==='delete'&&head.source!=='learned')throw Error('skill_delete_forbidden');
  const bindings=Object.keys(store.team?.rt?.state?.bots??{}).map(id=>store.assignment(id));
  const owners=bindings.filter(b=>b.names.includes(name)).map(b=>b.botId).sort();
  if(!matches(owners,body.previous))throw Error('skill_assignment_changed');
  if(action==='distribute'){
    const next=body.botIds;
    if(!Array.isArray(next)||new Set(next).size!==next.length||next.some(id=>!bindings.some(b=>b.botId===id)))throw Error('invalid_skill_assignment');
    for(const b of bindings){
      if(next.includes(b.botId)&&!owners.includes(b.botId)){
        if(store.team.profile?.(b.botId)?.enabled===false)throw Error('skill_not_available');
        store.validateAssignment({...b,names:[...b.names,name]});
      }
    }
    return {name,owners:next,previous:owners};
  }
  const candidates=store.rows('candidate').filter(c=>linked(c,name));
  if(!matches(candidates.map(c=>c.id).sort(),body.relatedIds))throw Error('skill_candidate_changed');
  if(busy(store,name)||candidates.some(c=>!['ready','failed'].includes(c.status)))throw Error('skill_management_busy');
  const related=candidates.map(({id,status,ready})=>({id,status,ready}));
  const versions=store.history(name).versions.map(v=>v.version);
  for(const version of versions){
    const key='version:'+name+':'+version;
    store.put(key,{...store.row(key),kind:'retired-version'});
  }
  for(const c of candidates)store.put(c.id,{...c,status:'removed',ready:false,revision:c.revision+1,removedBy:actionId});
  // A marker prevents the bundled or personal directory from reimporting the
  // skill on startup. Undo is valid only for this exact deletion.
  const revision=head.revision+1;
  store.put('head:'+name,{kind:'deleted',name,enabled:false,revision,deletionId:actionId,original:head,owners,versions,related});
  return {name,revision,deletionId:actionId,owners:[],previous:owners};
}
