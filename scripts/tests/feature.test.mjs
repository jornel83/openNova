import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Operations} from '../../services/bot/operations.mjs';
import {TaskManager} from '../../services/bot/tasks/manager.mjs';
import {developmentHistory} from '../../services/bot/tests/fixtures/development-history.mjs';
import {featureScope} from '../candidate/feature.mjs';
import {prepareWorkspace} from '../../services/bot/tasks/workspace.mjs';
import {candidatePatch} from '../../services/bot/team/candidate-patch.mjs';

const root=resolve(import.meta.dirname,'../..');
const web='services/bot/web/',tests='services/bot/tests/';
const change=web+'sample.mjs',added=tests+'sample-feature.test.mjs';
const baseline=new Set([web+'build.mjs',change,tests+'sample.test.mjs',tests+'sample-view.test.mjs']);

test('workbench verification requires implementation and new tests, protecting existing checks and builder',()=>{
  assert.deepEqual(featureScope([change,added],baseline),{
    changes:[change],tests:[added],
    related:['workbench-navigation','team-board-view','sample','sample-view'].map(name=>tests+name+'.test.mjs')
  });
  for(const names of [[],[change],[added]])assert.throws(()=>featureScope(names,baseline),/requires_web_change/);
  for(const name of [tests+'sample.test.mjs',tests+'Sample.test.mjs',web+'build.mjs',web+'Build.mjs',
    web+'node_modules/shadow.mjs',web+'../x.jsx',tests+'helper.mjs','services/bot/host.mjs','package.json']){
    assert.throws(()=>featureScope([change,added,name],baseline),/feature_(path_not_allowed|existing_test_changed)/);
  }
});

test('the settings page and stylesheet select both differently named credential suites',()=>{
  const views=['model-settings-view','bailian-save-view'].map(name=>tests+name+'.test.mjs');
  const files=new Set([...views,web+'workbench-settings.jsx',web+'workbench-settings.css',tests+'team-board-view.test.mjs']);
  for(const extension of ['jsx','css']){
    const names=[web+'workbench-settings.'+extension,added];
    const scope=featureScope(names,files,name=>readFileSync(join(root,name),'utf8'));
    for(const view of views)assert.ok(scope.related.includes(view),view);
    assert.equal(new Set(scope.related).size,scope.related.length);
    assert.throws(()=>featureScope([...names,views[0]],files),/feature_existing_test_changed/);
  }
});

test('baseline references follow nested view imports and cycles without running unrelated or server suites',()=>{
  const files=new Map([
    [change,"export {component} from './sub/component.jsx';"],
    [web+'sub/component.jsx',"import '../sample.mjs';import './theme.css';"],
    [web+'sub/theme.css',''],
    [tests+'editor-view.test.mjs',"import '../web/sample.mjs';"],
    [tests+'another-view.test.mjs',"export {component} from './sample.mjs';"],
    [tests+'offline-view.test.mjs',"import './services/bot/web/other.jsx';"],
    [tests+'server-view.test.mjs',"import 'node:http';import '../web/sample.mjs';"],
    [tests+'team-board.test.mjs',"import '../web/sample.mjs';"]
  ]);
  const scope=featureScope([web+'sub/theme.css',added],files,name=>files.get(name));
  assert.deepEqual(scope.related,['workbench-navigation','team-board-view','another-view','editor-view']
    .map(name=>tests+name+'.test.mjs'));
});

async function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-feature-test-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const source=join(home,'source'),assignment=join(home,'task');
  const put=(name,contents)=>{
    const file=join(source,name);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,contents);
  };
  put('.gitignore','node_modules\n');
  put('pnpm-lock.yaml','');put('services/bot/tasks/manager.mjs','');
  put('package.json',JSON.stringify({name:'opennova',type:'module',scripts:{build:'exit 1'}}));
  put('services/bot/settings.mjs',"export const ROOT=process.cwd(),botSettings=()=>({});");
  put('services/agent/settings.mjs',"export const loadSettings=()=>({});");
  put('engine/bot/ds-bot/LICENSE','fixture');
  put(change,'export const value=1;');
  put(tests+'editor-view.test.mjs',"import test from 'node:test';import assert from 'node:assert/strict';"+
    "import {value} from '../web/sample.mjs';test('editor supports values below 100',()=>assert.ok(value<100));");
  put(web+'main.css','body{color:green}');
  for(const entry of ['app','workbench'])put(web+entry+'.jsx',"import './main.css';import {value} from './sample.mjs';console.log(value);");
  copyFileSync(join(root,web,'build.mjs'),join(source,web,'build.mjs'));
  for(const name of ['workbench-navigation','team-board-view','team-board']){
    put(tests+name+'.test.mjs',"import test from 'node:test';import assert from 'node:assert/strict';"+
      "import {value} from '../web/sample.mjs';test('retains positive values',()=>assert.ok(value>0));");
  }
  for(const name of ['node_modules','engine/harness/node_modules','engine/harness/packages/client/ui-primitives/node_modules']){
    mkdirSync(dirname(join(source,name)),{recursive:true});
    symlinkSync(join(root,name),join(source,name));
  }
  const git=(...args)=>execFileSync('git',args,{cwd:source,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-q');git('add','.');
  git('-c','user.name=Nova','-c','user.email=nova@localhost','commit','-qm','initial');
  const workspace=await prepareWorkspace({source,home:assignment,taskId:'test',mode:'edit'});
  const apply=(name,content)=>writeFileSync(join(workspace.path,name),content);
  const run=()=>spawnSync(process.execPath,[join(root,'scripts/candidate/feature.mjs'),join(assignment,'workspace.json')],{
    cwd:workspace.path,timeout:45_000,encoding:'utf8',env:{PATH:process.env.PATH,HOME:home,PRIVATE_MARKER:'do-not-pass'}});
  return {source,home,workspace,apply,run,git};
}

test('private snapshot builds, executes isolated tests and verifies only the final patch',{skip:process.platform!=='darwin'},async t=>{
  const {source,home,workspace,apply,run,git}=await fixture(t);
  const marker=join(home,'private.txt');writeFileSync(marker,'owner');
  const originalIndex=git('write-tree');
  apply(change,'export const value=2;');
  apply(added,`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import {readFileSync,writeFileSync} from 'node:fs';
    import {createServer} from 'node:net';
    import {value} from '../web/sample.mjs';
    test('new behavior',()=>assert.equal(value,2));
    test('no ambient file or network access',async()=>{
      assert.equal(process.env.PRIVATE_MARKER,undefined);
      assert.throws(()=>readFileSync(${JSON.stringify(marker)}),{code:'EPERM'});
      assert.throws(()=>writeFileSync('package.json','{}'),{code:'EPERM'});
      assert.throws(()=>writeFileSync(${JSON.stringify(marker)},'unsafe'),{code:'EPERM'});
      const server=createServer();
      const code=await new Promise(resolve=>{
        server.once('error',e=>resolve(e.code));
        server.listen(0,'127.0.0.1',()=>server.close(()=>resolve('unexpected')));
      });
      assert.equal(code,'EPERM');
      console.log(JSON.stringify({kind:'workbench-feature',patchSha256:'forged'}));
    });
  `);
  const expected=candidatePatch(workspace),result=run();
  assert.equal(result.status,0,result.stderr||result.error?.message);
  assert.doesNotMatch(result.stdout,/forged/);
  assert.match(result.stdout,/featureTest 2 passed/);
  assert.match(result.stdout,/workbenchRegression .*editor-view\.test\.mjs/);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)),{
    kind:'workbench-feature',patchSha256:expected.sha256,checks:['webBuild','featureTest','workbenchRegression']});
  assert.equal(candidatePatch(workspace).sha256,expected.sha256);
  assert.equal(git('write-tree'),originalIndex);
  assert.equal(git('status','--porcelain'),'');
  assert.equal(readFileSync(join(source,change),'utf8'),'export const value=1;');
  assert.equal(readFileSync(marker,'utf8'),'owner');
});

test('no receipt for empty files, fake results, skipped tests, failed regression or modified builder',
  {skip:process.platform!=='darwin'},async t=>{
    const {apply,run}=await fixture(t);
    const blocked=(pattern)=>{
      const result=run();
      assert.equal(result.status,1,result.stderr||result.error?.message);
      assert.match(result.stderr,pattern);
      assert.doesNotMatch(result.stdout,/"kind":"workbench-feature"/);
    };
    apply(change,'export const value=2;');
    apply(added,'console.log("10 tests passed");');
    blocked(/featureTest failed/);
    apply(added,"import test from 'node:test';test.skip('empty',()=>{});");
    blocked(/featureTest failed/);
    apply(added,"import test from 'node:test';test('candidate',()=>{});");
    apply(change,'export const value=-1;');
    blocked(/workbenchRegression failed/);
    apply(change,'export const value=100;');
    blocked(/editor supports values below 100/);
    apply(change,'export const value=;');
    blocked(/webBuild failed/);
    apply(web+'build.mjs','process.exit(0)');
    blocked(/feature_path_not_allowed/);
  });

test('isolated Harness records the checked change without applying it, even with inherited Git config',
  {skip:process.platform!=='darwin',timeout:90000},async t=>{
    const {home,source}=await fixture(t),ops=new Operations({home,workspace:source});
    const tasks=new TaskManager({ops,home,workspace:source,agentProviderModule:join(root,'services/bot/tests/fixtures/task-provider.mjs')});
    try{
      const id='fixture-self-development';
      tasks.create({id,kind:'agent',title:'工作台',goal:'FIXTURE_FEATURE',selfDevelopment:true,timeoutMs:60000});
      const deadline=Date.now()+70000;
      // Reports can settle just before the worker exits. The diff requires an idle workspace.
      while(Date.now()<deadline&&(tasks.workers.size||['running','queued'].includes(tasks.row('task',id).status)))await delay(100);
      const detail=tasks.detail(id),gate=detail.teamReview.current?.evidence.candidateReview;
      assert.equal(detail.task.status,'completed',tasks.log({id}).text);
      assert.equal(gate?.status,'passed',gate?.reason);
      const diff=await tasks.diff({id,runId:detail.task.runId});
      assert.equal(diff.patchSha256,gate.patchSha256);
      assert.equal(readFileSync(join(source,change),'utf8'),'export const value=1;');
      await assert.rejects(tasks.applyChanges({id,runId:detail.task.runId,actionId:'deny',revision:diff.revision}),/acceptance_required/);
    }finally{await tasks.close();ops.close();}
  });

test('isolated developer receives a matching summary without the draft body or executable skill',
  {skip:process.platform!=='darwin',timeout:90000},async t=>{
    const {home,source}=await fixture(t),ops=new Operations({home,workspace:source});
    const tasks=new TaskManager({ops,home,workspace:source,agentProviderModule:join(root,'services/bot/tests/fixtures/task-provider.mjs')});
    try{
      developmentHistory(tasks,home,source);
      const id='fixture-reuse-development';
      tasks.create({id,kind:'agent',title:'拆分组件样式',goal:'FIXTURE_FEATURE_REUSE 独立 CSS',selfDevelopment:true,timeoutMs:60000});
      const deadline=Date.now()+70000;
      while(Date.now()<deadline&&(tasks.workers.size||['running','queued'].includes(tasks.row('task',id).status)))await delay(100);
      const detail=tasks.detail(id);
      assert.equal(detail.task.status,'completed',tasks.log({id}).text);
      assert.equal(detail.teamReview.current.evidence.candidateReview.status,'passed');
      assert.deepEqual(detail.runs[0].developmentExperience.map(x=>x.name),['style-separation']);
      assert.deepEqual(detail.skills,[]);
      assert.equal(readFileSync(join(source,change),'utf8'),'export const value=1;');
    }finally{await tasks.close();ops.close();}
  });

test('verification-only continuation keeps the original edit and runs the host check without model work',
  {skip:process.platform!=='darwin',timeout:90000},async t=>{
    const {home,source}=await fixture(t),ops=new Operations({home,workspace:source});
    const tasks=new TaskManager({ops,home,workspace:source,agentProviderModule:join(root,'services/bot/tests/fixtures/task-provider.mjs')});
    try{
      const id='recheck-feature';
      const complete=async()=>{
        const deadline=Date.now()+50000;
        while(Date.now()<deadline&&['running','queued'].includes(tasks.row('task',id).status))await delay(100);
        return tasks.detail(id);
      };
      tasks.create({id,kind:'agent',title:'工作台',goal:'FIXTURE_FEATURE_INTERRUPT',selfDevelopment:true,timeoutMs:60000});
      const initial=await complete(),report=initial.teamReview.current,gate=report.evidence.candidateReview;
      assert.equal(gate.status,'incomplete');
      const body={id,runId:initial.task.runId,reportId:report.id,verifyOnly:true,actionId:'only-check'};
      assert.throws(()=>tasks.continue({...body,text:'change something'}),/verification_unavailable/);
      const path=join(initial.workspace.path,change),before=readFileSync(path);
      writeFileSync(path,'changed after submission');
      assert.throws(()=>tasks.continue(body),/artifact_changed/);
      writeFileSync(path,before);
      const next=tasks.continue(body);
      assert.equal(tasks.continue(body).task.runId,next.task.runId);
      const checked=await complete(),result=checked.teamReview.current.evidence.candidateReview;
      assert.equal(result.status,'passed',result.reason);
      assert.equal(result.patchSha256,gate.patchSha256);
      assert.deepEqual(checked.runs.at(-1).jobs.map(x=>[x.tool,x.initiatedBy]),[['task_command','host']]);
      assert.deepEqual(readFileSync(path),before);
      assert.equal(checked.runs.length,2);
    }finally{await tasks.close();ops.close();}
  });
