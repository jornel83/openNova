import test from 'node:test';
import assert from 'node:assert/strict';
import {adoptionEvidence} from '../web/development-adoption.mjs';

const css={kind:'accepted',id:'c',name:'extract-feature-css'},card={kind:'skill',id:'s',name:'extract-feature-css-card'};
const task={id:'task',selfDevelopment:true,runId:'run'};
const run={id:'run',taskId:'task',status:'completed',developmentExperience:[css,card]};
const summary='沿用 `extract-feature-css` 经验，将功能样式独立维护，避免影响共享样式及其他页面。';
const current={taskId:task.id,runId:run.id,status:'completed',summary};
const detail={task,teamReview:{current}};
const evidence=(text,item=css)=>adoptionEvidence({task,teamReview:{current:{...current,summary:text}}},run,item);

test('recognizes an explicit use statement, preserving its reason and the original name',()=>{
  assert.equal(evidence('## 复核\n\n'+summary+' 已验证。\n其他内容'),summary.replaceAll('`',''));
  const line='- **已采用经验：** `extract-feature-css-card`，隔离选择器。';
  assert.equal(evidence(line,card),'已采用经验： extract-feature-css-card，隔离选择器。');
  assert.equal(evidence(line),'');
  assert.equal(evidence(summary,card),'');
  assert.equal(evidence(line+'\n'+summary),summary.replaceAll('`',''));
  assert.equal(evidence('已采用经验：extract-feature-css，'+'长'.repeat(300)).length,160);
});

test('no inference from negative statements, suggestions, examples, mixed lists or mere matches',()=>{
  for(const text of ['未采用 extract-feature-css。','本轮没有沿用 extract-feature-css 经验。',
    '已匹配经验：extract-feature-css。','仅参考 extract-feature-css。','计划采用 extract-feature-css。',
    '沿用 extract-feature-css 经验，待确认。','是否采用 extract-feature-css？','已采用经验：extract-feature-css？',
    '已采用经验：extract-feature-css、other。','已采用经验：extract-feature-css-other。',
    '> '+summary,'```text\n'+summary+'\n```',null,{}])assert.equal(evidence(text),'',String(text));
});

test('selects only the matching completed employee report, including a historical run',()=>{
  const older={...run,id:'old'};
  const history=[{...current,runId:'old',summary:'已采用经验：extract-feature-css-card。'}];
  assert.equal(adoptionEvidence({...detail,teamReview:{current,history}},older,card),history[0].summary);
  assert.equal(adoptionEvidence({...detail,teamReview:{current,history}},older,css),'');
  for(const patch of [{status:'failed'},{status:'running'},{id:'old'},{taskId:'other'},{developmentExperience:[]}]){
    assert.equal(adoptionEvidence(detail,{...run,...patch},css),'');
  }
  for(const patch of [{status:'failed'},{taskId:'other'},{runId:'another'},{summary:null}]){
    assert.equal(adoptionEvidence({task,teamReview:{current:{...current,...patch}}},run,css),'');
  }
  assert.equal(adoptionEvidence({task:{...task,goal:summary},teamReview:{currentReview:{summary}}},{...run,jobs:[{text:summary}]},css),'');
  assert.equal(adoptionEvidence({...detail,task:{...task,managementReview:{}}},run,css),'');
  assert.equal(adoptionEvidence(detail,run,{...css,id:'different'}),'');
  assert.equal(adoptionEvidence(null,null,null),'');
});

test('only a bound final employee result can fill in while a report is absent',()=>{
  const fallback=patch=>({...run,job:{agentResult:{taskId:task.id,runId:run.id,status:'completed',text:summary,...patch}}});
  assert.equal(adoptionEvidence({task},fallback({}),css),summary.replaceAll('`',''));
  for(const patch of [{taskId:'other'},{runId:'old'},{status:'failed'},{text:null}])assert.equal(adoptionEvidence({task},fallback(patch),css),'');
  assert.equal(adoptionEvidence({task,teamReview:{current:{...current,summary:'没有采用。'}}},fallback({}),css),'');
});
