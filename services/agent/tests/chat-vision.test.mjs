import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {requireBuiltHarness} from '../../runtime/sources.mjs';
import {prepareVisionRequest} from '../chat-vision.mjs';
import {responseToolChunks} from '../responses-protocol.mjs';
import {chatCompletionChunks} from '../chat-completions.mjs';
import {NOVA_MODEL} from '../model.mjs';

const image = name => ({type:'image',attachment:{attachmentId:name,mediaType:'image/png',width:1,height:1,name}});
const text = value => ({type:'text',text:value});
const message = (...content) => ({role:'user',source:{kind:'user'},content});
const initial = message(text('请比较两张参考图'), image('reference.png'), image('sample.png'));
const toolExchange = [{role:'assistant',content:[{type:'tool-call',id:'a',name:'inspect',arguments:'{}'}]},
  {role:'tool',toolCallId:'a',content:[text('结果')]}];
const attachments = {async readImageRequest(ref) {return {mediaType:'image/png',data:Buffer.from(ref.name)};}};
const dataUrl = name => 'data:image/png;base64,' + Buffer.from(name).toString('base64');

test('the bundled attachment store resizes and reuses a large user image without changing history',async t=>{
  const dshHome=mkdtempSync(join(tmpdir(),'nova-image-cache-'));
  const require=createRequire(join(requireBuiltHarness().harnessRoot,'packages/attachment/attachment-local/package.json'));
  const {Context}=require('@deepseek-ai/cordis'),{LocalAttachmentStore}=require('@deepseek-ai/dsh-attachment-local');
  const sharp=require('sharp'),ctx=new Context();
  t.after(async()=>{await ctx.fiber.dispose();rmSync(dshHome,{recursive:true,force:true});});
  const store=new LocalAttachmentStore(ctx,{dshHome});
  const data=await sharp(randomBytes(1024*1024*3),{raw:{width:1024,height:1024,channels:3}}).png().toBuffer();
  const ref=await store.saveImage({data,mediaType:'image/png'});
  const block={type:'image',attachment:ref};
  const options={messages:[message(block,text('比较'),block)]};
  const reads=t.mock.method(store,'readImageRequest');
  assert.ok(ref.bytes>2*1024*1024);
  const request=await prepareVisionRequest(options,{id:'openai'},store);
  const [a,,b]=request.messages[0].content;
  assert.equal(reads.mock.callCount(),1);
  assert.equal(a.url,b.url);
  const bytes=Buffer.from(a.url.split(',')[1],'base64');
  assert.ok(bytes.length>0&&bytes.length<=2*1024*1024);
  assert.ok((await sharp(bytes).metadata()).width>0);
  const replay=await prepareVisionRequest(options,{id:'openai'},store);
  assert.equal(replay.messages[0].content[0].url,a.url);
  assert.equal(options.messages[0].content[0].attachment,ref);
  assert.equal((await store.readImage(ref)).data.length,ref.bytes);
});

test('phase A never forwards tool images and keeps an over-budget current prompt mandatory',async()=>{
  const tool={role:'tool',toolCallId:'a',content:[image('tool.png')]};
  const noRead={readImageRequest(){assert.fail('tool image was read');}};
  const request=await prepareVisionRequest({messages:[tool]},{id:'openai'},noRead);
  assert.match(request.messages[0].content[0].text,/本次未附图像数据/);
  const large={readImageRequest:async()=>({data:Buffer.alloc(2*1024*1024),mediaType:'image/png'})};
  await assert.rejects(prepareVisionRequest({messages:[message(...Array(9).fill(image('large.png')))]},{id:'openai'},large),/chat_image_unreadable/);
});

test('Responses and Google chat requests carry ordered mixed blocks and replay preserves native references', async () => {
  const opts = {model:NOVA_MODEL,messages:[initial]};
  const ready = await prepareVisionRequest(opts,{id:'chatgpt'},attachments);
  const client = {async streamItems({input}) {
    assert.deepEqual(input[0].content, [
      {type:'input_text',text:'请比较两张参考图'},
      {type:'input_image',image_url:dataUrl('reference.png'),detail:'auto'},
      {type:'input_image',image_url:dataUrl('sample.png'),detail:'auto'},
    ]);
    return {output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'OK'}]}]};
  }};
  assert.equal((await Array.fromAsync(responseToolChunks(client,ready))).at(-1).reason.kind,'stop');
  const google = {id:'google',model:'offline-model'};
  const calls = [];
  const deps = {googleAccess:async()=>({accessToken:'offline',baseUrl:'http://localhost.invalid/v1'}),
    fetchImpl:async(_,options)=>{
      calls.push(JSON.parse(options.body));
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }};
  await Array.fromAsync(chatCompletionChunks(google,await prepareVisionRequest(opts,google,attachments),{},undefined,deps));
  assert.deepEqual(calls[0].messages[0].content, [
    text('请比较两张参考图'),
    {type:'image_url',image_url:{url:dataUrl('reference.png')}},
    {type:'image_url',image_url:{url:dataUrl('sample.png')}},
  ]);
  assert.equal(initial.content[1].type,'image');
  assert.doesNotMatch(JSON.stringify(opts),/base64/);
});

test('a text-only model can continue old visual conversations; a new image stays mandatory across tool steps', async () => {
  const deepseek = {id:'deepseek'};
  for (const tail of [[],toolExchange]) {
    await assert.rejects(prepareVisionRequest({messages:[initial,...tail]},deepseek),/chat_image_model_unsupported/);
    const ready = await prepareVisionRequest({messages:[initial,message(text('继续讨论')),...tail]},deepseek);
    assert.match(ready.messages[0].content[1].text,/reference.png，本次未附图像数据/);
    const capable = await prepareVisionRequest({messages:[initial,...tail]},{id:'google'},attachments);
    assert.equal(capable.messages[0].content[1].type,'request-image');
  }
  assert.equal((await prepareVisionRequest({purpose:'compaction',messages:[initial]},deepseek)).messages[0].content[1].type,'text');
  await assert.rejects(prepareVisionRequest({messages:[initial]},{id:'google'}),/chat_image_unreadable/);
});

test('a compatible endpoint rejecting a visual request gives an actionable error and receives no text-only retry', async () => {
  const provider = {id:'compatible',model:'custom',baseUrl:'http://localhost.invalid/v1'};
  const ready = await prepareVisionRequest({messages:[initial]},provider,attachments);
  let calls = 0;
  const deps = {fetchImpl:async (_,options) => {
    calls++;
    assert.ok(JSON.parse(options.body).messages[0].content.some(part => part.type === 'image_url'));
    return new Response('unsupported content', {status:400});
  }};
  await assert.rejects(Array.fromAsync(chatCompletionChunks(provider,ready,{},undefined,deps)),
    {message:'chat_image_request_rejected',status:400});
  assert.equal(calls,1);
});
