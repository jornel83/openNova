import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {archiveBundle,captureBundle,SPARK_API_RESOURCE} from '../skills/bundle.mjs';
import {mediaCredentialControl} from '../images/ark-credentials.mjs';
import {sparkApiControl,sparkImageConnection,sparkH3Image} from '../images/spark-api.mjs';
import {readSparkImageMemory} from '../images/spark-memory.mjs';
import {runImageGenerator,pinImageRuntime} from '../images/runner.mjs';
import {installedImagePython} from '../images/runtime.mjs';

const endpoint='https://spark.example.ts.net:9443',token='a'.repeat(64);
const identity={instanceId:'b'.repeat(32),userId:'owner'};
const connection={...identity,endpoint,token};
const info={...identity,version:1,models:['minimax-h3-image'],queued:2,running:1};
const snapshot=home=>archiveBundle(home,captureBundle(join(ROOT,'skills/image-production'),{root:ROOT,source:'bundled'}));
function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-spark-api-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'credentials','spark-api.json'),calls=[];
  const reply=(data=info,statusCode=200)=>(url,options,cb)=>{
    calls.push({url,options});
    const req=new EventEmitter();
    req.end=()=>cb(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{statusCode}));
    return req;
  };
  const call=(verb,body={},request=reply())=>sparkApiControl('/media-credential'+verb,{provider:'spark',...body},home,request);
  const save=()=>call('-save',{endpoint,token});
  return {home,file,calls,call,reply,save};
}

test('Spark connection tests are read only and only public fields reach the workbench',async t=>{
  const f=fixture(t);
  assert.deepEqual(await mediaCredentialControl('/media-credentials',{provider:'spark'},{},f.home),{configured:false,status:'missing'});
  const check=await f.call('-check',{endpoint,token},f.reply({...info,userNote:token}));
  assert.equal(check.check,'ok');
  assert.equal(existsSync(f.file),false);
  assert.equal(JSON.stringify(check).includes(token),false);
  assert.equal(f.calls.length,1);
  const {url,options}=f.calls[0];
  assert.equal(url,endpoint+'/v1/capabilities');
  assert.equal(options.agent,false);
  assert.equal(options.method,'GET');
  assert.equal(options.rejectUnauthorized,true);
  assert.equal(options.headers.Authorization,'Bearer '+token);
  const saved=await f.save();
  assert.equal(saved.configured,true);
  assert.equal(statSync(f.file).mode&0o777,0o600);
  assert.deepEqual(sparkImageConnection(f.home),connection);
  assert.deepEqual(await f.call('s'),{configured:true,endpoint,status:'configured'});
  assert.throws(()=>sparkImageConnection(fixture(t).home),/spark_api_disconnected/);
  await assert.rejects(f.call('-check',{endpoint:'https://other.example.ts.net:9443'}),/invalid_token/);
  assert.equal(f.calls.length,2);
  await f.call('-clear');
  assert.equal(readFileSync(f.file,'utf8').includes(token),false);
  assert.throws(()=>sparkImageConnection(f.home),/spark_api_disconnected/);
});

test('Spark capabilities list only authorized, supported models and require the Veda memory policy',async t=>{
  const f=fixture(t);
  for(const models of [['minimax-h3-veda'],[...info.models,'minimax-h3-veda']]){
    const check=await f.call('-check',{endpoint,token},f.reply({...info,models:[...models,'minimax-h3-spark',token],vedaMemoryGiB:64}));
    assert.deepEqual(check.models,models);
    assert.equal(check.vedaMemoryGiB,64);
    for(const vedaMemoryGiB of [undefined,48,'64'])await assert.rejects(
      f.call('-save',{endpoint,token},f.reply({...info,models,vedaMemoryGiB})),/invalid_response/);
  }
  assert.equal(existsSync(f.file),false);
});

test('Spark rejects insecure destinations, credentials, redirects and spoofed responses',async t=>{
  const f=fixture(t);
  for(const value of ['http://a.b.ts.net:9443','https://a.b.ts.net','https://x.ts.net:9443','https://a.b.ts.net:443',
    endpoint+'@example.com',endpoint+'/path',endpoint+'?a=b',endpoint+'#fragment','https://user@a.b.ts.net:9443',
    'https://a.b.ts.net.test:9443','https://a..ts.net:9443','https://192.0.2.1:9443']){
    await assert.rejects(f.call('-save',{endpoint:value,token}),/invalid_endpoint/);
  }
  await assert.rejects(f.call('-save',{endpoint,token:'invalid'}),/invalid_token/);
  assert.equal(f.calls.length,0);
  for(const [status,reason] of [[302,'unavailable'],[401,'unauthorized'],[403,'forbidden'],[429,'rate_limited']]){
    await assert.rejects(f.call('-save',{endpoint,token},f.reply({error:token},status)),{message:'spark_api_'+reason});
  }
  await assert.rejects(f.call('-save',{endpoint,token},()=>{throw Object.assign(Error(token),{code:'CERT_HAS_EXPIRED'});}),/certificate_error/);
  await assert.rejects(f.call('-save',{endpoint,token},f.reply({...info,models:[]})),/forbidden/);
  await assert.rejects(f.call('-save',{endpoint,token},f.reply({...info,version:9})),/invalid_response/);
  assert.equal(existsSync(f.file),false);
  await f.save();
  await assert.rejects(f.call('-check',{},f.reply({...info,userId:'someone'})),/identity_changed/);
  const racing=f.call('-save',{endpoint,token});
  await f.call('-clear');
  await assert.rejects(racing,/settings_changed/);
  assert.throws(()=>sparkImageConnection(f.home),/disconnected/);
});

test('unsafe Spark profiles block dispatch, never fall back to SSH or redirect credential writes',async t=>{
  const f=fixture(t),other=fixture(t);
  await f.save();
  chmodSync(f.file,0o644);
  assert.throws(()=>sparkImageConnection(f.home),/config_invalid/);
  assert.equal((await f.call('s')).status,'invalid');
  rmSync(join(f.home,'credentials'),{recursive:true});
  symlinkSync(other.home,join(f.home,'credentials'));
  assert.throws(()=>sparkImageConnection(f.home),/config_invalid/);
  await assert.rejects(f.call('-clear'),/save_failed/);
  assert.equal(existsSync(join(other.home,'spark-api.json')),false);
});

test('recast readiness checks the API only and drops unrelated resource data',async t=>{
  const f=fixture(t);
  await f.save();
  const memory={availableKiB:123456789,someAvg10:5.2,fullAvg10:1};
  const params={snapshot:snapshot(f.home),home:f.home};
  assert.deepEqual(await readSparkImageMemory({...params,request:f.reply({...memory,queued:0,debug:token})}),memory);
  assert.equal(f.calls.at(-1).url,endpoint+'/v1/readiness');
  await assert.rejects(readSparkImageMemory({...params,request:f.reply({...memory,fullAvg10:70})}),/memory_unavailable/);
  await f.call('-clear');
  await assert.rejects(readSparkImageMemory({...params,request:f.reply(memory)}),/memory_unavailable/);
  assert.equal(f.calls.length,3);
});

test('SSH archives retain recovery support and cannot be used for a fresh API dispatch',async t=>{
  const f=fixture(t);
  await f.save();
  const bundle=captureBundle(join(ROOT,'skills/image-production'),{root:ROOT,source:'bundled'});
  bundle.files.delete(SPARK_API_RESOURCE);
  assert.throws(()=>pinImageRuntime(archiveBundle(f.home,bundle),{spark:true}),/invalid_image_executor_snapshot/);
  for(const key of ['tools/image/providers/spark_provider.py','tools/image/generation.py']){
    bundle.files.set(key,Buffer.from('from tools import spark_transport\n'));
  }
  const prior=archiveBundle(f.home,bundle);
  assert.equal(pinImageRuntime(prior,{spark:true}).api,false);
  assert.throws(()=>runImageGenerator({tool:'image_generate',arguments:{provider:'spark'}},
    {home:f.home,snapshot:prior}),/spark_api_upgrade_required/);
});

test('real archived Python receives private fd3 on submit and recovery, with no network, credentials in receipts or SSH',async t=>{
  const f=fixture(t);
  await f.save();
  const python=process.env.OPENNOVA_IMAGE_PYTHON||installedImagePython();
  const shim=join(f.home,'python'),wrapper=join(f.home,'wrapper.py');
  writeFileSync(shim,`#!/bin/sh
if [ "$3" = "-c" ]; then exec '${python}' "$@"; fi
exec '${python}' -I -B '${wrapper}' "$@"
`,{mode:0o700});
  writeFileSync(wrapper,`import os,sys,runpy,subprocess,http.client,socket
from pathlib import Path
assert not any(k in os.environ for k in ('SSH_AUTH_SOCK','OPENNOVA_SPARK_SSH_HOST','ARK_API_KEY','HTTPS_PROXY'))
assert 'a'*64 not in repr((os.environ,sys.argv))
def forbidden(*a,**kw):
    Path(__file__).with_name('forbidden').touch()
    raise AssertionError()
subprocess.run=socket.create_connection=forbidden
class Offline:
    def __init__(self,*a,**kw): pass
    def request(self,method,path,body=None,headers=None):
        assert (method,path)==('GET','/v1/capabilities')
        assert headers['Authorization']=='Bearer '+'a'*64
        Path(__file__).with_name('probed').touch()
        raise OSError('offline')
    def close(self): pass
http.client.HTTPSConnection=Offline
sys.argv=sys.argv[3:]
runpy.run_path(sys.argv[0],run_name='__main__')
`);
  const prev=process.env.OPENNOVA_IMAGE_PYTHON;
  t.after(()=>{if(prev===undefined)delete process.env.OPENNOVA_IMAGE_PYTHON;else process.env.OPENNOVA_IMAGE_PYTHON=prev;});
  process.env.OPENNOVA_IMAGE_PYTHON=shim;
  const workspace=join(f.home,'project'),stateDir=join(f.home,'state');
  mkdirSync(workspace);
  const envelope={tool:'image_generate',arguments:{model:'minimax-h3-image',mode:'create',prompt:'a blue cup',outputPath:'cup.png'},
    context:{workspace,stateDir,operationId:'image-test',binding:{projectId:'project',requestId:'request'}}};
  const opts={home:f.home,snapshot:snapshot(f.home)};
  const first=await runImageGenerator(envelope,opts);
  assert.equal(first.status,'pending');
  assert.equal(first.generation.transport,'api');
  assert.equal(first.error.code,'spark_api_unavailable');
  assert.ok(existsSync(join(f.home,'probed')));
  const again=await runImageGenerator(envelope,{...opts,recoverOnly:true});
  assert.equal(again.generation.taskId,first.generation.taskId);
  assert.equal(existsSync(join(f.home,'forbidden')),false);
  assert.equal(readFileSync(join(stateDir,'image-test','operation.json'),'utf8').includes(token),false);
  assert.equal(JSON.stringify([first,again,envelope]).includes(token),false);
  const src=join(workspace,'transparent.png');
  execFileSync(python,['-I','-B','-c',
    'import sys;from PIL import Image;Image.new("RGBA",(120,160),(90,10,245,0)).save(sys.argv[1])',src]);
  const hash=createHash('sha256').update(readFileSync(src)).digest('hex');
  for(const [mode,flag] of [['edit','sparkWhite'],['reference','sparkReference']]){
    const job={tool:envelope.tool,arguments:{...envelope.arguments,mode,provider:'spark',references:[src],
      size:'960x1280',width:960,height:1280,outputPath:mode+'.png'},
      context:{...envelope.context,operationId:mode+'-test',sparkEditFrame:true,sparkSeed:31,[flag]:true,
        expectedReferenceHashes:{[src]:hash}}};
    const result=await runImageGenerator(job,opts);
    assert.equal(result.status,'pending');
    assert.equal(result.error.code,'spark_api_unavailable');
    assert.equal(result.generation.mode,mode);
    assert.equal((await runImageGenerator(job,{...opts,recoverOnly:true})).generation.taskId,result.generation.taskId);
    assert.equal(existsSync(join(f.home,'forbidden')),false);
  }
});

test('H3 rollout grants are bound to the model and current identity, filtered by mode, and never cached',async t=>{
  const f=fixture(t);
  const h3Image={version:1,create:['1536x2048'],edit:['864x1536'],multi:[]};
  const read=data=>sparkH3Image(f.home,{request:f.reply({...info,h3Image,...data})});
  await assert.rejects(read({}),/disconnected/);
  await f.save();
  assert.deepEqual(await read({}),h3Image);
  const frames=data=>sparkH3Image(f.home,{request:f.reply({...info,h3Image,...data}),requireVideo:true});
  await assert.rejects(frames({}),/spark_api_video_not_granted/);
  await assert.rejects(frames({models:['minimax-h3-veda'],vedaMemoryGiB:64}),/spark_api_image_not_granted/);
  assert.deepEqual(await frames({models:[...info.models,'minimax-h3-veda'],vedaMemoryGiB:64}),h3Image);
  await assert.rejects(read({role:'guest'}),/identity_changed/);
  await assert.rejects(read({models:[...info.models,...info.models]}),/invalid_response/);
  await assert.rejects(read({models:[...info.models,null]}),/invalid_response/);
  assert.deepEqual((await f.call('-check',{},f.reply({...info,h3Image}))).h3Image,h3Image);
  const h3ImageNative={version:1,create:['960x1280','864x1536'],edit:['1536x864'],multi:['1280x960']};
  assert.deepEqual(await read({h3ImageNative}),h3ImageNative);
  assert.deepEqual(await read({h3ImageNative,h3Image:null}),h3ImageNative);
  const reference={version:1,sizes:['1536x864','960x1280']};
  assert.deepEqual(await read({h3ImageReference:reference}),h3Image);
  assert.deepEqual(await read({h3ImageNative,h3ImageReference:reference}),
    {...h3ImageNative,reference:['960x1280','1536x864']});
  assert.deepEqual(await read({h3ImageNative,h3ImageReference:{version:1,sizes:[]}}),{...h3ImageNative,reference:[]});
  for(const grant of [null,{},[],{...reference,version:2},{...reference,extra:1},
     {version:1,sizes:['960x1280','960x1280']},{version:1,sizes:['567x800']}]){
    await assert.rejects(read({h3ImageNative,h3ImageReference:grant}),/spark_image_capabilities_unavailable/);
  }
  await assert.rejects(read({h3ImageNative:{...h3ImageNative,reference:reference.sizes}}),/spark_image_capabilities_unavailable/);
  const denied={version:1,create:[],edit:[],multi:[]};
  assert.deepEqual(await read({h3ImageNative:denied}),denied);
  assert.deepEqual((await f.call('-check',{},f.reply({...info,h3Image,h3ImageNative}))).h3Image,h3ImageNative);
  for(const invalid of [null,[],false,'',1,{...denied,version:2},{version:1,create:[]},
    {...denied,token},{...denied,create:['960x1280','960x1280']},{...denied,edit:['888x1184']},
    {...denied,multi:['960X1280']},{...denied,create:'960x1280'}]){
    await assert.rejects(read({h3ImageNative:invalid}),/spark_image_capabilities_unavailable/);
  }
  await assert.rejects(read({h3ImageNative,models:['ace-music-v1-flash']}),/spark_api_image_not_granted/);
  await assert.rejects(read({h3ImageNative,userId:'other'}),/spark_api_identity_changed/);
  assert.deepEqual(await read({}),h3Image);
  for(const invalid of [null,undefined,{...h3Image,edit:['960x1280']},{...h3Image,create:['1024x1024']},{...h3Image,version:2},{version:1,create:[]},{...h3Image,edit:'2048x2048'},
    {...h3Image,multi:[null]},{...h3Image,create:['864x1536']},{...h3Image,create:['888x1184']},
    {...h3Image,edit:['2048x2048','2048x2048']},{...h3Image,token}]){
    await assert.rejects(read({h3Image:invalid}),/spark_image_capabilities_unavailable/);
  }
  await assert.rejects(read({userId:'other'}),/spark_api_identity_changed/);
  await assert.rejects(read({models:['ace-music-v1-flash']}),/spark_api_image_not_granted/);
  const request=(...args)=>{
    writeFileSync(f.file,JSON.stringify({...connection,token:'c'.repeat(64)}));
    return f.reply({...info,h3Image})(...args);
  };
  await assert.rejects(sparkH3Image(f.home,{request}),/spark_api_settings_changed/);
  assert.ok(f.calls.every(c=>c.options.method==='GET'&&c.url===endpoint+'/v1/capabilities'));
});

test('the host never hands independent references to pre-reference archives or SSH-only executors',async t=>{
  const f=fixture(t);
  const current=snapshot(f.home);
  assert.equal(pinImageRuntime(current,{spark:true}).reference,true);
  const envelope={tool:'image_generate',arguments:{model:'minimax-h3-image',provider:'spark',mode:'reference'},
    context:{sparkReference:true,sparkEditFrame:true}};
  assert.throws(()=>runImageGenerator(envelope,{home:f.home,snapshot:current}),/spark_api_disconnected/);
  await f.save();
  const bundle=captureBundle(join(ROOT,'skills/image-production'),{root:ROOT,source:'bundled'});
  bundle.files.set(SPARK_API_RESOURCE,Buffer.from(bundle.files.get(SPARK_API_RESOURCE).toString().replaceAll('h3ImageReference','absent')));
  const prior=archiveBundle(f.home,bundle);
  const {native,reference}=pinImageRuntime(prior,{spark:true});
  assert.equal(native,true);
  assert.equal(reference,false);
  assert.throws(()=>runImageGenerator(envelope,{home:f.home,snapshot:prior}),/spark_api_upgrade_required/);
  assert.throws(()=>runImageGenerator({...envelope,context:{}},{home:f.home,snapshot:current}),/spark_api_upgrade_required/);
  assert.throws(()=>runImageGenerator({...envelope,arguments:{...envelope.arguments,mode:'edit'},context:{sparkWhite:true}},
    {home:f.home,snapshot:prior}),/spark_api_upgrade_required/);
});
