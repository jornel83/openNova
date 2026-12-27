import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sparkQuickControl} from '../spark-quick.mjs';
import {createControls} from '../controls.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const token='f'.repeat(64),endpoint='https://spark.test.ts.net:8443';
const connection={endpoint,userId:'guest_'+'1'.repeat(32),instanceId:'a'.repeat(32),token};
const models=['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'];
const files=[
  [Buffer.from('89504e470d0a1a0a0000000d','hex'),'image/png'],
  [Buffer.from('0000ftypisom'),'video/mp4'],
  [Buffer.from('RIFF0000WAVE'),'audio/wav'],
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
  const remote={profile:{...connection,models,role:'guest'},puts:[]};
  const request=(url,opts,callback)=>{
    const req=new EventEmitter();
    req.end=body=>{
      const path=url.slice(endpoint.length),id=path.split('/')[3];
      const reply=(data,code=200,headers)=>callback(Object.assign(Readable.from([Buffer.isBuffer(data)?data:
        Buffer.from(JSON.stringify(data))]),{statusCode:code,headers}));
      if(path==='/v1/capabilities')return reply(remote.profile);
      if(remote.deny)return reply({},403);
      if(body){
        remote.puts.push({id,body:JSON.parse(body)});
        if(remote.fail)return req.emit('error',Error(token));
        if(remote.quota)return reply({error:'quota_daily'},429);
        remote.payload=JSON.parse(body);
      }
      if(!remote.payload)return reply({},404);
      const {model,prompt,seed,seconds}=remote.payload;
      const [bytes,mime]=files[models.indexOf(model)];
      if(path.endsWith('/outputs/0')){
        remote.output?.();
        return reply(remote.corrupt?Buffer.alloc(bytes.length):bytes,200,{
          'content-length':String(bytes.length),'content-type':remote.mime??mime,'x-content-sha256':hash(bytes)});
      }
      const status=body?'queued':seconds===4?'completed':'succeeded';
      reply({status,id,promptSha256:hash(prompt),mode:'create',referenceSha256:null,model,seed,seconds,lyricsSha256:hash(''),
        memory_limit_gib:64,bytes:bytes.length,sha256:hash(bytes)},body?202:200);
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
    for(const source of [JSON.stringify(result),readFileSync(join(home,'spark-quick',readdirSync(join(home,'spark-quick'))[0]),'utf8')])
      assert.ok(!source.includes(token));
    await assert.rejects(run('download',{id}),/quick_changed/);
  });
}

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
