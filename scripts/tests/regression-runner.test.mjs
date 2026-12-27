import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {testPlan} from '../test.mjs';
import {ROOT} from '../../services/runtime/sources.mjs';
import {installedImagePython} from '../../services/bot/images/runtime-path.mjs';

const runner=new URL('../test.mjs',import.meta.url).href;
const videoLock='skills/aesthetic-video-workflow/requirements.lock.txt';
const imageLock='tools/image/requirements.lock.txt';
const legacyLock='tools/image/requirements-openai-legacy.lock.txt';
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'opennova regression suite ')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const write=(name,data)=>{
    mkdirSync(dirname(join(root,name)),{recursive:true});writeFileSync(join(root,name),data);
  };
  const env={PATH:process.env.PATH,OPENNOVA_PYTHON:process.env.OPENNOVA_PYTHON||'python3.11'};
  for(const dir of ['services/agent/tests','services/bot/tests','tools/voice/tests','scripts/tests','extensions/browser/tests','packaging/macos/tests']){
    write(dir+'/sample.test.mjs',"import test from 'node:test';test('ok',()=>{});");
  }
  for(const file of ['scripts/test-skips.mjs','scripts/test-python.py'])copyFileSync(join(ROOT,file),join(root,file));
  write(videoLock,'video');write(imageLock,'image');
  const run=(names,options={})=>{
    // No inherited NODE_TEST_CONTEXT. Exercise actual child reporters in an
    // ordinary source tree with spaces in its name and no .git directory.
    const source=`
      import {testPlan,runTests} from ${JSON.stringify(runner)};
      const options=testPlan({root:process.cwd(),platform:'darwin'});
      const runs=options.runs.filter(run=>${JSON.stringify(names)}.includes(run.name));
      runTests({...options,runs},{root:process.cwd()});`;
    const child=spawnSync(process.execPath,['--input-type=module','-e',source],{cwd:root,env:{...env,...options},encoding:'utf8',timeout:15000});
    assert.ifError(child.error);
    return {status:child.status,log:child.stdout+child.stderr};
  };
  return {root,env,write,run};
}

test('default Darwin tests include the controller, packaging and smoke groups once and only on macOS',t=>{
  const {root,env}=fixture(t);
  const names=platform=>testPlan({root,env,platform}).runs.map(r=>r.name);
  const mac=['packaging/macos/tests','scripts/macos/tests','scripts/tests/test_macos_smoke.py'];
  assert.deepEqual(names('darwin').filter(name=>mac.includes(name)),mac);
  assert.ok(names('linux').every(name=>!mac.includes(name)));
  for(const platform of ['linux','darwin']){
    const host=testPlan({root,env,platform}).runs.filter(r=>r.name==='deploy/spark/tests');
    assert.equal(host.length,1);
    assert.ok(host[0].args.includes('-I'));
  }
  const standalone=testPlan({root,env,platform:'darwin',scope:'macos'}).runs;
  assert.deepEqual(standalone.map(r=>r.name),mac);
  assert.ok(standalone[0].args.includes(join(root,mac[0],'sample.test.mjs')));
  assert.ok(standalone.slice(1).every(r=>r.args.includes('-I')));
  assert.throws(()=>testPlan({platform:'linux',scope:'macos'}),/requires macOS/);
});

test('video, image and SDK interpreters use separate runtimes and respect explicit overrides',t=>{
  const {root,env,write}=fixture(t);
  function commands(extra={}){
    const plan=testPlan({root,env:{...env,...extra},platform:'darwin'});
    return {env:plan.env,...Object.fromEntries(plan.runs.map(r=>[r.name,r.command]))};
  }
  assert.equal(commands()['tools/video/tests'],env.OPENNOVA_PYTHON);
  const video=installedImagePython('video',root,env),image=installedImagePython('image',root,env);
  for(const file of [video,image])write(file.slice(root.length+1),'');
  const standard=commands();
  assert.equal(standard['tools/video/tests'],video);
  assert.equal(standard.env.OPENNOVA_PORTRAIT_PYTHON,video);
  assert.equal(standard['tools/image/tests'],image);
  assert.equal(standard['tools/voice/tests'],env.OPENNOVA_PYTHON);
  assert.equal(standard['legacy-sdk'],undefined);
  const override=commands({OPENNOVA_IMAGE_PYTHON:'/i/bin/python',OPENNOVA_PORTRAIT_PYTHON:'/v/bin/python',OPENNOVA_LEGACY_SDK_PYTHON:'/sdk/bin/python'});
  assert.equal(override['tools/image/tests'],'/i/bin/python');
  assert.equal(override['tools/video/tests'],'/v/bin/python');
  assert.equal(override['legacy-sdk'],'/sdk/bin/python');
  assert.equal(override['tools/asr/tests'],env.OPENNOVA_PYTHON);
  assert.equal(env.OPENNOVA_PORTRAIT_PYTHON,undefined);
  assert.throws(()=>testPlan({root,env,scope:'legacy-sdk'}),/OPENNOVA_LEGACY_SDK_PYTHON/);
});

test('real Node and Python reporters list skipped cases, skipped classes and absent optional environments',t=>{
  const {write,run}=fixture(t);
  write('packaging/macos/tests/sample.test.mjs',"import test from 'node:test';test('headless',{skip:'window unavailable'},()=>{});");
  write('scripts/macos/tests/test_mock.py',`
import unittest
class Case(unittest.TestCase):
    @unittest.skip('no helper')
    def test_probe(self): pass
class Group(unittest.TestCase):
    @classmethod
    def setUpClass(cls): raise unittest.SkipTest('missing fixture')
    def test_one(self): pass
`);
  const local=run(['packaging/macos/tests','scripts/macos/tests','legacy-sdk']);
  assert.equal(local.status,0,local.log);
  assert.match(local.log,/skipped tests or groups: 4/);
  for(const term of ['headless — window unavailable','Case.test_probe — no helper','setUpClass (test_mock.Group) — missing fixture','SKIP legacy-sdk']){
    assert.ok(local.log.includes(term),local.log);
  }
  const ci=run(['scripts/macos/tests'],{CI:'true'});
  assert.equal(ci.status,1);
  assert.match(ci.log,/requires a complete test environment/);
});

test('only the historical contract class is split out, and an empty or skipped compatibility run cannot pass',t=>{
  const {write,run,env}=fixture(t);
  write('tools/image/tests/test_probe.py',`
import unittest
class ProductTests(unittest.TestCase):
    def test_normal(self): pass
class LockedSDKContractTests(unittest.TestCase):
    @unittest.skip('missing SDK')
    def test_sdk(self): pass
`);
  const normal=run(['tools/image/tests']);
  assert.equal(normal.status,0,normal.log);
  assert.match(normal.log,/test_normal/);
  assert.doesNotMatch(normal.log,/test_sdk/);
  const sdk=()=>run(['legacy-sdk'],{OPENNOVA_LEGACY_SDK_PYTHON:env.OPENNOVA_PYTHON});
  write(legacyLock,'unavailable-opennova-fixture==1.0.0');
  assert.match(sdk().log,/Legacy SDK requires unavailable-opennova-fixture==1.0.0/);
  write(legacyLock,'# no external dependencies in this fixture');
  const skipped=sdk();
  assert.equal(skipped.status,1);
  assert.match(skipped.log,/SKIP legacy-sdk .*missing SDK/);
  write('tools/image/tests/test_probe.py','import unittest\nclass LockedSDKContractTests(unittest.TestCase): pass\n');
  const empty=sdk();
  assert.equal(empty.status,1);
  assert.match(empty.log,/No tests discovered/);
});

test('a failed child test retains its exit status and reported skips',t=>{
  const {write,run}=fixture(t);
  write('tools/video/tests/test_failure.py',`
import unittest
class Video(unittest.TestCase):
    @unittest.skip('no NumPy')
    def test_frame(self): pass
    def test_error(self): self.fail("simulated failure")
`);
  const failure=run(['tools/video/tests']);
  assert.equal(failure.status,1);
  assert.match(failure.log,/simulated failure/);
  assert.match(failure.log,/SKIP tools\/video\/tests .*no NumPy/);
});
