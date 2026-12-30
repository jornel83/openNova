import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {requireBuiltHarness} from '../../runtime/sources.mjs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

const red = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const blue = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC';

test('project uploads reach the normal Harness model transport as distinct ordered image pixels', {timeout:60000}, async t => {
  const calls = [];
  const provider = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.end('data: {"choices":[{"index":0,"delta":{"content":"已比较参考图"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const host = await lifecycleHost(t, {foregroundProvider:null});
  const {webUrl} = await host.start();
  await host.api('/model-provider-save', {id:'compatible',model:'offline-vision',active:true,apiKey:'offline',
    baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1'});
  const {result:project} = await host.api('/project-action', {action:'create',actionId:'create-film',name:'参考项目'});
  const {state} = await host.api('/project-action', {action:'select',projectId:project.id,actionId:'select-film'});
  const origin = new URL(webUrl).origin;
  const browser = {Origin:origin,'X-OpenNova-Web':'1','Content-Type':'application/json'};
  async function openSession(){
    const session = await fetch(origin+'/web/session', {method:'POST',headers:browser,body:'{}'});
    return {...browser,Cookie:session.headers.get('set-cookie').split(';')[0],'X-OpenNova-CSRF':(await session.json()).csrf};
  }
  let headers=await openSession();
  async function scope(){
    const res=await fetch(origin+'/web/api/project-detail',{method:'POST',headers,body:JSON.stringify({projectId:project.id,uploadDraft:true})});
    return (await res.json()).uploadScope;
  }
  const savedScope=await scope();
  assert.match(savedScope,/^[a-f0-9]{64}$/);
  async function upload(name, image) {
    const res = await fetch(origin+'/web/upload/project-chat-image', {method:'POST',headers:{...headers,
      'Content-Type':'image/png','X-OpenNova-Project-Id':project.id,'X-OpenNova-Filename':name},body:Buffer.from(image,'base64')});
    const value = await res.json();
    assert.equal(res.status,200,JSON.stringify(value));
    return value.id;
  }
  const ids = [await upload('reference.png',blue),await upload('sample.png',red)];
  const response = await fetch(origin+'/web/api/ask', {method:'POST',headers,body:JSON.stringify({
    id:'compare-images',text:'请按顺序对比模板和样片的色调。',expectedProject:{projectId:project.id,revision:state.revision},imageIds:ids})});
  assert.equal(response.status,200,await response.text());
  const result = await host.until(async () => {
    const value = await host.api('/result',{id:'compare-images'});
    return ['failed','completed','cancelled'].includes(value.status) && value;
  });
  assert.equal(result.status,'completed',JSON.stringify(result));
  assert.equal(result.text,'已比较参考图');
  assert.equal(calls.length,1);
  const imageTool=calls[0].tools.find(t=>t.function?.name==='image_generate')?.function;
  assert.deepEqual(imageTool?.parameters.properties.continuity.enum,['pose','local','new','unclear']);
  assert.equal(imageTool.parameters.properties.pictureRoles.items.type,'string');
  const mixed = calls[0].messages.find(m => m.role==='user' && Array.isArray(m.content))?.content;
  assert.ok(mixed, 'model request includes mixed text and image content');
  assert.match(mixed[0].text,/对比模板和样片/);
  const urls = mixed.filter(part=>part.type==='image_url').map(part=>part.image_url.url);
  assert.equal(urls.length,2);
  const sharp = createRequire(join(requireBuiltHarness().harnessRoot,'packages/attachment/attachment-local/package.json'))('sharp');
  for (const [i,url] of urls.entries()) {
    assert.match(url,/^data:image\/(png|webp|jpeg);base64,/);
    const pixel = await sharp(Buffer.from(url.split(',')[1],'base64')).removeAlpha().raw().toBuffer();
    assert.ok(i === 0 ? pixel[2] > 220 && pixel[0] < 30 : pixel[0] > 220 && pixel[2] < 30);
  }
  const initial=mixed.find(p=>p.text?.startsWith('{"kind":"project_image_context",'));
  assert.deepEqual(JSON.parse(initial.text).current.map(f=>f.sourceId),ids);
  await host.stop();await host.start();
  headers=await openSession();
  assert.equal(await scope(),savedScope);
  const followUp=await fetch(origin+'/web/api/ask',{method:'POST',headers,body:JSON.stringify({
    id:'follow-up',text:'就按照你的建议来生成吧',projectScoped:true,expectedProject:{projectId:project.id,revision:state.revision}})});
  assert.equal(followUp.status,200,await followUp.text());
  const second=await host.until(async ()=>{
    const result=await host.api('/result',{id:'follow-up'});
    return ['failed','completed','cancelled'].includes(result.status)&&result;
  });
  assert.equal(second.status,'completed',JSON.stringify(second));
  assert.equal(calls.length,2);
  const body=JSON.stringify(calls[1].messages);
  assert.doesNotMatch(body,/image_url|data:image\//);
  const projected=calls[1].messages.filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content:m.content.map(p=>p.text??'').join(''));
  assert.equal(projected.filter(text=>text.includes('"kind":"project_image_context"')).length,1);
  assert.match(projected.at(-1),/project_image_context/);
  for(const id of ids)assert.ok(body.includes(id));
});
