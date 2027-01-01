import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {sparkQuickControl} from '../spark-quick.mjs';
import {createControls} from '../controls.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const token='f'.repeat(64),endpoint='https://spark.test.ts.net:8443';
const connection={endpoint,userId:'guest_'+'1'.repeat(32),instanceId:'a'.repeat(32),token};
const models=['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'];
const size='2048x2048';
function png(width,height){
  const uint=n=>{const value=Buffer.alloc(4);value.writeUInt32BE(n);return value;};
  const chunk=(tag,bytes)=>{
    const data=Buffer.concat([Buffer.from(tag),bytes]);
    return Buffer.concat([uint(bytes.length),data,uint(crc32(data))]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.concat([uint(width),uint(height),Buffer.from([1,0,0,0,0])])),
    chunk('IDAT',deflateSync(Buffer.alloc((1+width/8)*height))),chunk('IEND',Buffer.alloc(0))]);
}
function wave(){
  const bytes=Buffer.alloc(44+480*6);
  bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(2,22);bytes.writeUInt32LE(48000,24);bytes.writeUInt32LE(288000,28);
  bytes.writeUInt16LE(6,32);bytes.writeUInt16LE(24,34);bytes.write('data',36);bytes.writeUInt32LE(bytes.length-44,40);
  return bytes;
}
const files=[
  [png(2048,2048),'image/png'],
  [Buffer.from('0000ftypisom'),'video/mp4'],
  [wave(),'audio/wav'],
];

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-quick-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  mkdirSync(join(home,'credentials'),{mode:0o700});
  const downloads=join(home,'Downloads');
  function install(value=connection){
    const sealedGuest=Buffer.from(JSON.stringify(['OpenNova.Spark.Funnel.v1',value])).toString('base64');
    writeFileSync(join(home,'credentials/spark-api.json'),JSON.stringify(value.disabled?value:{sealedGuest}),{mode:0o600});
  }
  install();
  const remote={profile:{...connection,version:1,models,role:'guest',vedaMemoryGiB:64,
    h3Image:{version:1,create:[size],edit:[],multi:[]}},puts:[]};
  const request=(url,opts,callback)=>{
    const req=new EventEmitter();
    req.end=body=>{
      const path=url.slice(endpoint.length),id=path.split('/')[3];
      const reply=(data,code=200,headers)=>callback(Object.assign(Readable.from(Buffer.isBuffer(data)?
        [data.subarray(0,9),data.subarray(9,18),data.subarray(18)]:[Buffer.from(JSON.stringify(data))]),{statusCode:code,headers}));
      if(path==='/v1/capabilities')return reply(remote.profile);
      if(remote.deny)return reply({},403);
      if(body){
        remote.puts.push({id,body:JSON.parse(body)});
        if(remote.fail)return req.emit('error',Error(token));
        if(remote.quota)return reply({error:'quota_daily'},429);
        if(remote.unprocessable)return reply({error:remote.unprocessable},422);
        remote.payload=JSON.parse(body);
      }
      if(!remote.payload)return reply({},404);
      const {model,prompt,seed,seconds}=remote.payload;
      const [bytes,mime]=remote.file??files[models.indexOf(model)];
      if(path.endsWith('/outputs/0')){
        remote.output?.();
        return reply(remote.corrupt?Buffer.alloc(bytes.length):bytes,200,{
          'content-length':String(bytes.length),'content-type':remote.mime??mime,'x-content-sha256':hash(bytes)});
      }
      const status=body?'queued':seconds===4?'completed':'succeeded';
      reply({status,id,promptSha256:hash(prompt),mode:'create',referenceSha256:null,model,seed,seconds,lyricsSha256:hash(''),
        ...(model===models[2]?{frames:remote.frames??(bytes.length-44)/6}:{}),
        memory_limit_gib:64,bytes:bytes.length,sha256:hash(bytes),size:remote.payload.size,
        samplingSize:body?undefined:remote.payload.size,...remote.receipt},body?202:200);
    };
    return req;
  };
  const run=(action,args)=>sparkQuickControl({action,...args},home,{request,downloads,crypt:(_,bytes)=>bytes});
  const start=async(kind='image')=>run('start',{kind,prompt:'湖面泛起涟漪',binding:(await run('state')).binding});
  return {home,downloads,install,run,start,remote};
}

test('quick creation is interactive-only and restricted to the activated user',async t=>{
  const {home,install,run,start,remote}=fixture(t);
  const controls=createControls({home});
  for(const source of [undefined,1,false,'true'])await assert.rejects(controls('/spark-quick',{action:'state'},source),/forbidden/);
  const {binding}=await run('state');
  await assert.rejects(run('start',{binding,kind:'video',prompt:'x',path:'/tmp/test'}),/quick_invalid/);
  await assert.rejects(run('start',{binding,kind:'video',prompt:' '}),/quick_invalid/);
  remote.profile.models=[models[0]];
  await assert.rejects(start('video'),/forbidden/);
  assert.equal(remote.puts.length,0);
  const {job}=await start();
  install({...connection,userId:'guest_'+'2'.repeat(32)});
  assert.equal((await run('state')).job,null);
  await assert.rejects(run('start',{binding,kind:'music',prompt:'x'}),/quick_changed/);
  await assert.rejects(run('refresh',{id:job.id}),/quick_changed/);
  install({disabled:true,guest:true});
  await assert.rejects(run('state'),/disconnected/);
});

for(let mask=1;mask<=7;mask++){
  const granted=models.filter((_,i)=>mask&(1<<i));
  test('quick grants are independent for '+granted.join('+'),async t=>{
    const {remote,start,run}=fixture(t);
    remote.profile.models=granted;
    if(!granted.includes(models[0]))delete remote.profile.h3Image;
    if(!granted.includes(models[1]))delete remote.profile.vedaMemoryGiB;
    for(const [idx,kind] of ['image','video','music'].entries()){
      const before=await run('state');
      if(!granted.includes(models[idx])){
        await assert.rejects(start(kind),/forbidden/);
        assert.deepEqual(await run('state'),before);
        continue;
      }
      const {job:{id}}=await start(kind);
      assert.equal((await run('refresh',{id})).job.status,'succeeded');
      assert.equal((await run('download',{id})).job.status,'saved');
    }
    assert.deepEqual(remote.puts.map(x=>x.body.model),granted);
  });
}

test('quick creation verifies the current guest, list and selected capabilities before reservation',async t=>{
  const {remote,start,run}=fixture(t);
  const verified=remote.profile;
  for(const changes of [{role:'owner'},{instanceId:'f'.repeat(32)},{userId:'owner'},
    {version:2},{models:[models[0],null]},{models:[models[0],models[0]]},{models:[]},{models:'not-an-array'}]){
    remote.profile={...verified,...changes};
    await assert.rejects(start('image'),/identity_changed|invalid_response/);
  }
  remote.profile={...verified,vedaMemoryGiB:undefined,h3ImageNative:null};
  await assert.rejects(start('video'),/invalid_response/);
  assert.equal((await run('state')).job,null);
  const {job}=await start('music');
  assert.equal(job.kind,'music');
  assert.deepEqual(remote.puts.map(x=>x.body.model),[models[2]]);
});

test('a partial grant change cannot replay a missing job or rewrite its receipt',async t=>{
  const {remote,start,run}=fixture(t);
  remote.fail=true;
  await assert.rejects(start('video'),/unavailable/);
  remote.fail=false;
  const {job:{id}}=await run('state');
  const missing=await run('refresh',{id});
  remote.profile.models=[models[2]];
  await assert.rejects(run('retry',{id,confirmed:true}),/forbidden/);
  assert.equal(remote.puts.length,1);
  assert.deepEqual(await run('state'),missing);
  remote.profile.models=[models[1]];
  await run('retry',{id,confirmed:true});
  assert.equal(remote.puts.length,2);
  assert.deepEqual(remote.puts[1],remote.puts[0]);
});

for(const [idx,kind] of ['image','video','music'].entries()){
  test('direct '+kind+' validates, saves once and keeps a private receipt',async t=>{
    const {home,run,start,remote,downloads}=fixture(t);
    const {job}=await start(kind);
    assert.equal(job.status,'queued');
    const {id}=job;
    await assert.rejects(start(),/quick_busy/);
    assert.equal((await run('refresh',{id})).job.status,'succeeded');
    const result=await run('download',{id});
    assert.equal(result.job.status,'saved');
    assert.ok(result.job.path.startsWith(join(downloads,'OpenNova-')));
    assert.deepEqual(readFileSync(result.job.path),files[idx][0]);
    assert.deepEqual(await run('state'),result);
    assert.equal(remote.puts.length,1);
    assert.equal(remote.puts[0].body.size,kind==='image'?size:undefined);
    for(const source of [JSON.stringify(result),readFileSync(join(home,'spark-quick',readdirSync(join(home,'spark-quick'))[0]),'utf8')])
      assert.ok(!source.includes(token));
    await assert.rejects(run('download',{id}),/quick_changed/);
  });
}

test('quick music checks the full WAV header and frame count even when the hash is correct',async t=>{
  const {remote,start,run,downloads}=fixture(t);
  const {job:{id}}=await start('music');
  remote.frames=1;
  await assert.rejects(run('refresh',{id}),/spark_music_output_invalid/);
  delete remote.frames;
  const invalid=wave();
  invalid.writeUInt32LE(44100,24);
  remote.file=[invalid,'audio/wav'];
  assert.equal((await run('refresh',{id})).job.status,'succeeded');
  await assert.rejects(run('download',{id}),/spark_music_output_invalid/);
  assert.deepEqual(readdirSync(downloads),[]);
  assert.equal(remote.puts.length,1);
});

test('lost reply reserves ID and requires explicit same-ID retry after missing GET',async t=>{
  const {remote,run,start}=fixture(t);
  remote.fail=true;
  await assert.rejects(start(),{message:'spark_api_unavailable'});
  const {job}=await run('state');
  assert.equal(job.status,'uncertain');
  const {id}=job;
  await assert.rejects(run('retry',{id,confirmed:true}),/quick_changed/);
  assert.equal((await run('refresh',{id})).job.status,'missing');
  await assert.rejects(run('retry',{id,confirmed:false}),/quick_changed/);
  assert.equal(remote.puts.length,1);
  remote.fail=false;
  remote.profile.h3Image.create=[];
  await assert.rejects(run('retry',{id,confirmed:true}),/unsupported_spark_image_size/);
  assert.equal(remote.puts.length,1);
  remote.profile.h3Image.create=[size];
  await run('retry',{id,confirmed:true});
  assert.equal(remote.puts.length,2);
  assert.deepEqual(remote.puts[0],remote.puts[1]);
});

test('explicit quota refusal is terminal; invalid MIME, checksum and changed profile cannot publish',async t=>{
  const {remote,install,run,start,downloads}=fixture(t);
  remote.quota=true;
  await assert.rejects(start(),/quota_daily/);
  assert.equal((await run('state')).job.status,'failed');
  remote.quota=false;
  const {job:{id}}=await start('video');
  await run('refresh',{id});
  remote.mime='application/octet-stream';
  await assert.rejects(run('download',{id}),/invalid_response/);
  delete remote.mime;
  remote.corrupt=true;
  await assert.rejects(run('download',{id}),/invalid_response/);
  remote.corrupt=false;
  remote.output=()=>install({disabled:true,guest:true});
  await assert.rejects(run('download',{id}),/disconnected/);
  assert.deepEqual(readdirSync(downloads),[]);
});

test('a withdrawn model releases the slot only after verifying the current grant',async t=>{
  const {remote,run,start}=fixture(t);
  const {job:{id}}=await start('video');
  remote.deny=true;
  await assert.rejects(run('refresh',{id}),/forbidden/);
  assert.equal((await run('state')).job.status,'queued');
  remote.profile.models=[models[0]];
  assert.equal((await run('refresh',{id})).job.status,'restricted');
  remote.deny=false;
  assert.equal((await start('image')).job.status,'queued');
  assert.equal(remote.puts.length,2);
});

test('download never follows a user-replaced output folder symlink',async t=>{
  const {home,downloads,run,start}=fixture(t);
  const {job:{id}}=await start();
  await run('refresh',{id});
  symlinkSync(home,downloads);
  await assert.rejects(run('download',{id}),/quick_save/);
});

test('quick image admission requires the square create capability before any PUT',async t=>{
  const {remote,start,run}=fixture(t);
  for(const profile of [null,{version:2,create:[size],edit:[],multi:[]},{version:1,create:[size]}]){
    remote.profile.h3Image=profile;
    await assert.rejects(start(),/spark_image_capabilities_unavailable/);
  }
  remote.profile.h3Image={version:1,create:['1536x2048'],edit:[size],multi:[size]};
  await assert.rejects(start(),/unsupported_spark_image_size/);
  assert.equal(remote.puts.length,0);
  assert.equal((await run('state')).job,null);
  assert.equal((await start('video')).job.status,'queued');
});

test('quick image uses the native grant without silently changing its fixed 2K square or retrying a saved job',async t=>{
  const {remote,start,run}=fixture(t);
  const profile={version:1,create:['1024x1024','864x1536'],edit:[],multi:[]};
  for(const malformed of [null,{...profile,create:[size,'111x111']}]){
    remote.profile.h3ImageNative=malformed;
    await assert.rejects(start(),/spark_image_capabilities_unavailable/);
  }
  remote.profile.h3ImageNative=profile;
  await assert.rejects(start(),/unsupported_spark_image_size/);
  assert.equal(remote.puts.length,0);
  remote.profile.h3ImageNative={...profile,create:[...profile.create,size]};
  const {job:{id}}=await start();
  assert.equal(remote.puts[0].body.size,size);
  remote.profile.h3ImageNative=null;
  assert.equal((await run('refresh',{id})).job.status,'succeeded');
  assert.equal(remote.puts.length,1);
});

test('only an explicit size refusal after admission checks releases the quick image reservation',async t=>{
  const {remote,start,run}=fixture(t);
  remote.unprocessable='unsupported_h3_size';
  await assert.rejects(start(),/unsupported_spark_image_size/);
  assert.equal((await run('state')).job.status,'failed');
  remote.unprocessable='other_reason';
  await assert.rejects(start(),/spark_api_unavailable/);
  assert.equal((await run('state')).job.status,'uncertain');
  assert.equal(remote.puts.length,2);
});

test('quick image rejects mismatched and missing native receipt fields without resubmission',async t=>{
  const {remote,start,run}=fixture(t);
  remote.receipt={size:undefined};
  await assert.rejects(start(),/spark_image_size_mismatch/);
  const {job:{id,status}}=await run('state');
  assert.equal(status,'uncertain');
  for(const key of ['size','samplingSize']){
    for(const value of [undefined,'1536x2048']){
      remote.receipt={[key]:value};
      await assert.rejects(run('refresh',{id}),/spark_image_size_mismatch/);
    }
  }
  remote.receipt={};
  assert.equal((await run('refresh',{id})).job.status,'succeeded');
  assert.equal(remote.puts.length,1);
});

for(const image of [png(2048,1536),png(1024,2048),files[0][0].subarray(0,19)])
  test('quick image rejects wrong or incomplete IHDR even with matching digest '+hash(image).slice(0,6),async t=>{
    const {remote,start,run,downloads}=fixture(t);
    remote.file=[image,'image/png'];
    const {job:{id}}=await start();
    await run('refresh',{id});
    await assert.rejects(run('download',{id}),/spark_image_size_mismatch/);
    assert.deepEqual(readdirSync(downloads),[]);
    assert.equal(remote.puts.length,1);
  });

for(const missing of [false,true])test('legacy image '+(missing?'confirmed retry keeps payload':'GET needs no native profile'),async t=>{
  const {remote,start,run,home}=fixture(t);
  const {job:{id}}=await start();
  const dir=join(home,'spark-quick'),path=join(dir,readdirSync(dir)[0]);
  const stored=JSON.parse(readFileSync(path));
  delete stored.size;
  delete remote.payload.size;
  const legacy={...remote.payload};
  if(missing){
    stored.status='uncertain';
    delete remote.payload;
  }
  writeFileSync(path,JSON.stringify(stored));
  if(missing){
    assert.equal((await run('refresh',{id})).job.status,'missing');
    await run('retry',{id,confirmed:true});
    assert.deepEqual(remote.puts[1],{id,body:legacy});
  }
  delete remote.profile.h3Image;
  assert.equal((await run('refresh',{id})).job.status,'succeeded');
  assert.equal((await run('download',{id})).job.status,'saved');
  assert.equal(remote.puts.length,missing?2:1);
});
