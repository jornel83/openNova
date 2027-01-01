import React,{useEffect,useRef} from 'react';
import {defineCatalog} from '@json-render/core';
import {defineRegistry,JSONUIProvider,Renderer} from '@json-render/react';
import {schema} from '@json-render/react/schema';
import {z} from 'zod';
import {useDeveloperMode} from './developer-mode.jsx';
import {projectTaskStatusLabel} from './task-view.mjs';

const recordGroups=[
  ['decisions','已确认决定'],['options','备选方案'],['questions','未决问题'],['nextSteps','下一步'],
];

const catalog=defineCatalog(schema,{
  components:{
    Summary:{props:z.object({}),description:'Project resume summary'},
    SummaryGroup:{props:z.object({label:z.string()}),description:'Titled list of summary entries'},
    SummaryEntry:{props:z.object({text:z.string()}),description:'Summary list entry with an optional task link'},
    TaskLink:{
      props:z.object({label:z.string(),inline:z.boolean()}),
      events:['press'],
      description:'Open a task or its result',
    },
  },
  actions:{openTask:{params:z.object({taskId:z.string()}),description:'Open the associated task'}},
});
const {registry}=defineRegistry(catalog,{components:{
  Summary:({children})=><>{children}</>,
  SummaryGroup:({props,children})=><div><h5>{props.label}</h5><ul>{children}</ul></div>,
  SummaryEntry:({props,children})=><li>{props.text}{children}</li>,
  TaskLink:({props,emit})=><button type="button" className={props.inline?'project-summary-task':undefined} onClick={()=>emit('press')}>{props.label}</button>,
}});

function summarySpec(summary,enabled){
  const root={type:'Summary',props:{},children:[]};
  const elements={summary:root};
  function addGroup(key,label,entries){
    if(!entries.length)return;
    const children=entries.map(({text='',link},index)=>{
      const id=key+'-'+index;
      const entry={type:'SummaryEntry',props:{text},children:[]};
      elements[id]=entry;
      if(link?.taskId){
        const linkId=id+'-task';
        elements[linkId]={
          type:'TaskLink',props:{label:link.label,inline:!text},
          on:{press:{action:'openTask',params:{taskId:link.taskId}}},
        };
        entry.children.push(linkId);
      }
      return id;
    });
    elements[key]={type:'SummaryGroup',props:{label},children};
    root.children.push(key);
  }
  for(const [key,label] of recordGroups){
    addGroup(key,label,(summary?.[key]||[]).map(record=>({text:typeof record==='string'?record:record.text})));
  }
  addGroup('tasks','任务进展',(summary?.tasks||[]).map(task=>({
    link:{taskId:task.id,label:(task.title||task.id)+' · '+projectTaskStatusLabel(task,enabled)},
  })));
  addGroup('reports','最近成果',(summary?.reports||[]).map(report=>({
    text:report.summary||report.title||'查看任务成果',
    link:{taskId:report.taskId,label:'查看成果'},
  })));
  return root.children.length?{root:'summary',elements}:null;
}

export function ProjectSummary({summary,onOpenTask}){
  // ActionProvider registers these handlers at mount. Follow the current host callback.
  const {enabled}=useDeveloperMode();
  const openTask=useRef(onOpenTask);
  useEffect(()=>{openTask.current=onOpenTask;},[onOpenTask]);
  if(typeof summary==='string')return <p>{summary}</p>;
  const spec=summarySpec(summary,enabled);
  return <>
    {spec?<JSONUIProvider handlers={{openTask:({taskId})=>openTask.current?.(taskId)}}>
      <Renderer spec={spec} registry={registry}/>
    </JSONUIProvider>:<p className="subtle">还没有接续摘要。</p>}
    {summary?.truncated&&<p className="subtle">摘要展示最近内容，更多记录见下方项目资料与任务。</p>}
  </>;
}
