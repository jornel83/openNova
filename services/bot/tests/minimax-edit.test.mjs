import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {downloadMinimaxImage,preflightMinimaxEdit,runMinimaxEdit} from '../images/minimax-edit.mjs';

const jpeg=Buffer.from([255,216,255,238,77,255,217]);
const picture=(i=0)=>({mime:'image/png',bytes:Buffer.from('test-'+i),name:'客户-'+i+'.png',width:2048,height:2048});
const asset=i=>'https://images.example.test/edited-'+i+'.jpg?signature=hidden';
const ok=i=>({type:'image_edit.partial_succeeded',image_index:i,url:asset(i),size:'5472x3072',output_format:'jpeg',revised_prompt:'内部文本'});
const fail=i=>({type:'image_edit.partial_failed',image_index:i,code:'1027',message:'private'});
const completed=n=>({type:'image_edit.completed',request_id:'trace-1',usage:{generated_images:n,total_tokens:111,untrusted:'secret'}});
const frame=event=>'event: '+event.type+'\r\ndata: '+JSON.stringify(event)+'\r\n\r\n';
const stream=(...events)=>Buffer.from(': keepalive\r\n\r\n'+events.map(frame).join(''));
const reply=(chunks,statusCode=200,type='text/event-stream; charset=UTF-8',headers={})=>Object.assign(
  Readable.from(chunks),{statusCode,headers:{'content-type':type,...headers}});
const fixture=({post,download=()=>reply([jpeg],200,'image/jpeg'),address='93.184.216.34'}={})=>{
  const sent=[],published=[],assets=[],failures=[];
  const input={apiKey:'example-api-key',images:[picture()],prompt:'保留图 1 的光线',
    onAsset:async item=>assets.push(item),
    onImage:async item=>published.push(item),
    onFailure:async item=>failures.push(item)};
  const transport={
    resolver:async()=>[{address,family:4}],
    request:(url,options,resolve)=>{
      const parts=[],req=new EventEmitter();
      req.write=part=>parts.push(part);
      req.end=()=>{
        sent.push({url:String(url),...options,body:Buffer.concat(parts)});
        resolve(options.method==='POST'?post():download(url));
      };
      return req;
    },
  };
  const run=fields=>runMinimaxEdit({...input,...fields},transport);
  return {input,transport,sent,assets,published,failures,run};
};

test('16 ordered multipart files, one POST, independent out-of-order SSE entries and private URL receipts',async()=>{
  const bytes=stream(ok(3),fail(1),ok(0),ok(2),completed(3));
  // Split both CRLF and UTF-8 codepoints across chunks.
  const f=fixture({post:()=>reply(Array.from(bytes,b=>Buffer.from([b])))});
  const input={images:Array.from({length:16},(_,i)=>picture(i)),count:4,ratio:'16:9',quality:'4K'};
  const receipt=await f.run(input);
  assert.deepEqual(receipt,{requestId:'trace-1',usage:{generated_images:3,total_tokens:111}});
  assert.deepEqual(f.assets.map(a=>a.index),[3,0,2]);
  assert.equal(f.assets[0].url,asset(3));
  assert.deepEqual(f.published.map(a=>a.index).sort(),[0,2,3]);
  assert.deepEqual(f.published[0],{index:3,bytes:jpeg,width:5472,height:3072});
  assert.deepEqual(f.failures,[{index:1,code:'minimax_content_rejected',definitive:true}]);
  assert.equal(f.sent.length,4);
  const [post,...gets]=f.sent;
  assert.equal(post.url,'https://api.minimax.cn/v1/images/edits');
  assert.equal(post.method,'POST');
  assert.equal(post.agent,false);
  assert.equal(post.headers.Authorization,'Bearer example-api-key');
  assert.equal(post.headers.Accept,'text/event-stream');
  assert.equal(post.body.length,post.headers['Content-Length']);
  assert.equal(post.body.length,preflightMinimaxEdit({...f.input,...input}).bodyBytes);
  const fields=await new Response(post.body,{headers:post.headers}).formData();
  assert.equal(fields.get('model'),'MiniMax-H3-Image');
  assert.equal(fields.get('prompt'),f.input.prompt);
  assert.equal(fields.get('aspect_ratio'),'16:9');
  assert.equal(fields.get('area'),'4K');
  assert.equal(fields.get('n'),'4');
  assert.equal(fields.get('response_format'),'url');
  assert.equal(fields.get('stream'),'true');
  assert.equal(fields.get('output_format'),'jpeg');
  assert.equal(fields.has('size'),false);
  assert.ok(!post.body.includes('客户'));
  assert.deepEqual(await Promise.all(fields.getAll('image[]').map(file=>file.text())),input.images.map(i=>i.bytes.toString()));
  for(const get of gets){
    assert.equal(get.method,'GET');
    assert.deepEqual(get.headers,{Accept:'image/jpeg'});
    assert.equal(get.body.length,0);
    get.lookup('images.example.test',{},(error,address,family)=>{
      assert.ifError(error);
      assert.deepEqual([address,family],['93.184.216.34',4]);
    });
  }
});

test('preflight counts multipart overhead, validates dimensions and choices before any network operation',async()=>{
  const f=fixture();
  const pad=preflightMinimaxEdit(f.input).bodyBytes-f.input.images[0].bytes.length;
  const repeated=Buffer.alloc(4*1024*1024);
  const images=Array.from({length:16},()=>({...picture(),bytes:repeated}));
  assert.throws(()=>preflightMinimaxEdit({...f.input,images}),/minimax_request_too_large/);
  const overhead=preflightMinimaxEdit({...f.input,images:images.map(()=>picture())}).bodyBytes-16*picture().bytes.length;
  assert.ok(overhead>pad);
  images[15].bytes=repeated.subarray(overhead);
  assert.equal(preflightMinimaxEdit({...f.input,images}).bodyBytes,64*1024*1024);
  for(const o of [{count:5},{count:0},{ratio:'21:8'},{quality:'720P'},{prompt:'  '},{prompt:'a'.repeat(32001)},
    {images:[...images,picture()]},{images:[]},{apiKey:'bad\nkey'}]){
    await assert.rejects(f.run(o),e=>e.definitive===true);
  }
  for(const patch of [{width:127},{width:8193},{height:128},{width:1.5},{mime:'text/html'},{bytes:Buffer.alloc(0)}]){
    await assert.rejects(f.run({images:[picture(),{...picture(),...patch}]}),
      e=>e.message==='minimax_invalid_image'&&e.index===1&&e.definitive);
  }
  await assert.rejects(f.run({signal:AbortSignal.abort()}),/minimax_cancelled/);
  assert.equal(f.sent.length,0);
});

test('interrupted or inconsistent SSE never replays a paid request and keeps completed candidate slots',async()=>{
  for(const bytes of [stream(ok(1)),stream(ok(1),completed(1)),stream(ok(1),ok(1)),stream(ok(1),fail(5)),
    Buffer.concat([stream(ok(1)),Buffer.from('data: {malformed}\n\n')])]){
    const f=fixture({post:()=>reply([bytes])});
    await assert.rejects(f.run({count:2}),error=>!error.definitive&&!error.message.includes('hidden'));
    assert.deepEqual(f.published.map(p=>p.index),[1]);
    assert.equal(f.failures.length,0);
    assert.equal(f.sent.filter(s=>s.method==='POST').length,1);
  }
});

test('error events mark each failed slot once, HTTP rejections and unknown transport failures stay separate',async()=>{
  const error={type:'error',error:{http_code:'402',message:'private'},usage:{generated_images:0},request_id:'trace-2'};
  const f=fixture({post:()=>reply([stream(fail(0),error)])});
  assert.deepEqual(await f.run({count:3}),{requestId:'trace-2',usage:{generated_images:0}});
  assert.deepEqual(f.failures.map(f=>f.index),[0,1,2]);
  assert.equal(f.failures[2].code,'minimax_quota_exceeded');
  assert.ok(f.failures.every(f=>f.definitive));
  for(const status of [307,401,402,403,413,429,500,502]){
    const http=fixture({post:()=>reply([Buffer.from('example-api-key')],status,'application/json')});
    await assert.rejects(http.run(),e=>e.definitive===(status>=400&&status<500)&&!String(e).includes('example-api-key')&&
      (![401,403].includes(status)||e.message==='minimax_auth_failed'));
    assert.equal(http.sent.length,1);
  }
  const lost=fixture({post:()=>{throw Error('example-api-key');}});
  await assert.rejects(lost.run(),e=>!e.definitive&&e.message==='minimax_interrupted');
  assert.equal(lost.sent.length,1);
});

test('a streamed authentication refusal is definitive without revealing its text or secret',async()=>{
  const error={type:'error',error:{type:'authorized_error',http_code:'401',message:'example-api-key'}};
  const f=fixture({post:()=>reply([stream(error)])});
  await f.run();
  assert.deepEqual(f.failures,[{index:0,definitive:true,code:'minimax_auth_failed'}]);
  assert.equal(f.sent.length,1);
});

test('failed asset retrieval leaves successful siblings usable and can be retried by GET alone',async()=>{
  let missing=true;
  const f=fixture({post:()=>reply([stream(ok(0),ok(1),completed(2))]),download:url=>{
    if(url.href===asset(1)&&missing)return reply([],403,'text/plain');
    return reply([jpeg],200,'application/octet-stream');
  }});
  await f.run({count:2});
  assert.deepEqual(f.published.map(i=>i.index),[0]);
  assert.deepEqual(f.failures,[{index:1,code:'minimax_download_failed',definitive:false}]);
  missing=false;
  assert.deepEqual(await downloadMinimaxImage(f.assets[1],f.transport),jpeg);
  assert.deepEqual(f.sent.map(s=>s.method),['POST','GET','GET','GET']);
});

test('downloads require public HTTPS and pin public DNS answers, reject redirects and enforce byte limits',async()=>{
  const blocked=fixture({address:'10.0.0.2'});
  for(const url of ['https://127.0.0.1/','http://cdn.test/','https://x:y@cdn.test/','https://cdn.test:8000/',
    'https://[::1]/','file:///tmp/test.png',asset(2)]){
    await assert.rejects(downloadMinimaxImage({url},blocked.transport),e=>e.message==='minimax_download_failed');
  }
  assert.equal(blocked.sent.length,0);
  for(const download of [()=>reply([jpeg],302,'image/jpeg',{location:'https://other.test/'}),
    ()=>reply([jpeg],200,'text/html'),()=>reply([jpeg],200,'image/jpeg',{'content-length':'40000000'}),
    ()=>reply([Buffer.from('not jpeg')],200,'image/jpeg'),()=>reply(Array(31).fill(Buffer.alloc(1024*1024)),200,'image/jpeg')]){
    const f=fixture({download});
    await assert.rejects(downloadMinimaxImage({url:asset(1)},f.transport),/minimax_download_failed/);
    assert.equal(f.sent.length,1);
  }
});

test('exact original dimensions replace ratio and area in one portrait request',async()=>{
  const f=fixture({post:()=>reply([stream({...ok(0),size:'1016x1016'},completed(1))])});
  const size='1016x1016';
  for(const opts of [{size,ratio:'auto'},{size,quality:'1K'},{size:'512x512'},{size:'5000x5000'},{size:'1000x3001'},{size:null}])
    await assert.rejects(f.run(opts),/minimax_invalid_request/);
  await f.run({size});
  const posts=f.sent.filter(v=>v.method==='POST');
  assert.equal(posts.length,1);
  assert.match(posts[0].body.toString(),/name="size"\r\n\r\n1016x1016\r\n/);
  assert.doesNotMatch(posts[0].body.toString(),/name="(aspect_ratio|area)"/);
  assert.equal(f.published[0].width,1016);
});
