import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

// Keep the normal Harness adapter and its persisted sessions. Only the remote
// OpenAI-compatible service is replaced by a local server serving its wire format.
test('model settings drive project routing and conversation immediately and survive a host restart',{timeout:60000},async t => {
  const calls = [];
  const key = 'offline-model-credential';
  const provider = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const routing = body.messages.some(message => message.role === 'system' && message.content.includes('话题与项目路由器'));
    const system = body.messages.filter(message => message.role === 'system').map(message => message.content);
    calls.push({path:req.url,model:body.model,authorized:req.headers.authorization===`Bearer ${key}`,routing,system});
    const content = routing ? JSON.stringify({focus:'daily',projectId:null}) : `本地回复 ${body.model}`;
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({choices:[{index:0,delta:{content},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  const host = await lifecycleHost(t,{foregroundProvider:null});
  await host.start();
  const first = await host.api('/model-settings');
  assert.equal(first.activeProvider,'chatgpt');
  assert.equal(first.providers.find(p => p.id === 'chatgpt').connected,false);
  const flash = await host.api('/model-provider-save',{id:'deepseek',apiKey:'offline-deepseek-only',thinking:true});
  assert.equal(flash.activeProvider,'chatgpt');
  assert.equal(flash.providers.find(p => p.id==='deepseek').thinking,true);
  assert.doesNotMatch(JSON.stringify(flash),/offline-deepseek-only/);
  const saved = await host.api('/model-provider-save',{id:'compatible',model:'first-model',baseUrl,apiKey:key,active:true});
  assert.equal(saved.activeProvider,'compatible');
  assert.equal(JSON.stringify(saved).includes(key),false);

  async function ask(id,model) {
    const start = calls.length;
    await host.api('/ask',{id,source:'web',text:'今天天气不错。'});
    const result = await host.until(async () => {
      const value = await host.api('/result',{id});
      return ['failed','completed','cancelled'].includes(value.status) && value;
    });
    assert.equal(result.status,'completed',JSON.stringify(result));
    assert.equal(result.text,`本地回复 ${model}`);
    const issued = calls.slice(start);
    assert.ok(issued.some(call => call.routing),'classifier reached the configured model');
    assert.ok(issued.some(call => !call.routing),'foreground conversation reached the configured model');
    assert.ok(issued.every(call => call.model === model && call.authorized && call.path === '/v1/chat/completions'));
    for (const call of issued.filter(call => !call.routing)) {
      // Harness 0.3 appends a superseding persona to an existing session. The
      // original system head remains part of the history, even after restart.
      const personas = call.system.filter(text => text.includes('You are a coding agent powered by the '));
      assert.ok(personas.at(-1)?.includes(`powered by the ${model} model`), 'current persona identifies the model that received the request');
      if (model==='edited-model') {
        assert.ok(personas[0].includes('powered by the first-model model'));
        assert.match(personas.at(-1),/replaces the earlier instructions from deployment:persona-prefix/);
      }
      assert.ok(!call.system.some(text => text.includes('powered by the gpt-6.2-sol model')));
    }
  }
  await ask('model-first','first-model');
  // Editing without resending a masked secret preserves the original key and
  // updates the already mounted adapter and already opened daily conversation.
  await host.api('/model-provider-save',{id:'compatible',model:'edited-model'});
  await ask('model-edited','edited-model');
  await host.stop();await host.start();
  const restored = await host.api('/model-settings');
  assert.equal(restored.activeProvider,'compatible');
  assert.equal(restored.providers.find(p => p.id==='deepseek').thinking,true);
  assert.doesNotMatch(JSON.stringify(restored),/offline-deepseek-only/);
  assert.equal(restored.providers.find(p => p.active).model,'edited-model');
  assert.equal(JSON.stringify(restored).includes(key),false);
  await ask('model-restored','edited-model');
});
