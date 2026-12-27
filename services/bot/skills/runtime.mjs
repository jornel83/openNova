import {verifySkillSnapshot} from './bundle.mjs';
/** Register immutable OpenNova skill snapshots with the bundled Harness registry. */
export const name='opennova-task-skills';
export const inject=['skills'];
function instructions(skill){
  if(!skill.programFiles?.length)return skill.content;
  const files=skill.programFiles.map(f=>'programs/'+f.name);
  return skill.content+'\n\n## 随附的程序\n'+files.join('\n')+
    '\n这些源码来自已验收的任务。先检查它们对当前输入、依赖和输出的假设，适用时复用，必要时改进工作副本并用新输入重新验证。不得修改技能归档、使用旧项目素材或直接重放历史命令。后台可写通用任务加载本技能时会获得独立副本。';
}
export function apply(ctx,config){
  for(const skill of config.skills??[]){verifySkillSnapshot(skill);ctx.effect(()=>ctx.skills.register({
    name:skill.name,description:skill.description,content:skill.content,
    source:'opennova',resourceBase:skill.resourceBase,
    invocation:{modelInvocable:skill.invocation?.model!==false,userInvocable:skill.invocation?.user!==false},
    metadata:{version:skill.version},
  }));}
}

/** Publish only the chief's currently enabled skills; employee Runs use snapshots. */
export function installSkillCatalog(ctx,{store,team,events}){
  const registry=ctx.get('skills');if(!registry)throw Error('skill_registry_unavailable');
  let invalidate=()=>{};
  ctx.effect(()=>registry.registerProvider(control=>{
    invalidate=control.invalidate;
    const skills=()=>store.snapshot({assignedBotId:team.chiefId});
    return {name:'opennova',
      list:async()=>skills().map(skill=>({name:skill.name,description:skill.description,source:'opennova',provider:'opennova',
        invocation:{modelInvocable:skill.invocation?.model!==false,userInvocable:skill.invocation?.user!==false},resourceBase:skill.resourceBase,rank:0,locator:{name:skill.name,version:skill.version}})),
      get:async candidate=>{
        const skill=skills().find(item=>item.name===candidate.name&&item.version===candidate.locator.version);
        return skill?{...candidate,content:instructions(skill),metadata:{version:skill.version}}:undefined;
      },
    };
  }));
  ctx.effect(()=>events.subscribe(events.snapshot(()=>null).cursor,event=>{if(event.type.startsWith('skill')||event.type==='team.updated')invalidate();}));
}
