// Host-side verifier. Reconstruct the captured bytes from Git, never run an
// employee command, package script, or ignored file from the working tree.
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {basename,dirname,isAbsolute,join} from 'node:path';
import {candidatePatch} from '../../services/bot/team/candidate-patch.mjs';
import {runLogged} from './process.mjs';

const testDir='services/bot/tests/', webDir='services/bot/web/';
const buildEntry=webDir+'build.mjs';
const regression=['workbench-navigation','team-board-view'].map(name=>testDir+name+'.test.mjs');
const backend=testDir+'team-board.test.mjs';

// Read literal references only from the trusted, extracted baseline. View tests
// use both relative imports and esbuild entry points rooted at the repository.
function viewRegressions(changes,baseline,read){
  const users=new Map();
  for(const file of baseline.keys()){
    const view=file.startsWith(testDir)&&file.endsWith('.test.mjs');
    if(!view&&(!file.startsWith(webDir)||!/\.(?:jsx|mjs|css)$/.test(file)))continue;
    const source=read(file);
    if(view){
      // The patched sandbox cannot run server, CLI or Git integration suites.
      if(file===backend||/['"](?:node:(?:child_process|http|https|net)|\.\.\/tasks\/workspace\.mjs|\.\.\/\.\.\/\.\.\/tools\/)/.test(source))continue;
      if(!/(?:-view|\/workbench-[\w-]+|\/team-board-[\w-]+)\.test\.mjs$/.test(file)&&
        !source.includes('jsdom'))continue;
    }
    for(const [,ref] of source.matchAll(/['"]((?:\.{1,2}\/|services\/bot\/web\/)[\w./-]+\.(?:jsx|mjs|css))['"]/g)){
      const path=ref.startsWith(webDir)||ref.startsWith('./'+webDir)?join('.',ref):
        join(view&&ref.startsWith('./')?webDir:dirname(file),ref);
      if(!path.startsWith(webDir))continue;
      if(!users.has(path))users.set(path,[]);
      users.get(path).push(file);
    }
  }
  const affected=new Set(changes);
  for(const path of affected)for(const user of users.get(path)??[])affected.add(user);
  return [...affected].filter(file=>file.startsWith(testDir)).sort();
}

export function featureScope(names,baseline,read){
  const tests=[],changes=[];
  // Default macOS volumes are case-insensitive. An alternate spelling of an
  // existing test or the bundler must not overwrite the trusted copy.
  const known=new Map([...baseline.keys()].map(name=>[name.toLowerCase(),name]));
  for(const name of names){
    const normalized=name.toLowerCase();
    if(normalized.split('/').includes('node_modules')||known.has(normalized)&&known.get(normalized)!==name)
      throw Error('feature_path_not_allowed: '+name);
    known.set(normalized,name);
    if(/^services\/bot\/tests\/[\w-][\w.-]*\.test\.mjs$/.test(name)){
      if(baseline.has(name))throw Error('feature_existing_test_changed: '+name);
      tests.push(name);
    }else if(/^services\/bot\/web\/(?:[\w-]+\/)*[\w-][\w.-]*\.(?:mjs|jsx|css)$/.test(name)&&name!==buildEntry){
      changes.push(name);
    }else throw Error('feature_path_not_allowed: '+name);
  }
  if(!changes.length||!tests.length)throw Error('feature_requires_web_change_and_new_test');
  const related=new Set(regression);
  for(const name of changes){
    const stem=basename(name).replace(/\.(?:mjs|jsx|css)$/,'');
    for(const suffix of ['','-view']){
      const test=testDir+stem+suffix+'.test.mjs';
      if(test!==backend&&baseline.has(test))related.add(test);
    }
  }
  if(read)for(const test of viewRegressions(changes,baseline,read))related.add(test);
  return {tests,changes,related:[...related]};
}

// Only the index and objects below scratch are written. The private index also
// lets us reject deletes, executable bits and links before materializing files.
function stage(workspace,patch,scratch,cwd){
  const env={PATH:'/usr/bin:/bin',HOME:scratch,GIT_CONFIG_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'};
  const git=(args,input)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{
    env,cwd:workspace.path,input,timeout:20_000,maxBuffer:32*1024*1024,stdio:['pipe','pipe','pipe']});
  env.GIT_DIR=git(['rev-parse','--absolute-git-dir']).toString().trimEnd();
  env.GIT_ALTERNATE_OBJECT_DIRECTORIES=JSON.stringify(git(['rev-parse','--path-format=absolute','--git-path','objects']).toString().trimEnd());
  env.GIT_OBJECT_DIRECTORY=join(scratch,'objects');
  mkdirSync(env.GIT_OBJECT_DIRECTORY);
  env.GIT_INDEX_FILE=join(scratch,'index');
  env.GIT_WORK_TREE=cwd;
  const files=paths=>{
    const rows=git(['ls-files','--stage','-z','--',...paths]).toString('utf8').split('\0').filter(Boolean);
    return new Map(rows.map(row=>[row.slice(row.indexOf('\t')+1),row.slice(0,6)]));
  };
  const extract=names=>git(['checkout-index','--force','-z','--stdin','--prefix='+cwd+'/'],names.join('\0')+'\0');
  if(git(['show','-s','--format=%T %P',workspace.base]).toString().trim()!==workspace.snapshotTree+' '+workspace.sourceHead)
    throw Error('feature_snapshot_mismatch');
  git(['read-tree',workspace.base]);
  const baseline=files(['package.json','upstream.lock.json','services/bot','services/agent','services/runtime',
    'engine/harness/packages/client/ui-primitives/src','engine/bot/ds-bot/src','engine/bot/ds-bot/package.json','engine/bot/ds-bot/LICENSE',
    'tools/image/tool-definitions.json','tools/video/tool-definitions.json','skills/aesthetic-video-workflow','scripts/candidate/install.mjs']);
  for(const [name,mode] of baseline){
    if(!['100644','100755'].includes(mode)||name.split('/').includes('node_modules'))throw Error('feature_invalid_baseline: '+name);
  }
  extract([...baseline.keys()]);
  const scope=featureScope(patch.names,baseline,name=>readFileSync(join(cwd,name),'utf8'));
  if(!readFileSync(join(cwd,buildEntry)).equals(readFileSync(new URL('../../'+buildEntry,import.meta.url))))throw Error('feature_unknown_web_builder');
  git(['apply','--cached','--binary','--whitespace=nowarn','-'],patch.bytes);
  const after=files(patch.names);
  for(const name of patch.names)if(after.get(name)!=='100644')throw Error('feature_regular_source_required: '+name);
  return {...scope,apply:()=>extract(patch.names)};
}

function dependencies(source,cwd){
  const paths=['node_modules','engine/harness/node_modules','engine/harness/packages/client/ui-primitives/node_modules'];
  const roots=paths.map(name=>{
    const path=realpathSync(join(source,name));
    if(basename(path)!=='node_modules'||!lstatSync(path).isDirectory())throw Error('feature_dependencies_missing');
    mkdirSync(dirname(join(cwd,name)),{recursive:true});
    symlinkSync(path,join(cwd,name));
    return path;
  });
  for(const name of ['client-store','util-workspace-path','util-code-language','util-file-drag']){
    const target=realpathSync(join(roots[2],'@deepseek-ai','dsh-'+name));
    if(!target.endsWith('/packages/'+name.replace('-','/')))throw Error('feature_invalid_harness_dependency');
    roots.push(target);
  }
  const require=createRequire(join(cwd,'package.json'));
  const binary=createRequire(require.resolve('esbuild')).resolve('@esbuild/darwin-'+process.arch+'/bin/esbuild');
  if(!binary.startsWith(roots[0]+'/'))throw Error('feature_invalid_bundler');
  return {roots,binary};
}

// The Node test runner itself collects per-file summaries in the parent.
// An empty module also exits zero under node --test. Require actual tests in
// every file, and never parse test console output as a passing summary.
const runner=`
import {run} from 'node:test';
import {resolve} from 'node:path';
const files=process.argv.slice(2).map(x=>resolve(x)), pending=new Set(files);
let passed=0,ok=false;
for await(const {type,data} of run({files,concurrency:2})){
  if(type==='test:fail')console.error(data.name, data.details.error?.cause?.message||data.details.error?.message);
  if(type==='test:stderr')console.error(data.message.slice(0,800));
  if(type!=='test:summary')continue;
  const {counts,file}=data;
  if(!file){ok=data.success;continue;}
  if(!data.success||!counts.passed||counts.passed!==counts.tests||!pending.delete(resolve(file))){
    console.error('test file incomplete',file,counts);
    process.exitCode=1;
  }
  passed+=counts.passed;
}
if(!ok||pending.size||!passed){
  if(pending.size)console.error('No successful node:test results for', ...pending);
  process.exitCode=1;
}
else console.log(passed+' tests passed');
`;

const quote=paths=>[...paths].map(path=>JSON.stringify(path)).join(' ');
async function isolated(ctx,kind,files){
  const {scratch,cwd,roots,binary,signal}=ctx,temp=join(scratch,kind),node=realpathSync(process.execPath);
  mkdirSync(temp);
  const logPath=join(scratch,kind+'.log');
  const parents=new Set(['/',scratch,logPath]);
  for(const path of [...roots,node,scratch])for(let d=dirname(path);d!==dirname(d);d=dirname(d))parents.add(d);
  // The unmodified server regression binds a throwaway localhost HTTP server.
  // It runs before the patch exists in cwd. No candidate code gets this rule.
  const loopback=kind==='serverRegression'?
    '(allow network-bind network-inbound (local tcp "localhost:*"))(allow network-outbound (remote tcp "localhost:*"))':'';
  const profile=`(version 1)(deny default)(import "dyld-support.sb")
    (allow sysctl-read)(allow process-fork)
    (allow file-read-metadata (literal ${quote(parents)}))
    (allow file-read* (subpath "/usr/lib" "/usr/share" "/System/Library" ${quote([cwd,temp,...roots])})
      (literal "/dev/null" "/dev/random" "/dev/urandom" ${quote([node,join(scratch,'tests.mjs'),join(dirname(roots[1]),'tsconfig.base.json'),join(dirname(roots[1]),'tsconfig.base.client.json')])}))
    (allow file-write* (literal "/dev/null") (subpath ${quote([temp])}))
    (allow process-exec (literal ${quote([node,binary])}))
    (deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))${loopback}`;
  const env={PATH:dirname(node),HOME:temp,TMPDIR:temp,LANG:'en_US.UTF-8',CI:'1',ESBUILD_BINARY_PATH:binary};
  const args=files?[join(scratch,'tests.mjs'),...files]:['--input-type=module','-e',
    "import {buildWeb} from './services/bot/web/build.mjs';await buildWeb({plugin:process.cwd()+'/engine/bot/ds-bot',outdir:process.env.TMPDIR+'/bundle'});"];
  const result=await runLogged({command:'/usr/bin/sandbox-exec',args:['-p',profile,node,...args],cwd,env,logPath,timeoutMs:90_000,signal});
  const message=readFileSync(logPath,'utf8').trim();
  if(result.exitCode!==0)throw Error(kind+' failed: '+message.slice(-1800));
  if(files){
    const passed=message.match(/(?:^|\n)([1-9]\d*) tests passed$/);
    if(!passed)throw Error(kind+' missing test results');
    console.log(kind,passed[1]+' passed',files.map(x=>basename(x)).join(', '));
  }else{
    const sizes=['workbench.html','assets/workbench.js','assets/workbench.css'].map(name=>statSync(join(temp,'bundle',name)).size);
    if(sizes.some(n=>n===0))throw Error('feature_empty_build');
    console.log(kind,'workbench HTML, JS, CSS bytes',sizes.join(', '));
  }
}

export async function verifyFeature(path,signal){
  if(process.platform!=='darwin'||!existsSync('/usr/bin/sandbox-exec'))throw Error('feature_sandbox_unavailable');
  if(!isAbsolute(path)||realpathSync(path)!==path||!lstatSync(path).isFile())throw Error('feature_workspace_required');
  const bytes=readFileSync(path),workspace=JSON.parse(bytes);
  if(workspace.mode!=='edit'||workspace.path!==realpathSync(process.cwd())||workspace.path!==join(dirname(path),'workspace')||
     path!==join(dirname(path),'workspace.json')||realpathSync(workspace.source)!==workspace.source)throw Error('feature_workspace_mismatch');
  const patch=candidatePatch(workspace);
  const scratch=realpathSync(mkdtempSync('/tmp/nova-feature-')),cwd=join(scratch,'source');
  try{
    mkdirSync(cwd);
    const scope=stage(workspace,patch,scratch,cwd);
    const ctx={cwd,scratch,signal,...dependencies(workspace.source,cwd)};
    writeFileSync(join(scratch,'tests.mjs'),runner);
    await isolated(ctx,'serverRegression',[backend]);
    scope.apply();
    await isolated(ctx,'webBuild');
    await isolated(ctx,'featureTest',scope.tests);
    await isolated(ctx,'workbenchRegression',scope.related);
    if(!bytes.equals(readFileSync(path))||candidatePatch(workspace).sha256!==patch.sha256)throw Error('feature_patch_changed');
    return {kind:'workbench-feature',patchSha256:patch.sha256,checks:['webBuild','featureTest','workbenchRegression']};
  }finally{rmSync(scratch,{recursive:true,force:true});}
}

if(process.argv[1]===import.meta.filename){
  const controller=new AbortController(),stop=()=>controller.abort();
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  try{
    if(process.argv.length!==3)throw Error('feature_workspace_required');
    console.log(JSON.stringify(await verifyFeature(process.argv[2],controller.signal)));
  }catch(error){console.error(error.message);process.exitCode=1;}
}
