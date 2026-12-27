import React from 'react';
import {Icon} from './icons.jsx';
import {skillVersionLabel} from './skill-view.mjs';
import {adoptionEvidence} from './development-adoption.mjs';

function emptyMessage(run){
  if(run.featureVerification)return '本轮仅重新验证，未匹配经验';
  if(run.summaryRecovery)return '本轮仅补充汇总，未匹配经验';
  if(!Array.isArray(run.developmentExperience))return '本轮没有保留匹配记录';
  return '暂无相关历史经验';
}

export function DevelopmentExperience({detail,run}){
  if(!detail.task.selfDevelopment||detail.task.managementReview||!run)return null;
  const items=Array.isArray(run.developmentExperience)
    ?run.developmentExperience.filter(item=>item?.name&&['accepted','skill'].includes(item.kind)):[];
  return <section className="dev-experience" aria-label="本轮参考经验">
    <div className="dev-experience-heading">
      <h4><Icon name="bulb"/>本轮参考经验</h4>
      {items.length>0?<span className="dev-experience-count">已匹配经验 {items.length} 条</span>
        :<span className="dev-experience-empty">{emptyMessage(run)}</span>}
      {run.number&&<span className="dev-experience-run">第 {run.number} 次执行</span>}
    </div>
    {items.length>0&&<ul>{items.map(item=>{
      const evidence=adoptionEvidence(detail,run,item);
      const source=item.sourceTitle||item.sourceTaskId;
      return <li key={item.kind+':'+item.id}>
        <div className="dev-experience-name">
          <strong>{item.name}</strong>
          {evidence?<span className="dev-experience-used"><Icon name="check" width="13" height="13"/>员工报告已采用</span>
            :<span className="dev-experience-pending">{run.status==='completed'?'未确认采用':'仅供参考'}</span>}
        </div>
        {source&&<p className="dev-experience-source">来源任务　{source}</p>}
        {item.kind==='skill'&&<p className="dev-experience-source">已启用技能{item.version!=null&&' · '+skillVersionLabel(item.version)}</p>}
        {item.description&&<p>{item.description}</p>}
        {evidence&&<blockquote>{evidence}</blockquote>}
      </li>;
    })}</ul>}
  </section>;
}
