import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {archiveBundle,captureBundle,IMAGE_EXECUTOR_RESOURCES,LEGACY_IMAGE_EXECUTOR_RESOURCES} from '../skills/bundle.mjs';
import {imageRuntimeEnv} from '../images/runtime.mjs';
import {installedImagePython} from '../images/runtime-path.mjs';
import {pinImageRuntime,runImageGenerator} from '../images/runner.mjs';

function fixtures(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-image-pin-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'checkout'),skill=join(root,'skills','image-production');
  mkdirSync(skill,{recursive:true});
  writeFileSync(join(skill,'SKILL.md'),'---\nname: image-production\ndescription: Test skill\n---\n\nImage production.\n');
  for(const file of IMAGE_EXECUTOR_RESOURCES){
    const out=join(root,file);mkdirSync(dirname(out),{recursive:true});copyFileSync(join(ROOT,file),out);
  }
  const archive=()=>archiveBundle(home,captureBundle(skill,{root,source:'bundled'}));
  return {root,home,archive};
}

test('an archived executor still exports after its checkout implementation changes',async t=>{
  const {root,home,archive}=fixtures(t),saved=archive();
  writeFileSync(join(root,'tools/image/tool.py'),'raise AssertionError("changed implementation")\n');
  assert.notEqual(archive().version,saved.version);
  const sourcePath=join(home,'preview.png'),outputPath=join(home,'first.png');
  writeFileSync(sourcePath,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGN0qzjxn4GBgYEJRIAwACYGAokYTrXWAAAAAElFTkSuQmCC','base64'));
  const result=await runImageGenerator({tool:'media_export',arguments:{action:'first_frame',sourcePath,outputPath},
    context:{operationId:'pinned-fixture',workspace:home,stateDir:join(home,'journals')}},{snapshot:saved});
  assert.equal(result.status,'completed',JSON.stringify(result.error));
  assert.equal(result.runtime.skillVersion,saved.version);
  assert.equal(result.runtime.pillow,'13.0.0');
  assert.equal(result.runtime.requirementsSha256,saved.resources.find(file=>file.path.endsWith('requirements.lock.txt')).sha256);
  assert.ok(readFileSync(outputPath).length>32);
  assert.deepEqual(readdirSync(saved.archiveRoot,{recursive:true}).filter(path=>path.includes('__pycache__')),[]);
});

test('an unmanifested file blocks startup before Python can import it',t=>{
  const {archive}=fixtures(t),saved=archive();
  const cache=join(saved.archiveRoot,'tools/image/__pycache__');mkdirSync(cache);
  writeFileSync(join(cache,'tool.cpython-311.pyc'),'untracked code');
  assert.throws(()=>pinImageRuntime(saved),/skill_snapshot_changed/);
});

test('lock changes select a different environment and override cannot bypass version validation',t=>{
  const {root,archive}=fixtures(t),saved=archive(),lockPath=join(root,'tools/image/requirements.lock.txt');
  const installed=process.env.OPENNOVA_IMAGE_PYTHON||installedImagePython();
  const original=readFileSync(lockPath);
  const changed=Buffer.from('pillow==0.0.1\n');writeFileSync(lockPath,changed);
  assert.notEqual(installedImagePython(changed),installedImagePython(original));
  assert.notEqual(archive().version,saved.version);
  const previous=process.env.OPENNOVA_IMAGE_PYTHON;process.env.OPENNOVA_IMAGE_PYTHON=installed;
  t.after(()=>{if(previous===undefined)delete process.env.OPENNOVA_IMAGE_PYTHON;else process.env.OPENNOVA_IMAGE_PYTHON=previous;});
  assert.throws(()=>pinImageRuntime(archive()),/image_runtime_incompatible/);
  const local=pinImageRuntime(saved,{credentials:false});
  assert.ok(!['ARK_API_KEY','OPENNOVA_IMAGE_ARK_KEY_FILE','OPENNOVA_IMAGE_REPOSITORY_ROOT'].some(key=>key in local.env));
});

test('only legacy owner recovery gets SSH settings, Ark credentials stay scoped to the cloud provider',()=>{
  const source={ARK_API_KEY:'fixture-cloud-key',OPENNOVA_IMAGE_ARK_KEY_FILE:'fixture-key-file',
    OPENNOVA_SPARK_SSH_HOST:'fixture-spark',SSH_AUTH_SOCK:'/tmp/test-agent'};
  const api=imageRuntimeEnv({spark:true,source}),cloud=imageRuntimeEnv({source});
  assert.equal(api.OPENNOVA_SPARK_API_ONLY,'1');
  assert.ok(!('SSH_AUTH_SOCK' in api)&&!('OPENNOVA_SPARK_SSH_HOST' in api)&&!('ARK_API_KEY' in api));
  const local=imageRuntimeEnv({spark:true,legacySSH:true,source});
  assert.equal(local.SSH_AUTH_SOCK,source.SSH_AUTH_SOCK);assert.equal(local.OPENNOVA_SPARK_SSH_HOST,source.OPENNOVA_SPARK_SSH_HOST);
  assert.ok(!('ARK_API_KEY' in local)&&!('OPENNOVA_IMAGE_ARK_KEY_FILE' in local));
  assert.equal(cloud.ARK_API_KEY,source.ARK_API_KEY);assert.ok(!('SSH_AUTH_SOCK' in cloud));
});

test('older image skill snapshots still pin their original executor; Spark requires the complete new archive',t=>{
  const {root,home}=fixtures(t);
  const bundle=captureBundle(join(root,'skills/image-production'),{root,source:'bundled'});
  for(const key of IMAGE_EXECUTOR_RESOURCES.filter(key=>!LEGACY_IMAGE_EXECUTOR_RESOURCES.includes(key)))bundle.files.delete(key);
  const incomplete=archiveBundle(home,bundle);
  assert.throws(()=>pinImageRuntime(incomplete,{spark:true}),/invalid_image_executor_snapshot/);
  const path='tools/image/tool-definitions.json';
  const defs=JSON.parse(bundle.files.get(path));
  const fields=defs.find(item=>item.function.name==='image_generate').function.parameters.properties;
  fields.provider.enum=['ark'];fields.model.enum=fields.model.enum.filter(value=>value!=='minimax-h3-image');
  bundle.files.set(path,Buffer.from(JSON.stringify(defs)));
  bundle.files.set('tools/image/generation.py',Buffer.from('# Original Ark-only generator\n'));
  const old=archiveBundle(home,bundle);
  assert.equal(pinImageRuntime(old).runtime.skillVersion,old.version);
  assert.throws(()=>pinImageRuntime(old,{spark:true}),/image_snapshot_model_unavailable/);
});

test('the image executor and provider fingerprints both include the frozen shared transport',t=>{
  const {root,archive}=fixtures(t),helper='tools/spark_transport.py';
  const revision=snapshot=>{
    const {python,archiveRoot,env}=pinImageRuntime(snapshot,{spark:true});
    const result=spawnSync(python,['-I','-B','-c',
      'import sys; sys.path.insert(0, sys.argv[1]); from tools.image import generation; print(generation._runtime("spark")["providerRevision"])',archiveRoot],
      {cwd:archiveRoot,env,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim();
  };
  const first=archive(),before=revision(first);
  assert.match(before,/^[a-f0-9]{64}$/);
  const file=join(root,helper);
  writeFileSync(file,readFileSync(file,'utf8')+'\n# Transport-only change\n');
  const second=archive();
  assert.notEqual(second.version,first.version);
  assert.notEqual(revision(second),before);
  assert.equal(revision(first),before);
  rmSync(join(second.archiveRoot,helper));
  assert.throws(()=>pinImageRuntime(second,{spark:true}),/skill_snapshot_changed/);
});

test('old Spark manifests remain self-contained and incomplete or extended executors are rejected',t=>{
  const {root,home}=fixtures(t),helper='tools/spark_transport.py';
  const bundle=captureBundle(join(root,'skills/image-production'),{root,source:'bundled'});
  bundle.files.delete('tools/spark_api.py');
  bundle.files.delete(helper);
  const check=()=>pinImageRuntime(archiveBundle(home,bundle),{spark:true});
  assert.throws(check,/invalid_image_executor_snapshot/);
  bundle.files.set('tools/image/providers/spark_provider.py',Buffer.from('# Embedded SSH implementation\n'));
  assert.throws(check,/invalid_image_executor_snapshot/); // generation.py still imports the helper.
  bundle.files.set('tools/image/generation.py',Buffer.from('# Original provider implementation\n'));
  const old=archiveBundle(home,bundle);
  assert.equal(pinImageRuntime(old,{spark:true}).runtime.skillVersion,old.version);
  assert.equal(readdirSync(join(old.archiveRoot,'tools')).includes('spark_transport.py'),false);
  bundle.files.set(helper,Buffer.from('# Unexpected additional module\n'));
  assert.throws(check,/invalid_image_executor_snapshot/);
  bundle.files.delete(helper);
  bundle.files.set('tools/image/providers/extra.py',Buffer.from('# Unexpected additional provider\n'));
  assert.throws(check,/invalid_image_executor_snapshot/);
  writeFileSync(join(old.archiveRoot,helper),'# Unmanifested helper\n');
  assert.throws(()=>pinImageRuntime(old,{spark:true}),/skill_snapshot_changed/);
});

test('pre-native API snapshots keep the original four profile files for recovery without new dispatch',async t=>{
  const {root,home,archive}=fixtures(t);
  const current=archive();
  assert.equal(pinImageRuntime(current,{spark:true}).native,true);
  const bundle=captureBundle(join(root,'skills/image-production'),{root,source:'bundled'});
  const path='tools/image/generation.py';
  bundle.files.set(path,Buffer.from('from tools import spark_api, spark_transport\n'));
  const previous=archiveBundle(home,bundle);
  assert.equal(previous.resources.filter(item=>item.path.includes('spark_profile/')).length,4);
  const old=pinImageRuntime(previous,{spark:true});
  assert.equal(old.api,true);
  assert.equal(old.native,false);
  assert.equal(old.runtime.skillVersion,previous.version);
  assert.throws(()=>runImageGenerator({tool:'image_generate',arguments:{provider:'spark'}},
    {home,snapshot:previous}),/spark_api_upgrade_required/);
  const options={home,snapshot:previous,recoverOnly:true};
  const stateDir=join(home,'journals'),operationId='pre-upgrade';
  const request={tool:'image_generate',context:{stateDir,operationId,workspace:home},
    arguments:{provider:'spark',mode:'create',model:'minimax-h3-image',size:'2048x2048',
      width:888,height:1184,prompt:'旧图',outputPath:join(home,'result.png')}};
  // The old archive stub cannot run an executor. The bundled reader must
  // stop on a missing journal before doing any remote work or local crop.
  assert.throws(()=>runImageGenerator(request,options),/spark_api_disconnected/);
  mkdirSync(join(home,'credentials'),{mode:0o700,recursive:true});
  writeFileSync(join(home,'credentials','spark-api.json'),JSON.stringify({
    endpoint:'https://fixture.invalid.ts.net:9443',instanceId:'a'.repeat(32),userId:'owner',token:'b'.repeat(64),
  }),{mode:0o600});
  await assert.rejects(runImageGenerator(request,options),/image_operation_state_missing/);
  mkdirSync(join(stateDir,operationId),{recursive:true});
  writeFileSync(join(stateDir,operationId,'operation.json'),JSON.stringify({
    operationId,tool:request.tool,sparkApi:{},stage:'submitting_spark',
    generation:{provider:'spark',status:'uploading',transport:'api'},
  }));
  assert.throws(()=>runImageGenerator(request,options),/image_recovery_not_submitted/);
});
