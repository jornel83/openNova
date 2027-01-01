/** Separate process for both startup proxy flags and runtime proxy changes. */
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import {imageRuntimeEnv} from '../../images/runtime.mjs';
import {exchangeSpark,sparkH3Image} from '../../images/spark-api.mjs';
import {musicProfile,musicTransport} from '../../projects/music-spark.mjs';
import {createVideoTransport} from '../../skills/video.mjs';

const [port,proxy]=process.argv.slice(2);
assert.ok(Number(port)>0&&/^http:\/\/127\.0\.0\.1:\d+$/.test(proxy));
const home=mkdtempSync(join(tmpdir(),'profile-')),host='spark.example.ts.net';
const owner={endpoint:'https://'+host+':9443',userId:'owner',instanceId:'b'.repeat(32),token:'a'.repeat(64)};
const guest={endpoint:'https://'+host+':8443',userId:'guest_'+'d'.repeat(32),instanceId:owner.instanceId,token:'c'.repeat(64)};

// Route only the final TCP hop. Preserve Node's real agent choice, TLS hostname
// verification and HTTP headers. No DNS lookup or off-machine traffic is allowed.
const connect=Socket.prototype.connect;
Socket.prototype.connect=function(...args){
  const options=Array.isArray(args[0])?args[0][0]:args[0];
  if([host,'wrong.example.ts.net'].includes(options.host)&&[8443,9443].includes(Number(options.port))){
    options.host='127.0.0.1';
    options.port=Number(port);
  }else{
    assert.equal(options.host,'127.0.0.1');
    assert.equal(String(options.port),new URL(proxy).port);
  }
  return connect.apply(this,args);
};

mkdirSync(join(home,'credentials'),{mode:0o700});
writeFileSync(join(home,'credentials/spark-api.json'),JSON.stringify(owner),{mode:0o600});
const control=()=>new Promise((resolve,reject)=>{
  https.get(owner.endpoint+'/control',res=>{res.resume();resolve(res.statusCode);}).on('error',reject);
});
const check=async()=>assert.deepEqual((await sparkH3Image(home,{requireVideo:true})).create,['1024x1024']);
let restore;
if(!process.env.NODE_USE_ENV_PROXY){
  Object.assign(process.env,{http_proxy:proxy,https_proxy:proxy,no_proxy:'localhost'});
  restore=http.setGlobalProxyFromEnv();
}
assert.notEqual(await control().catch(()=>null),200);
await check();
const music=musicTransport({home,signal:AbortSignal.timeout(5000)});
const job={id:'music_'+'f'.repeat(32),identity:musicProfile(home),prompt:'private sample',lyrics:'sample lyrics',seconds:30,seed:11};
assert.equal((await music.query(job,true)).status,'queued');
assert.equal(await exchangeSpark(guest,'/v1/jobs/video-test/outputs/0',{accept:'video/mp4',offset:10,consume:text}),'media');
await assert.rejects(exchangeSpark(owner,'/v1/redirect',{}),/spark_api_unavailable/);
await assert.rejects(exchangeSpark({...owner,endpoint:'https://wrong.example.ts.net:9443'},'/v1/capabilities',{}),
  /spark_api_certificate_error/);

// Capture the actual Veda launch environment without launching an executor.
let videoEnv;
const video=createVideoTransport({home,spawn:(_bin,_args,options)=>{videoEnv=options.env;throw Error('fixture');}});
await assert.rejects(video({workspace:home,name:'video_submit',args:{config:{model:'minimax-h3-veda'}}}),
  /video_process_unavailable/);
assert.equal(videoEnv.OPENNOVA_SPARK_API_FD,'3');
for(const env of [imageRuntimeEnv({spark:true}),videoEnv]){
  assert.equal(env.OPENNOVA_SPARK_API_ONLY,'1');
  assert.deepEqual(Object.keys(env).filter(key=>/^(?:https?|all|no|node_use_env)_proxy$/i.test(key)),[]);
}
if(restore){
  restore();
  for(const key of ['http_proxy','https_proxy','no_proxy'])delete process.env[key];
  assert.equal(await control(),200);
  await check();
}
