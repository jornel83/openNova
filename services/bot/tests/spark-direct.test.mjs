import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';

const run=promisify(execFile);
const digest=value=>createHash('sha256').update(value).digest('hex');
async function listen(t,server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return server.address().port;
}

test('Spark bypasses both startup and dynamically activated HTTPS proxies, even without a Tailscale exclusion',async t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-spark-direct-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const key=join(home,'key.pem'),cert=join(home,'cert.pem');
  const env={HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin'};
  await run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=spark.example.ts.net',
    '-out',cert,'-keyout',key],{cwd:home,env});

  // A normal HTTPS request must actually hit the proxy. Do not forward any tunnels.
  const tunnels=[],direct=[];
  const proxy=http.createServer((req,res)=>{tunnels.push(req.method);res.writeHead(502).end();});
  proxy.on('connect',(req,socket)=>{
    tunnels.push([req.url,req.headers.authorization]);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  const address='http://127.0.0.1:'+await listen(t,proxy);
  const song={model:'ace-music-v1-flash',prompt:'private sample',lyrics:'sample lyrics',seconds:30,seed:11};
  const id='music_'+'f'.repeat(32);
  const origin=https.createServer({key:readFileSync(key),cert:readFileSync(cert)},async(req,res)=>{
    const {host,authorization,range}=req.headers;
    const port=host.split(':')[1];
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    direct.push([port,req.method,req.url,authorization,range,Buffer.concat(chunks).toString()]);
    if(req.url==='/control')return res.end();
    if(req.url==='/v1/redirect')return res.writeHead(307,{Location:address+'/unexpected'}).end();
    if(req.url==='/v1/capabilities')return res.end(JSON.stringify({version:1,userId:'owner',instanceId:'b'.repeat(32),
      models:['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'],vedaMemoryGiB:64,
      h3ImageNative:{version:1,create:['1024x1024'],edit:[],multi:[]}}));
    if(req.method==='PUT')return res.writeHead(202).end(JSON.stringify({id,model:song.model,seed:song.seed,
      seconds:song.seconds,promptSha256:digest(song.prompt),lyricsSha256:digest(song.lyrics),status:'queued'}));
    res.writeHead(206).end('media');
  });
  const port=await listen(t,origin);
  for(const startup of [true,false]){
    const proxyEnv=startup?{NODE_USE_ENV_PROXY:'1',HTTPS_PROXY:address,HTTP_PROXY:address}:{};
    await run(process.execPath,[join(import.meta.dirname,'fixtures/spark-direct-client.mjs'),String(port),address],
      {env:{...env,NODE_EXTRA_CA_CERTS:cert,...proxyEnv},cwd:home,timeout:15000});
    assert.deepEqual(tunnels.splice(0),[['spark.example.ts.net:9443',undefined]]);
    const owner='Bearer '+'a'.repeat(64),guest='Bearer '+'c'.repeat(64);
    assert.deepEqual(direct.splice(0),[
      ['9443','GET','/v1/capabilities',owner,undefined,''],
      ['9443','PUT','/v1/jobs/'+id,owner,undefined,JSON.stringify(song)],
      ['8443','GET','/v1/jobs/video-test/outputs/0',guest,'bytes=10-',''],
      ['9443','GET','/v1/redirect',owner,undefined,''],
      ...startup?[]:[['9443','GET','/control',undefined,undefined,''],['9443','GET','/v1/capabilities',owner,undefined,'']],
    ]);
  }
});
