import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {archiveBundle,captureBundle} from '../skills/bundle.mjs';
import {createSocialImageRunner} from '../images/social-image-runner.mjs';
import {socialSizes} from '../images/social-image-spec.mjs';
import {legacyImagePython} from '../images/runtime.mjs';
import {runImageGenerator} from '../images/runner.mjs';
import {sparkImageModel} from '../images/providers.mjs';

const python=legacyImagePython();
const local={skip:existsSync(python)?false:'需要本地图片运行环境',timeout:60000};
const sha=value=>createHash('sha256').update(value).digest('hex');
const taskId='h3-image-'+'a'.repeat(32);
function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-social-image-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const directory=join(home,'项目目录');
  mkdirSync(directory);
  const project={id:'social-project',sceneId:'social',workspace:directory};
  const projects={store:{active:id=>id===project.id?project:null},availability:()=>'available'};
  const deps={home,projects,pollMs:1};
  const input={project,directory,requestId:'social-round',operationId:'social-candidate-1',
    prompt:'做一张旅行封面，标题写「秋日来信」',refs:[],size:'2048x2048',width:2048,height:2048,outputPath:'图片创作-1.png'};
  const execute=(runner,options)=>createSocialImageRunner({...deps,runner,...options});
  return {deps,input,execute,home,directory,project};
}
function pending({tool,arguments:args,context}){
  return {tool,status:'pending',operationId:context.operationId,binding:context.binding,
    generation:{status:'running',mode:args.mode,provider:'spark',model:sparkImageModel,size:args.size,
      remoteCalls:1,taskId,...(context.sparkSeed?{seed:context.sparkSeed}:{})}};
}
const recoveryOnly={definitive:false,canRecover:true};
const retryable={definitive:true,canRecover:false};

test('a stopped or ambiguous candidate can only follow its own receipt',async t=>{
  const {input,execute}=fixture(t);
  const events=[],calls=[];
  const run=execute(async(envelope,options)=>{
    calls.push(options.recoverOnly);
    assert.equal(options.snapshot.version,'bundled');
    assert.equal(envelope.arguments.prompt,input.prompt);
    assert.deepEqual(envelope.arguments.references,[]);
    assert.equal(envelope.arguments.mode,'create');
    assert.equal(envelope.context.sparkEditFrame,undefined);
    assert.equal(envelope.context.sparkSeed,undefined);
    if(calls.length===3)throw Error('image_executor_interrupted');
    return pending(envelope);
  },{getRuntime:version=>({version})});
  await assert.rejects(run({...input,skillVersion:'bundled',onProgress:event=>events.push(event)}),
    {code:'image_executor_interrupted',taskId,...recoveryOnly});
  assert.deepEqual(calls,[false,true,true]);
  assert.deepEqual(events,[{status:'running',taskId,phase:'running'}]);
  await assert.rejects(execute(async(e,o)=>{
    assert.equal(o.recoverOnly,true);
    return pending(e);
  })({...input,taskId:'h3-image-'+'b'.repeat(32)}),{code:'invalid_image_executor_receipt',...recoveryOnly});
  await assert.rejects(execute(async(e,o)=>{
    assert.equal(o.recoverOnly,true);
    throw Error('image_operation_state_missing');
  })({...input,recoverOnly:true}),{code:'image_operation_state_missing',...recoveryOnly});
  const controller=new AbortController();
  const stop=execute(async e=>pending(e));
  await assert.rejects(stop({...input,signal:controller.signal,onProgress:()=>controller.abort()}),
    {code:'image_executor_interrupted',taskId,...recoveryOnly});
});

test('rejects untrusted input, cross-project files, symlinks and unsupported sizes before dispatch',async t=>{
  const {input,directory,execute,home}=fixture(t);
  let dispatched=0;
  const run=execute(async()=>{dispatched++;});
  const ref={path:'ref.png',sha256:sha('first')};
  writeFileSync(join(directory,ref.path),'first');
  symlinkSync(join(directory,ref.path),join(directory,'link.png'));
  symlinkSync(home,join(directory,'outside'));
  for(const invalid of [
    {prompt:' '},{prompt:'x\0y'},{seed:42},{size:'864x1536'},{width:2049},{height:0},
    {refs:[ref]},{refs:[ref],seed:0},{refs:[ref],seed:2147483645},{refs:Array(5).fill(ref),seed:21},
    {refs:[{...ref,projectId:'other'}],seed:21},{refs:[{...ref,sha256:sha('changed')}],seed:21},
    {refs:[{...ref,path:'link.png'}],seed:21},{refs:[ref],seed:21,size:'864x1536',height:2048},
    {outputPath:'../test.png'},{outputPath:'outside/test.png'},{outputPath:ref.path},
    {project:{...input.project,sceneId:'film'}},{assertCurrent:()=>false}
  ])await assert.rejects(run({...input,...invalid}),retryable);
  assert.equal(dispatched,0);
});

test('identity and permission checks apply across awaits, including between polls',async t=>{
  const {input,directory,execute}=fixture(t);
  let permitted=true,calls=0;
  const run=execute(async e=>{calls++;return pending(e);});
  await assert.rejects(run({...input,assertCurrent:()=>permitted,onProgress:()=>{permitted=false;}}),
    {code:'project_directory_unavailable',...recoveryOnly});
  await assert.rejects(run({...input,onProgress:()=>{renameSync(directory,directory+'-old');mkdirSync(directory);}}),
    {code:'project_directory_unavailable',...recoveryOnly});
  assert.equal(calls,2);
});

test('only proven non-admission or provider failure permits explicit new generation',async t=>{
  const {input,execute}=fixture(t);
  for(const [status,remote,code,allowed] of [
    ['failed','not_submitted','spark_api_quota_daily',true],
    ['failed','failed','spark_image_gpu_reserved',true],
    ['cancelled','cancelled','media_cancelled',true],
    ['failed','succeeded','media_export_failed',false],
    ['failed','submitted','image_generation_io_error',false],
    ['unknown','submitted','spark_image_submit_unconfirmed',false],
    ['pending','queued','spark_api_unauthorized',false],
    ...['spark_api_unavailable','spark_image_download_timeout','spark_image_connect_timeout',
      'spark_image_network_interrupted','spark_image_service_unavailable'].map(code=>['pending','downloading',code,false])
  ]){
    const calls=[];
    const run=execute(async(e,o)=>{
      calls.push(o.recoverOnly);
      const r=pending(e);
      r.status=status;r.generation.status=remote;r.error={code};
      if(remote==='not_submitted')r.generation.remoteCalls=0;
      return r;
    });
    await assert.rejects(run(input),{code,taskId,...(allowed?retryable:recoveryOnly)});
    assert.deepEqual(calls,remote==='downloading'?[false,true,true]:[false]);
  }
  await assert.rejects(execute(async()=>{throw Error('image_recovery_not_submitted');})({...input,recoverOnly:true}),
    {code:'image_recovery_not_submitted',...retryable});
  await assert.rejects(execute(async()=>{throw Error('image_runtime_incompatible');})(input),
    {code:'image_runtime_incompatible',message:'image_runtime_incompatible',...retryable});
  await assert.rejects(execute(async e=>pending(e),{timeoutMs:0})(input),
    {code:'spark_image_pending',taskId,...recoveryOnly});
});

test('rejects a stale binding, wrong seed, series receipt, or unverified output',async t=>{
  const {input,execute,directory}=fixture(t);
  const path='local.png',file=join(directory,path),bytes=Buffer.from('input');
  writeFileSync(file,bytes);
  for(const patch of [r=>r.binding={...r.binding,projectId:'other'},r=>r.operationId='other',
    r=>r.generation.mode='create',r=>r.generation.seed++,r=>r.generation.seriesCount=2,
    r=>r.generation.provider='other',r=>r.generation.remoteCalls=2,
    r=>r.generation.taskId='unknown',r=>{r.status='completed';r.generation.status='succeeded';}]){
    const run=execute(async e=>{const r=pending(e);patch(r);return r;});
    await assert.rejects(run({...input,refs:[{path,sha256:sha(bytes)}],seed:44}),
      {code:'invalid_image_executor_receipt',...recoveryOnly});
  }
});

// Run the real local worker and its transaction journals. Only the provider
// transport is replaced. No account, SSH process or socket is accessible.
const offlineWorker=String.raw`
import hashlib, io, json, os, socket, subprocess, sys
from pathlib import Path
from PIL import Image, ImageDraw
def forbidden(*a, **k):
    raise AssertionError("offline only")
socket.socket.connect = socket.socket.connect_ex = socket.create_connection = forbidden
subprocess.Popen = forbidden
assert sys.argv[1:3] == ['-I', '-B']
root = Path(sys.argv[3]).resolve().parents[2]
home = Path(__file__).parent
sys.path.insert(0, str(root))
from tools.image import tool
from tools.image.providers import spark_provider as spark
spark._ssh = forbidden
spark.host = lambda: 'offline-spark'
def sha(data):
    return hashlib.sha256(data).hexdigest()
from tools import spark_api
assert os.environ['OPENNOVA_SPARK_API_ONLY']=='1' and os.environ['OPENNOVA_SPARK_API_FD']=='3'
assert not any(key in os.environ for key in ('SSH_AUTH_SOCK','OPENNOVA_SPARK_SSH_HOST','ARK_API_KEY'))
class OfflineClient(spark_api.Client):
    def _json(self,method,path,**options):
        assert (method,path)==('GET','capabilities')
        user=(home/'account').read_text() if (home/'account').exists() else 'owner'
        return dict(self.binding,role='owner',userId=user,models=['minimax-h3-image'],
            h3ImageNative=dict(version=1,**{mode:sorted(values) for mode,values in spark.H3_SIZES.items()}))
    def upload(self,digest,data):
        assert sha(data)==digest
        (home/digest).write_bytes(data)
    def submit(self,task_id,payload):
        mode=payload['mode']
        prompt=payload['prompt']
        seed=payload.get('seed')
        refs=payload['references']
        size=payload['size']
        w,h=map(int,size.split('x'))
        assert size in spark.H3_SIZES['multi' if len(refs)>1 else mode]
        if mode=='create':
            assert not refs and seed is None
        else:
            assert refs and seed
            with Image.open(home/refs[0]) as im:
                assert im.size==spark.EDIT_INPUT_SIZES[size]
                assert im.getpixel((0,0))==(0,40,160)
        image=Image.new('RGB',(w,h),(0,40,160))
        draw=ImageDraw.Draw(image)
        side=min(w,h)//4
        x,y=(w-side)//2,(h-side)//2
        draw.rectangle((x,y,x+side-1,y+side-1),fill=(255,180,10))
        for a,b,c in [(w-16,0,'red'),(0,h-16,'green'),(w-16,h-16,'yellow')]:
            draw.rectangle((a,b,a+15,b+15),fill=c)
        target=home/(task_id+'.png')
        image.save(target)
        data=target.read_bytes()
        receipt=dict(id=task_id,mode=mode,status='succeeded',promptSha256=sha(prompt.encode()),
            referenceSha256=refs[0] if refs else None,additionalReferenceSha256=refs[1:],
            size=size,samplingSize=size,bytes=len(data),sha256=sha(data))
        if seed is not None:
            receipt['seed']=seed
        with (home/'submitted.jsonl').open('a') as log:
            print(json.dumps([task_id,mode,prompt,seed,len(refs[1:]),size]),file=log)
        (home/(task_id+'.json')).write_text(json.dumps(receipt))
        if (home/'account').exists():
            raise spark_api.ApiError('spark_api_unavailable')
        return dict(receipt,status='queued') if '等待' in prompt else receipt
    def status(self,task_id):
        return json.loads((home/(task_id+'.json')).read_text())
    def download(self,task_id,index,dest,expected):
        assert index==0
        dest.write_bytes((home/(task_id+'.png')).read_bytes())
spark_api.Client=OfflineClient
sys.argv=sys.argv[3:]
raise SystemExit(tool.main())
`;
function offline(t,home){
  const old=process.env.OPENNOVA_IMAGE_PYTHON,py=join(home,'offline.py'),shim=join(home,'python-offline');
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  const snapshot=archiveBundle(home,captureBundle(join(ROOT,'skills/image-production'),{root:ROOT,source:'bundled'}));
  mkdirSync(join(home,'credentials'),{mode:0o700});
  writeFileSync(join(home,'credentials','spark-api.json'),JSON.stringify({userId:'owner',instanceId:'a'.repeat(32),
    endpoint:'https://images.example.ts.net:9443',token:'b'.repeat(64)}),{mode:0o600});
  writeFileSync(py,offlineWorker);
  writeFileSync(shim,'#!/bin/sh\nif [ "$3" = "-c" ]; then exec '+quote(python)+' "$@"; fi\nexec '+
    quote(python)+' -I -B '+quote(py)+' "$@"\n',{mode:0o700});
  process.env.OPENNOVA_IMAGE_PYTHON=shim;
  t.after(()=>{if(old===undefined)delete process.env.OPENNOVA_IMAGE_PYTHON;else process.env.OPENNOVA_IMAGE_PYTHON=old;});
  const submissions=()=>readFileSync(join(home,'submitted.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
  const worker=(e,o)=>{
    assert.equal(process.env.OPENNOVA_IMAGE_PYTHON,shim);
    assert.equal(o.home,home);
    return runImageGenerator(e,{...o,snapshot});
  };
  return {worker,submissions};
}
function checkPixels(path,width,height){
  const data=JSON.parse(execFileSync(python,['-I','-B','-c',`
import json,sys
from PIL import Image
with Image.open(sys.argv[1]) as im:
    w,h=im.size
    assert [im.getpixel(p)[:3] for p in ((w-1,0),(0,h-1),(w-1,h-1))]==[(255,0,0),(0,128,0),(255,255,0)]
    row=im.crop((0,h//2,w,h//2+1)).getchannel('R')
    col=im.crop((w//2,0,w//2+1,h)).getchannel('R')
    print(json.dumps([w,h,list(im.getpixel((0,0)))[:3],sum(v>=128 for v in row.get_flattened_data()),sum(v>=128 for v in col.get_flattened_data())]))
`,path],{encoding:'utf8'}));
  assert.deepEqual(data.slice(0,3),[width,height,[0,40,160]]);
  assert.ok(data[3]>10&&Math.abs(data[3]-data[4])<=2,'center square must keep its aspect ratio');
}

test('all ten native creation canvases preserve all four source corners and recover without export or resubmission',local,async t=>{
  const {input,home,execute}=fixture(t);
  const {worker,submissions}=offline(t,home);
  const calls=[];
  const run=execute((e,o)=>{calls.push([e.tool,o.recoverOnly]);return worker(e,o);});
  const tasks=new Set();
  let index=0;
  for(const [ratio,sizes] of Object.entries(socialSizes))for(const [width,height] of sizes){
    const request={...input,size:width+'x'+height,width,height,prompt:input.prompt+'，构图 '+(++index),operationId:'create-'+index,
      outputPath:'图片创作-'+index+'.png'};
    const result=await run(request);
    const {artifact,file}=result;
    assert.equal(result.generation.status,'succeeded');
    assert.equal(result.format,'png');
    assert.equal(result.taskId,result.generation.taskId);
    assert.equal(result.path,request.outputPath);
    assert.equal(result.name,request.outputPath);
    assert.equal(result.file.sha256,result.sha256);
    assert.equal(result.bytes,readFileSync(file.path).length);
    assert.equal(result.sha256,sha(readFileSync(artifact.path)));
    assert.deepEqual([result.width,result.height],[width,height]);
    assert.equal(artifact.path,file.path);
    assert.equal(file.imageOperationId,request.operationId);
    tasks.add(result.taskId);
    checkPixels(artifact.path,width,height);
    assert.equal(result.generation.samplingSize,request.size);
    if(ratio==='3:4'){
      // Simulate a crash after publication but before the caller registers it.
      const recovered=await execute(worker)({...request,taskId:result.taskId,recoverOnly:true});
      assert.equal(recovered.sha256,result.sha256);
      assert.equal(recovered.taskId,result.taskId);
    }
  }
  assert.equal(tasks.size,10);
  assert.equal(submissions().length,10);
  assert.equal(calls.filter(([tool])=>tool==='media_export').length,0);
  assert.ok(submissions().every(([,mode,,seed,additional])=>mode==='create'&&seed===null&&!additional));
});

test('3:4 edited and multi-reference native outputs preserve original framing through the Python bridge',local,async t=>{
  const {input,home,execute,directory}=fixture(t);
  const {worker,submissions}=offline(t,home);
  const refs=[];
  for(const [width,height] of [[888,1184],[3000,1500]]){
    const path='测试图-'+width+'.png';
    const bytes=execFileSync(python,['-I','-B','-c',
      "import sys;from PIL import Image;Image.new('RGB',tuple(map(int,sys.argv[1:])),(0,40,160)).save(sys.stdout.buffer,'PNG')",
      String(width),String(height)]);
    writeFileSync(join(directory,path),bytes);
    refs.push({path,sha256:sha(bytes)});
    for(const [w,h] of socialSizes['3:4']){
      const request={...input,refs:[...refs],size:w+'x'+h,width:w,height:h,
        operationId:'edit-'+width+'-'+w,outputPath:'结果-'+width+'-'+w+'.png',seed:width};
      const result=await execute(worker)(request);
      assert.equal(result.generation.samplingSize,request.size);
      assert.deepEqual(result.inputs.map(f=>f.sha256),refs.map(f=>f.sha256));
      checkPixels(result.file.path,w,h);
    }
  }
  assert.deepEqual(submissions().map(([,mode,,,additional,size])=>[mode,additional,size]),
    [['edit',0,'1536x2048'],['edit',0,'960x1280'],['edit',1,'1536x2048'],['edit',1,'960x1280']]);
});

test('offline edit freezes ordered inputs, keeps independent seeds, and recovers after deleting originals',local,async t=>{
  const {input,home,execute,directory}=fixture(t);
  const {worker,submissions}=offline(t,home);
  const run=execute(worker);
  const first=await run({...input,size:'1152x2048',width:1152,height:2048});
  const refs=[first];
  for(let i=1;i<=3;i++){
    const path='素材-'+i+'.png';
    const bytes=execFileSync(python,['-I','-B','-c',
      "import sys;from PIL import Image;Image.new('RGB',(48,32),(int(sys.argv[1]),66,100)).save(sys.stdout.buffer,'PNG')",String(i)]);
    writeFileSync(join(directory,path),bytes);
    refs.push({path,sha256:sha(bytes)});
  }
  const edit={...input,size:'1152x2048',refs,operationId:'edit-1',outputPath:'编辑1.png',seed:123,width:1152,height:2048};
  const second=await run(edit);
  checkPixels(second.file.path,1152,2048);
  assert.equal(second.generation.seed,123);
  assert.deepEqual(second.inputs.map(f=>f.sha256),refs.map(f=>f.sha256));
  const next={...edit,refs:[first],operationId:'edit-2',outputPath:'编辑2.png',seed:124,prompt:'等待春天',
    size:'864x1536',width:864,height:1536};
  let saved;
  const stop=new AbortController();
  await assert.rejects(run({...next,signal:stop.signal,onProgress:progress=>{
    if(progress.phase==='queued'){saved=progress.taskId;stop.abort();}
  }}),{code:'image_executor_interrupted',...recoveryOnly});
  assert.ok(saved);
  rmSync(first.file.path);
  const third=await execute(worker)({...next,taskId:saved,recoverOnly:true});
  assert.equal(third.taskId,saved);
  assert.equal(third.generation.seed,124);
  checkPixels(third.file.path,864,1536);
  assert.deepEqual(submissions().map(([,mode,,seed,count])=>[mode,seed,count]),
    [['create',null,0],['edit',123,3],['edit',124,0]]);
  await assert.rejects(run({...next,recoverOnly:true,taskId:saved,seed:125}),
    {code:'operation_id_conflict',...recoveryOnly});
  assert.equal(submissions().length,3);
});

test('no local crop or padding on mismatched deliveries, including edits',async t=>{
  const {input,execute,directory}=fixture(t);
  const run=execute(()=>assert.fail('no dispatch'));
  const ref={path:'test.png',sha256:sha('input')};
  writeFileSync(join(directory,ref.path),'input');
  for(const request of [{width:2048,height:871},{width:888,height:1184},
    {size:'1536x2048',width:1535,height:2048},{refs:[ref],seed:11,width:888,height:1184}]){
    await assert.rejects(run({...input,...request}),{code:'unsupported_spark_image_size',...retryable});
  }
});

test('a legacy non-square creation only resumes its existing square source, without a new crop',async t=>{
  const {input,execute,directory}=fixture(t);
  const original=join(directory,'.social-native-'+input.operationId+'.png');
  const marker=Buffer.from('old source');
  writeFileSync(original,marker);
  let calls=0;
  const result=await execute(async(e,o)=>{
    calls++;
    assert.equal(o.recoverOnly,true);
    assert.equal(e.tool,'image_generate');
    assert.equal(e.arguments.outputPath,original);
    assert.equal(e.arguments.width,undefined);
    const r=pending(e);
    r.generation.status='succeeded';
    return {...r,status:'completed',fileValidation:{status:'passed'},artifact:{width:2048,height:2048,
      path:original,format:'png',sha256:sha(marker),bytes:marker.length}};
  })({...input,width:888,height:1184,taskId,nativeVersion:0,recoverOnly:true});
  assert.equal(result.file.path,original);
  assert.deepEqual([result.width,result.height],[2048,2048]);
  assert.equal(calls,1);
  assert.equal(existsSync(join(directory,input.outputPath)),false);
});

test('new receipts require matching output and sampling evidence, never start a second job',async t=>{
  const {input,execute}=fixture(t);
  let calls=0;
  for(const evidence of [{},{size:'864x1536'},{samplingSize:'1536x2048'},{samplingSize:'2048x2048',sourceArtifact:{width:888,height:1184}}]){
    await assert.rejects(execute(async e=>{
      calls++;
      const r=pending(e);
      Object.assign(r.generation,{status:'succeeded'},evidence);
      return {...r,status:'completed'};
    })(input),{code:'spark_image_size_mismatch',taskId,...recoveryOnly});
  }
  assert.equal(calls,4);
});

test('a lost API submit reply survives process restart and does not follow a different account',local,async t=>{
  const {input,home,execute}=fixture(t);
  const {worker,submissions}=offline(t,home);
  const account=join(home,'account');
  writeFileSync(account,'owner');
  const stop=new AbortController();
  let saved;
  await assert.rejects(execute(worker)({...input,signal:stop.signal,onProgress:progress=>{
    saved=progress.taskId;
    stop.abort();
  }}),{code:'image_executor_interrupted',...recoveryOnly});
  assert.ok(saved);
  const resume={...input,taskId:saved,recoverOnly:true};
  writeFileSync(account,'other');
  await assert.rejects(execute(worker)(resume),{code:'spark_api_identity_changed',...recoveryOnly});
  writeFileSync(account,'owner');
  const result=await execute(worker)(resume);
  assert.equal(result.taskId,saved);
  assert.equal(result.generation.transport,'api');
  assert.equal(submissions().length,1);
});
