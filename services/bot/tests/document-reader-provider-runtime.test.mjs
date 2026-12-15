import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join} from 'node:path';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

const images=[
  {file:'前状态.png',color:'红',data:'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAF0lEQVR4nGP8z0AYMBGhhmFUEQOdgwAAz+ABFyTybdUAAAAASUVORK5CYII='},
  {file:'后状态.png',color:'蓝',data:'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAF0lEQVR4nGNkYPjPQAgwEVQxqmgAggAAzeIBF5UyoZcAAAAASUVORK5CYII='},
];
test('the project document tool sends both original PNGs to the selected Gemini model and returns scoped receipts', {timeout:60000}, async t=>{
  const requests=[],issues=[];
  const provider=createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks));requests.push(body);
      const toolResults=body.messages.filter(m=>m.role==='tool');
      let choice;
      if(!body.tools?.length){
        const parts=body.messages.find(m=>m.role==='user').content;
        const uri=parts.find(part=>part.type==='image_url').image_url.url;
        const image=images.find(x=>uri==='data:image/png;base64,'+x.data);
        assert.ok(image,'read request must contain the bytes of exactly one source file');
        assert.equal(parts.filter(p=>p.type==='image_url').length,1);
        assert.equal(body.messages.some(m=>m.role==='assistant'||m.role==='tool'),false);
        choice={delta:{content:JSON.stringify({status:'read',content:image.color+'色样本',limitation:null})},finish_reason:'stop'};
      }else if(!toolResults.length){
        choice={delta:{tool_calls:images.map((image,index)=>({index,id:'file-'+index,type:'function',
          function:{name:'document_read',arguments:JSON.stringify({path:'inputs/'+image.file,question:'核对样本颜色。'})}}))},finish_reason:'tool_calls'};
      }else{
        assert.ok(toolResults.some(m=>m.content.includes('红色样本')));
        assert.ok(toolResults.some(m=>m.content.includes('蓝色样本')));
        choice={delta:{content:'前图是红色样本，后图是蓝色样本。'},finish_reason:'stop'};
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\ndata: [DONE]\n\n');
    }catch(error){issues.push(error.message);res.writeHead(400);res.end();}
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const h=await lifecycleHost(t,{canonicalHome:true,foregroundProvider:'local-gemini-reader.mjs',
    hostEnv:{NOVA_TEST_VERTEX_ENDPOINT:'http://127.0.0.1:'+provider.address().port+'/chat/completions'}});
  writeFileSync(join(h.home,'google-model-oauth.json'),JSON.stringify({id:'test',projectId:'reader-test',
    clientId:'test.apps.googleusercontent.com',clientSecret:'fixture',refreshToken:'fixture',accessToken:'fixture',expiresAt:Date.now()+3600_000}));
  mkdirSync(join(h.workspace,'inputs'));
  for(const image of images)writeFileSync(join(h.workspace,'inputs',image.file),Buffer.from(image.data,'base64'));
  await h.start();
  const model='google/gemini-4-neon';
  await h.api('/model-provider-save',{id:'google',model,active:true});
  const {projectId,revision}=(await h.api('/projects')).state;
  await h.api('/ask',{id:'read-pair',text:'读取 inputs 内的前状态和后状态两张 PNG，各核对一次颜色。',projectScoped:true,source:'web',expectedProject:{projectId,revision}});
  const result=await h.until(async()=>{const v=await h.api('/result',{id:'read-pair'});return ['completed','failed','cancelled'].includes(v.status)&&v;});
  assert.deepEqual(issues,[]);
  assert.equal(result.status,'completed',JSON.stringify(result.diagnostic));assert.match(result.text,/前图是红色样本，后图是蓝色样本/);
  assert.ok(requests.every(r=>r.model===model));assert.equal(requests.filter(r=>!r.tools?.length).length,2);
  const rows=(await h.api('/operations')).filter(r=>r.operation==='document_read'&&r.requestId==='read-pair');
  assert.equal(rows.length,2);
  for(const image of images){
    const row=rows.find(r=>r.source.name===image.file);
    assert.deepEqual([row.projectId,row.status,row.readStatus,row.readerProvider,row.readerModel,row.content],[projectId,'completed','read','google',model,image.color+'色样本']);
    assert.deepEqual(readFileSync(row.source.snapshotPath),Buffer.from(image.data,'base64'));
    assert.ok(!JSON.stringify(row).includes(image.data));
  }
});
