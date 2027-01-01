import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,realpathSync,renameSync,rmSync,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {Operations} from '../operations.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {createMusicService} from '../projects/music.mjs';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {sparkApiControl} from '../images/spark-api.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const model='ace-music-v1-flash';
const profile={endpoint:'https://spark.test.ts.net:9443',token:'a'.repeat(64),userId:'private',instanceId:'b'.repeat(32)};
const info={models:[model],instanceId:profile.instanceId,userId:profile.userId,version:1,running:0,queued:0};
function wave(){
  const bytes=Buffer.alloc(44+3000*6);
  bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(2,22);bytes.writeUInt32LE(48000,24);bytes.writeUInt32LE(288000,28);
  bytes.writeUInt16LE(6,32);bytes.writeUInt16LE(24,34);bytes.write('data',36);bytes.writeUInt32LE(bytes.length-44,40);
  return bytes;
}
async function fixture(t,{managed=false}={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-music-host-'))),workspace=join(home,'default');
  const directory=join(home,'外部项目'),exports=join(home,'另存目录');
  for(const path of [directory,exports,join(home,'credentials')])mkdirSync(path,{mode:0o700});
  const file=join(home,'credentials','spark-api.json');
  const configure=value=>writeFileSync(file,JSON.stringify(value),{mode:0o600});
  configure(profile);
  const ops=new Operations({home,workspace}),store=new ProjectStore({ops,home,workspace});
  const projects=new ProjectService({store,ops,sessions:{activate:async()=>({sessionId:'test'}),capture:()=>({sessionId:'old'})},
    context:{capture:()=>({kind:'none'}),restore:()=>{}}});
  const projectId=(await projects.action({action:'create',actionId:'create',name:'Music',sceneId:'social',...managed?{}:{directory}})).result.id;
  if(projects.state().projectId!==projectId||projects.state().focus!=='work')
    await projects.action({action:'select',actionId:'select',projectId,revision:projects.state().revision,focus:'work'});
  const expectedProject=projects.state(),root=projects.project().workspace;
  const remote=new Map(),calls=[],audio=wave();
  const settings={};
  const request=(url,options,callback)=>{
    assert.equal(options.agent,false);assert.equal(options.rejectUnauthorized,true);
    assert.equal(options.headers.Authorization,'Bearer '+profile.token);
    assert.ok(url.startsWith(profile.endpoint+'/v1/'));
    const path=url.slice((profile.endpoint+'/v1/').length);
    const req=new EventEmitter();
    req.end=body=>{
      const respond=(status,value,headers={})=>callback(Object.assign(Readable.from([Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value))]),{statusCode:status,headers}));
      calls.push({path,method:options.method,range:options.headers.Range});
      if(path==='capabilities')return respond(settings.auth??200,settings.info??info);
      const id=path.split('/')[1];assert.match(id,/^music_[a-f0-9]{32}$/);
      if(options.method==='PUT'){
        assert.equal(path,'jobs/'+id);assert.equal(remote.has(id),false);
        if(settings.refused)return respond(429,{error:settings.refused});
        const input=JSON.parse(body),{prompt,lyrics,seed,seconds}=input;
        assert.deepEqual(input,{model,prompt,lyrics,seconds,seed});
        const value={id,model,seed,seconds,promptSha256:digest(prompt),lyricsSha256:digest(lyrics),status:'queued'};
        if(!settings.missing)remote.set(id,value);
        if(settings.lost)return req.emit('error',Error(profile.token));
        return respond(202,value);
      }
      if(!remote.has(id))return respond(404,{});
      const value=remote.get(id);
      if(path.endsWith('/outputs/0')){
        const offset=Number(options.headers.Range?.slice(6,-1)??0);
        const headers={'content-type':'audio/wav','content-length':String(audio.length-offset),
          'content-range':'bytes '+offset+'-'+(audio.length-1)+'/'+audio.length,
          'x-content-sha256':digest(audio)};
        const data=audio.subarray(offset,settings.partial?500:audio.length);
        settings.partial=false;
        if(settings.corrupt)data[80]^=1;
        return respond(offset?206:200,data,headers);
      }
      if(settings.failure)return respond(200,{...value,status:'failed',error_code:settings.failure,error:profile.token});
      if(settings.hold)return respond(200,{...value,status:'running',phase:'song'});
      return respond(200,{...value,status:'succeeded',phase:'song',bytes:audio.length,frames:(audio.length-44)/6,
        sha256:digest(audio),...settings.override});
    };
    return req;
  };
  let music,handle;
  const restart=async()=>{
    await music?.close();
    music=createMusicService({home,ops,projects,request,pollMs:12});
    handle=createControls({home,ops,projects,music,pickDirectory:settings.picker??(async()=>({directory:exports}))});
    music.recover();
  };
  await restart();
  t.after(async()=>{await music.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const call=(name,body,interactive=true)=>handle('/'+name,body,interactive);
  const state=()=>music.state({projectId});
  const input=(overrides={})=>({action:'generate',expectedProject,actionId:'start',revision:state().revision,
    prompt:'original test',lyrics:'',seconds:10,seed:0,...overrides});
  const action=body=>call('music-action',body);
  async function wait(status,phase){
    for(let n=0;n<500;n++){
      const v=state().versions[0];
      if(v?.status===status&&(!phase||v.phase===phase))return v;
      await delay(10);
    }
    throw Error(JSON.stringify(state()));
  }
  return {ops,home,root,exports,projectId,expectedProject,projects,settings,audio,request,calls,configure,call,action,state,input,wait,restart};
}

test('music generation is explicit, project scoped and exactly once even if the PUT acknowledgement is lost',async t=>{
  const f=await fixture(t);
  const checked=await sparkApiControl('/media-credential-check',{provider:'spark'},f.home,f.request);
  assert.deepEqual(checked.models,[model]);
  assert.equal(f.calls.length,1);
  assert.equal(JSON.stringify(checked).includes(profile.token),false);
  f.settings.lost=true;
  const input=f.input({lyrics:'雾散开，风吹过窗台'}),[one,two]=await Promise.all([f.action(input),f.action(input)]);
  assert.equal(one.versions[0].id,two.versions[0].id);
  await assert.rejects(f.action({...input,seed:3}),/music_changed/);
  const v=await f.wait('succeeded');
  assert.equal(v.frames,3000);assert.equal(v.sha256,digest(f.audio));
  assert.deepEqual(readFileSync(join(f.root,v.name)),f.audio);
  assert.equal(JSON.stringify(f.state()).includes(profile.endpoint),false);
  assert.equal(JSON.stringify(f.ops.list('music_job')).includes(profile.token),false);
  await f.restart();
  assert.deepEqual((await f.action(input)).versions,[v]);
  assert.equal(f.calls.filter(x=>x.method==='PUT').length,1);
  const deliveries=await f.call('project-deliveries',{projectId:f.projectId});
  assert.equal(deliveries.items.length,1);
  const [item]=deliveries.items;
  assert.equal(item.kind,'audio');assert.equal(item.source.operationId,v.id);assert.equal(item.capabilities.preview,true);
  assert.equal(JSON.stringify(deliveries).includes(input.lyrics),false);
  assert.equal((await f.call('delivery-media',{projectId:f.projectId,id:item.id,version:item.version})).size,f.audio.length);
  const saved=await f.action({action:'save',id:v.id,sha256:v.sha256,expectedProject:f.expectedProject,revision:f.state().revision,actionId:'save'});
  assert.deepEqual(readFileSync(saved.saved.path),f.audio);
  await f.action(f.input({actionId:'another',seed:8}));
  const next=await f.wait('succeeded');
  assert.equal(next.version,2);assert.notEqual(next.name,v.name);assert.equal(f.state().versions.length,2);
  assert.deepEqual(readFileSync(join(f.root,v.name)),f.audio);
});

test('an interrupted download in a managed workspace requests exactly the missing suffix',async t=>{
  const f=await fixture(t,{managed:true});
  f.settings.partial=true;
  await f.action(f.input({seconds:600,seed:2147483647}));
  const v=await f.wait('succeeded');
  assert.deepEqual(f.calls.filter(x=>x.path.endsWith('/0')).map(x=>x.range),[undefined,'bytes=500-']);
  assert.equal(existsSync(join(f.home,'music-downloads',v.id+'.part')),false);
  const args={projectId:f.projectId,id:v.id,sha256:v.sha256};
  assert.equal((await f.call('music-media',args)).contentType,'audio/wav');
  await assert.rejects(f.call('music-media',{...args,projectId:'other'}),/music_changed/);
  writeFileSync(join(f.root,v.name),'x');
  await assert.rejects(f.call('music-media',args),/music_file_changed/);
});

test('a restart follows the original identity only, explicit resume never submits or falls back',async t=>{
  const f=await fixture(t);f.settings.hold=true;
  await f.action(f.input());const v=await f.wait('running','song');
  await assert.rejects(f.action(f.input({actionId:'blocked'})),/music_busy/);
  f.configure({...profile,userId:'other'});
  await f.restart();
  const paused=await f.wait('paused');assert.equal(paused.error,'spark_api_identity_changed');
  const resume=()=>f.action({action:'resume',id:v.id,expectedProject:f.expectedProject,actionId:'resume',revision:f.state().revision});
  await assert.rejects(resume(),/spark_api_identity_changed/);
  f.configure(profile);f.settings.hold=false;
  await resume();
  assert.equal((await f.wait('succeeded')).id,v.id);
  assert.equal(f.calls.filter(x=>x.method==='PUT').length,1);
});

test('music-only guests may generate and recover once after their grant is restored',async t=>{
  const f=await fixture(t),userId='guest_'+'b'.repeat(32);
  f.configure({...profile,userId});
  f.settings.info={...info,userId,role:'guest',expiresAt:Math.floor(Date.now()/1000)+3600,
    quota:{active:1,daily:10,storageMiB:256,uploadMiBPerMinute:60},usage:{daily:0,active:0,storageMiB:0}};
  const checked=await sparkApiControl('/media-credential-check',{provider:'spark'},f.home,f.request);
  assert.match(checked.mediaBinding,/^[a-f0-9]{64}$/);
  f.settings.hold=true;
  await f.action(f.input({mediaBinding:checked.mediaBinding}));
  const v=await f.wait('running','song');
  f.settings.info.models=['minimax-h3-image','minimax-h3-veda'];
  await f.restart();
  assert.equal((await f.wait('paused')).error,'spark_api_music_not_granted');
  f.settings.hold=false;f.settings.info.models=[model];
  await f.action({action:'resume',id:v.id,expectedProject:f.expectedProject,actionId:'resume',revision:f.state().revision});
  assert.equal((await f.wait('succeeded')).id,v.id);
  assert.equal(f.calls.filter(x=>x.method==='PUT').length,1);
});

test('an identity change invalidates a music approval before any remote job exists',async t=>{
  const f=await fixture(t);
  const checked=await sparkApiControl('/media-credential-check',{provider:'spark'},f.home,f.request);
  f.configure({...profile,userId:'other'});
  await assert.rejects(f.action(f.input({mediaBinding:checked.mediaBinding})),/spark_api_settings_changed/);
  assert.equal(f.state().versions.length,0);
  assert.equal(f.calls.filter(x=>x.method==='PUT').length,0);
});

test('unconfirmed handoff performs GET-only recovery even when the server has no matching job',async t=>{
  const f=await fixture(t);Object.assign(f.settings,{missing:true,lost:true});
  await f.action(f.input());
  const v=await f.wait('paused');
  assert.equal(v.error,'spark_submit_unconfirmed');
  await f.action({action:'resume',actionId:'continue',id:v.id,expectedProject:f.expectedProject,revision:f.state().revision});
  await f.wait('paused');
  assert.equal(f.calls.filter(x=>x.method==='PUT').length,1);
});

test('only the selected project and interactive workbench can dispatch bounded music inputs',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.call('music-action',f.input(),false),/music_unavailable/);
  for(const bad of [{seconds:9},{seconds:601},{seconds:10.5},{seed:-1},{seed:2147483648},{prompt:' '},
      {lyrics:'🪻'.repeat(4096)},{path:'/tmp/bad'},{model:'other'},{prompt:'ab\0cd'}]){
    await assert.rejects(f.action(f.input(bad)),/music_invalid/);
  }
  await assert.rejects(f.action(f.input({expectedProject:{...f.expectedProject,revision:0}})),/project_state_changed/);
  f.configure({disabled:true});
  await assert.rejects(f.action(f.input()),/spark_api_disconnected/);
  assert.equal(f.calls.length,0);
  f.configure(profile);f.settings.info={...info,models:['minimax-h3-image']};
  await f.action(f.input());
  assert.equal((await f.wait('failed')).error,'spark_api_music_not_granted');
  assert.equal(f.calls.length,1);
});

for(const [name,settings,expected,status] of [
  ['full queue',{refused:'queue_full'},'spark_api_queue_full','failed'],
  ['daily limit',{refused:'quota_daily'},'spark_api_quota_daily','failed'],
  ['guest duration limit',{refused:'duration_limit'},'spark_api_duration_limit','failed'],
  ['unrecognized limit',{refused:profile.token},'spark_api_rate_limited','failed'],
  ['mismatched guest role',{info:{...info,role:'guest',models:['minimax-h3-image']}},'spark_api_identity_changed','failed'],
  ['preflight rejection',{failure:'spark_music_preflight_failed'},'spark_music_preflight_failed','failed'],
  ['mismatched seed',{override:{seed:885}},'spark_api_invalid_response','paused'],
  ['invalid header',{},'spark_music_output_invalid','paused'],
  ['wrong content hash',{corrupt:true},'spark_music_output_invalid','paused'],
]){
  test(name+' cannot publish a music file or leak an error body',async t=>{
    const f=await fixture(t);Object.assign(f.settings,settings);
    if(name==='invalid header')f.audio[0]=0;
    await f.action(f.input());
    const v=await f.wait(status);
    assert.equal(v.error,expected);assert.equal(v.name,undefined);
    assert.equal(JSON.stringify(v).includes(profile.token),false);
    assert.equal((await f.call('project-deliveries',{projectId:f.projectId})).items.length,0);
  });
}

test('a replaced project directory prevents the old job from publishing to a new one',async t=>{
  const f=await fixture(t);f.settings.hold=true;
  await f.action(f.input());await f.wait('running','song');
  renameSync(f.root,f.root+'.before');symlinkSync(f.home,f.root);
  f.settings.hold=false;
  assert.equal((await f.wait('paused')).error,'music_project_unavailable');
  assert.equal(f.calls.filter(x=>x.path.endsWith('/0')).length,0);
});

test('loopback browser mints session-bound WAV preview URLs, supports byte ranges and rejects changed files',async t=>{
  const f=await fixture(t);
  const server=createBridge({token:'private-api',web:{assets:f.home},handle:(path,body,interactive)=>f.call(path.slice(1),body,interactive===true)});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const headers={Origin:origin,'Content-Type':'application/json','X-OpenNova-Web':'1'};
  const post=(name,body)=>fetch(origin+'/web/'+name,{method:'POST',headers,body:JSON.stringify(body)});
  const session=await post('session',{});
  headers.Cookie=session.headers.get('set-cookie').split(';')[0];
  headers['X-OpenNova-CSRF']=(await session.json()).csrf;
  assert.equal((await post('api/music-action',f.input())).status,200);
  const v=await f.wait('succeeded');
  const {url}=await (await post('api/music-media',{id:v.id,sha256:v.sha256,projectId:f.projectId})).json();
  assert.match(url,/^\/web\/media\/[a-f0-9]{64}$/);
  assert.equal((await fetch(origin+url)).status,401);
  const read=()=>fetch(origin+url,{headers:{Cookie:headers.Cookie,Range:'bytes=8-11'}});
  const partial=await read();assert.equal(partial.status,206);assert.equal(await partial.text(),'WAVE');
  writeFileSync(join(f.root,v.name),'changed');
  assert.equal((await read()).status,409);
});

test('saving a WAV requires the chosen destination and never replaces an existing file',async t=>{
  const f=await fixture(t);
  await f.action(f.input());
  const v=await f.wait('succeeded');
  const input={action:'save',id:v.id,sha256:v.sha256,expectedProject:f.expectedProject,revision:f.state().revision};
  await assert.rejects(f.action({...input,actionId:'path',path:f.home}),/music_invalid/);
  const target=join(f.exports,v.name);
  writeFileSync(target,'existing');
  await assert.rejects(f.action({...input,actionId:'occupied'}),/music_save_failed/);
  assert.equal(readFileSync(target,'utf8'),'existing');
  let count=0;
  f.settings.picker=async()=>{count++;return {cancelled:true};};
  await f.restart();
  for(let attempt=0;attempt<2;attempt++)assert.equal((await f.action({...input,actionId:'cancel'})).cancelled,true);
  assert.equal(count,1);
});

test('a terminal capability error during recovery does not expose another profile or submit again',async t=>{
  const f=await fixture(t);f.settings.hold=true;
  await f.action(f.input());await f.wait('running','song');
  f.settings.auth=401;
  await f.restart();
  const paused=await f.wait('paused');
  assert.equal(paused.error,'spark_api_unauthorized');
  assert.equal(f.calls.filter(x=>x.method==='PUT').length,1);
  assert.equal(JSON.stringify(f.state()).includes(profile.token),false);
});
