import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough,Readable,Writable} from 'node:stream';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {serveNativeMessage} from '../../../services/runtime/browser-native-wire.mjs';

const response={version:1,profile:'test',base:'http://127.0.0.1:20060'};
const denied={error:'unavailable'};
const payload='{"version":1,"action":"discover"}';
function frame(data){
  const bytes=Buffer.from(data),header=Buffer.alloc(4);
  header.writeUInt32LE(bytes.length);
  return Buffer.concat([header,bytes]);
}
const message=frame(payload);
async function run(input,method=()=>response,timeoutMs=1000){
  const output=new PassThrough();
  let calls=0;
  await serveNativeMessage({input,output,timeoutMs,discover(...args){
    assert.equal(args.length,0);calls++;
    return method();
  }});
  const bytes=output.read();
  assert.equal(bytes.readUInt32LE(),bytes.length-4);
  return [JSON.parse(bytes.subarray(4).toString('utf8')),calls];
}

test('one exact discovery accepts split lengths and payloads, both orders, and JSON whitespace',async()=>{
  for(let i=1;i<message.length;i++){
    assert.deepEqual(await run(Readable.from([message.subarray(0,i),message.subarray(i)])),[response,1]);
  }
  assert.deepEqual(await run(Readable.from([frame(' { "action":"discover",\n"version"\t:1 } ')])),[response,1]);
});

test('malformed, extra, duplicate or oversized input cannot issue a discovery',async()=>{
  const invalid=[
    Buffer.alloc(0),message.subarray(0,3),message.subarray(0,-1),Buffer.alloc(4),Buffer.alloc(4,255),
    Buffer.concat([message,message]),Buffer.concat([message,Buffer.from([0])]),
    frame(payload.padEnd(513)),frame('\ufeff'+payload),frame(Buffer.from([0xfe,0xff])),
    ...['null','[]','{}',payload+'x',payload+payload,'{"version":1,"action":"other"}',
      '{"version":"1","action":"discover"}','{"action":"discover","version":1,"version":1}',
      '{"action":"other","version":1,"action":"discover"}','{"version":1,"action":"discover","profile":"main"}',
      '{"version":1,"action":"discover","url":"https://invalid.test/fixture"}'].map(frame)
  ];
  for(const data of invalid)assert.deepEqual(await run(Readable.from([data])),[denied,0]);
  assert.deepEqual(await run(Readable.from([message,message])),[denied,0]);
});

test('timeouts, failed discovery and output bounds have one generic response and no retries',async()=>{
  const input=new PassThrough();input.write(message.subarray(0,6));
  assert.deepEqual(await run(input,undefined,30),[denied,0]);
  for(const method of [async()=>{throw Error('fixture-private');},()=>({error:'测'.repeat(2000)}),()=>undefined])
    assert.deepEqual(await run(Readable.from([message]),method),[denied,1]);
  for(const write of [()=>{},(_data,_encoding,done)=>done(Error('broken pipe'))]){
    const output=new Writable({write});
    let calls=0;
    await serveNativeMessage({input:Readable.from([message]),output,timeoutMs:30,discover(){calls++;return response;}});
    assert.equal(calls,1);
  }
});

test('a real child returns one length-prefixed reply and exits while stdin stays open',{timeout:10000},async t=>{
  const home=mkdtempSync(join(tmpdir(),'native-wire-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const wire=new URL('../../../services/runtime/browser-native-wire.mjs',import.meta.url);
  const script='import {serveNativeMessage} from '+JSON.stringify(wire.href)+';'+
    "await serveNativeMessage({discover:()=>("+JSON.stringify(response)+"),timeoutMs:500});";
  for(const [data,expected] of [[message,response],[Buffer.concat([message,message]),denied],
    [message.subarray(0,3),denied],[Buffer.alloc(4,255),denied]]){
    const child=spawn(process.execPath,['--input-type=module','-e',script],{
      cwd:home,env:{HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin'},timeout:2000,killSignal:'SIGKILL'});
    const stdout=[],stderr=[];
    child.stdout.on('data',chunk=>stdout.push(chunk));
    child.stderr.on('data',chunk=>stderr.push(chunk));
    const exit=once(child,'close');
    child.stdin.write(data);
    assert.deepEqual(await exit,[0,null]);
    assert.equal(Buffer.concat(stderr).length,0);
    assert.deepEqual(Buffer.concat(stdout),frame(JSON.stringify(expected)));
  }
});
