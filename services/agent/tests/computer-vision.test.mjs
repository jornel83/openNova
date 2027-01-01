import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {requireBuiltHarness} from '../../runtime/sources.mjs';
import {NOVA_MODEL, NOVA_PROVIDER} from '../model.mjs';
import {createSubscriptionAdapter} from '../provider.mjs';
import {prepareVisionRequest} from '../chat-vision.mjs';
import {projectToolRequest} from '../responses-protocol.mjs';
import {chatCompletionChunks} from '../chat-completions.mjs';
import {registerComputerVision, supportsComputerVision} from '../computer-vision.mjs';
import {computerReasonText} from '../computer-errors.mjs';

const root = requireBuiltHarness().harnessRoot;
const require = createRequire(join(root, 'packages/llm/llm/package.json'));
const {Context} = require('@deepseek-ai/cordis');
const llm = require('@deepseek-ai/dsh-llm');
const sharp = createRequire(join(root, 'packages/attachment/attachment-local/package.json'))('sharp');
const marker = async (format='png') => ({
  mediaType:'image/' + format,
  data:await sharp(randomBytes(16 * 16 * 3), {raw:{width:16, height:16, channels:3}}).toFormat(format).toBuffer(),
});
const text = value => ({type:'text', text:value});
const user = (rpcId='turn-1') => llm.createUserMessage({source:{kind:'user', rpcId}, content:[text('inspect')]});
const call = (id, name='computer_use') => ({type:'tool-call', name, id, arguments:'{}'});
const source = {provider:NOVA_PROVIDER, model:NOVA_MODEL};
const assistant = (...content) => llm.createAssistantMessage({source, content});
const result = (callId, receipt='receipt', isError=false) =>
  llm.createToolResultMessage({callId, content:[text(receipt)], isError});
const selected = {id:'chatgpt', model:NOVA_MODEL};
const config = {enableTools:true, allowedTools:['computer_use', 'other']};
const grants = ({sessionId, requestId}) => sessionId === 'session-1' && requestId === 'turn-1';
const options = (messages=[user(), assistant(call('a')), result('a')]) => ({
  ...source, sessionId:'session-1', messages,
  tools:config.allowedTools.map(name => ({name, description:name, parameters:{type:'object', properties:{}}})),
});
const ready = (request, provider=selected, attachments) =>
  prepareVisionRequest(request, provider, attachments, {computerVision:true});
const answer = {type:'message', role:'assistant', status:'completed', content:[{type:'output_text', text:'ok'}]};
const url = image => 'data:' + image.mediaType + ';base64,' + image.data.toString('base64');
const stream = () => new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');

test('real Harness Responses adapter sends authorized current screen once, after all tool receipts, without saving pixels', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(llm.default);
  const image = await marker(), receipt = JSON.stringify({ref:randomUUID()}), probes = [], requests = [], previews = [];
  // Host and provider can import separate module instances.
  const host = await import('../computer-vision.mjs?host');
  const dispose = host.registerComputerVision(async details => {
    probes.push(details);
    return details.sessionId === 'session-1' && details.requestId === 'turn-1' &&
      details.callId === 'capture' && details.receipt === receipt ? image : null;
  }, grants);
  t.after(dispose);
  const client = {async streamItems(request) {
    requests.push(request);
    return {output:requests.length === 1 ? [
      {type:'function_call', name:'computer_use', call_id:'capture', arguments:'{}'},
      {type:'function_call', name:'other', call_id:'other-1', arguments:'{}'},
    ] : [answer]};
  }};
  ctx.llm.registerAdapter([NOVA_PROVIDER], createSubscriptionAdapter(llm, client, config, undefined, e => previews.push(e),
    () => ({readImageRequest(){ assert.fail('no durable screenshot attachments'); }})));
  const initial = options([user()]);
  const first = await Array.fromAsync(ctx.llm.stream(initial));
  assert.equal(first.at(-1).reason.kind, 'tool-calls');
  const reply = llm.createAssistantMessage({
    source:{...source, replayState:first.at(-1).replayState},
    content:first.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block),
  });
  const request = options([initial.messages[0], reply, result('capture', receipt), result('other-1')]);
  const before = JSON.stringify(request);
  const response = await Array.fromAsync(ctx.llm.stream(request));
  assert.equal(response.at(-1).reason.kind, 'stop');
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0].selected, selected);
  const {input, model} = requests[1];
  assert.equal(model, NOVA_MODEL);
  assert.deepEqual(input.slice(-3, -1), [
    {type:'function_call_output', call_id:'capture', output:receipt},
    {type:'function_call_output', call_id:'other-1', output:'receipt'},
  ]);
  assert.equal(input.at(-1).role, 'user');
  assert.match(input.at(-1).content[0].text, /capture/);
  assert.deepEqual(input.at(-1).content[1], {type:'input_image', image_url:url(image), detail:'auto'});
  assert.equal(JSON.stringify(input).split(url(image)).length, 2);
  assert.equal(JSON.stringify(request), before);
  assert.doesNotMatch(JSON.stringify([request, response, previews]), /base64|request-image/);

  for (const next of [{...request, sessionId:'session-2'}, {...request, messages:[user('turn-2'), ...request.messages.slice(1)]},
    {...request, messages:[...request.messages, user('turn-2')]}]) {
    await Array.fromAsync(ctx.llm.stream(next));
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /input_image|base64/);
  }
  dispose();
  await Array.fromAsync(ctx.llm.stream(request));
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /input_image|base64/);
});

for (const id of ['openai', 'compatible', 'google', 'deepseek']) test(id + ' keeps the selected endpoint, model and tool identity with a transient screen', async t => {
  const image = await marker('jpeg'), calls = [], reads = [], model = id === 'deepseek' ? 'deepseek-flash' : 'fixture/' + id;
  const baseUrl = 'https://fixture.invalid/v1';
  const provider = {id, model, ...(id === 'google' ? {} : {baseUrl, apiKey:'private-fixture'}),
    ...(id === 'deepseek' ? {thinking:true} : {})};
  t.after(registerComputerVision(details => {reads.push(details); return image;}, grants));
  const fetchImpl = async (endpoint, init) => {calls.push({endpoint, body:JSON.parse(init.body)}); return stream();};
  const request = options();
  if (id === 'google') {
    const prepared = await ready(request, provider);
    await Array.fromAsync(chatCompletionChunks(provider, prepared, config, undefined, {
      fetchImpl, googleAccess:async () => ({baseUrl, accessToken:'private-fixture'}),
    }));
  } else {
    t.mock.method(globalThis, 'fetch', fetchImpl);
    const adapter = createSubscriptionAdapter(llm, {}, config);
    await Array.fromAsync(adapter.stream(request, provider));
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].endpoint, baseUrl + '/chat/completions');
  assert.equal(calls[0].body.model, model);
  if (id === 'deepseek') assert.deepEqual(calls[0].body.thinking, {type:'enabled'});
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].selected, {id, model, ...(id === 'google' ? {} : {baseUrl})});
  const messages = calls[0].body.messages;
  assert.deepEqual(messages.at(-2), {role:'tool', tool_call_id:'a', content:'receipt'});
  assert.deepEqual(messages.at(-1).content[1], {type:'image_url', image_url:{url:url(image)}});
  assert.doesNotMatch(JSON.stringify([reads, request]), /private-fixture|base64/);
});

test('no reader access for other tools, ambiguous calls, errors, history, compression or unsupported routes', async t => {
  t.after(registerComputerVision(() => assert.fail('unexpected screen access'), grants));
  const active = options(), tool = active.messages.at(-1);
  const replayState = {response:{format:'opennova-responses-v1'}, blocks:[{items:[
    {type:'function_call', name:'other', call_id:'a', arguments:'{}'},
  ]}]};
  const forged = llm.createAssistantMessage({source:{...source, replayState}, content:[call('a')]});
  const cases = [
    {...active, sessionId:''}, {...active, purpose:'compaction'}, {...active, purpose:'routing'},
    {...active, provider:'foreign'},
    options([assistant(call('a')), tool]), options([user(), tool]),
    options([user(), assistant(call('a', 'other')), tool]), options([user(), forged, tool]),
    options([user(), assistant(call('a'), call('a', 'other')), tool]),
    options([user(), assistant(call('a')), {...tool, source:{kind:'tool', callId:'foreign'}}]),
    options([user(), assistant(call('a')), result('b')]),
    options([user(), assistant(call('a')), tool, tool]),
    options([user(), assistant(call('a')), result('a', 'failed', true)]),
    options([...active.messages, user('new')]),
    options([...active.messages, assistant(call('b', 'other')), result('b')]),
    options([...active.messages, assistant(call('b')), result('b', 'failed', true)]),
  ];
  for (const request of cases) assert.doesNotMatch(JSON.stringify(await ready(request)), /request-image/);
  for (const id of ['deepseek', 'antigravity', 'unknown']) {
    assert.equal(supportsComputerVision({id}), false);
    assert.equal(await ready(active, {id, model:'unsupported'}), active);
  }
  assert.match((await prepareVisionRequest(active, selected)).messages.at(-1).content[0].text, /已隐藏/);
});

test('only the latest receipt is considered, with no fallback to an earlier image on denial', async t => {
  const probes = [];
  t.after(registerComputerVision(({callId}) => {probes.push(callId); return null;}, grants));
  const request = options([user(), assistant(call('a')), result('a'), assistant(call('b'), call('c')), result('b'), result('c')]);
  assert.equal(await ready(request), request);
  assert.deepEqual(probes, ['c']);
});

test('a verified failed read can explain a missing app after revocation without forwarding error text or arguments', async t => {
  const block = {...call('read'), arguments:'{"action":"read","app":"private-app"}'};
  const reply = llm.createAssistantMessage({content:[block], source:{...source, replayState:{
    response:{format:'opennova-responses-v1', model:NOVA_MODEL},
    blocks:[{items:[{type:'function_call', call_id:block.id, name:block.name, arguments:block.arguments}]}],
  }}});
  const receipt = 'Error: private-path', seen = [];
  const messages = [user('old'), reply, result('read', receipt, true), user(), reply, result('read', receipt, true)];
  const before = JSON.stringify(messages);
  const deny = () => assert.fail('a failure cannot request screen, receipt or argument access');
  t.after(registerComputerVision(deny, deny, details => {
    seen.push(details);
    if (grants(details) && details.callId === 'read' && details.receipt === receipt) return 'app_unavailable';
  }));
  const reason = computerReasonText('app_unavailable');
  assert.ok(reason);
  for (const tools of [undefined, [], options().tools]) {
    const request = await ready({...options(messages), tools}, {...selected, apiKey:'private-key'});
    const {input} = projectToolRequest(request, config.allowedTools);
    assert.match(input[2].output, /历史.*已隐藏/);
    assert.ok(!input[2].output.includes(reason));
    assert.ok(input.at(-1).output.includes(reason));
    assert.match(input.at(-1).output, /不要自动重试/);
    assert.equal(input.at(-2).arguments, '{}');
    assert.equal(request.messages.at(-1).isError, true);
    assert.doesNotMatch(JSON.stringify([request, input, seen.map(d => d.selected)]), /private-|request-image/);
  }
  assert.equal(seen.length, 3);
  assert.equal(JSON.stringify(messages), before);
});

test('failure projection rejects forged, ambiguous, historical and wrong-route receipts, even with no tools', async t => {
  const receipt = 'Error: private-failure', current = result('read', receipt, true);
  const reply = assistant(call('read'));
  const request = {...options([user(), reply, current]), tools:[]};
  const deny = () => assert.fail('unexpected access');
  let code = 'app_unavailable';
  const dispose = registerComputerVision(deny, deny, details => {
    if (grants(details) && details.callId === 'read' && details.receipt === receipt &&
        details.selected.id === selected.id && details.selected.model === selected.model) return code;
  });
  t.after(dispose);
  const hidden = prepared => {
    const message = prepared.messages.find(m => m.role === 'tool');
    assert.match(message.content[0].text, /已隐藏/);
    assert.doesNotMatch(JSON.stringify(prepared), /private-|request-image/);
  };
  for (const candidate of [
    {...request, provider:'foreign'}, {...request, purpose:'compaction'}, {...request, sessionId:'other'},
    {...request, signal:AbortSignal.abort()}, {...request, messages:[user('other'), reply, current]},
    {...request, messages:[...request.messages, user('other')]},
    {...request, messages:[user(), reply, {...current, source:{kind:'tool', callId:'other'}}]},
    {...request, messages:[user(), reply, result('read', 'app_unavailable', true)]},
    {...request, messages:[user(), reply, result('read', receipt)]},
    {...request, messages:[user(), reply, current, current]},
    {...request, messages:[user(), assistant(call('read'), call('read')), current]},
    {...request, messages:[user(), assistant(call('read'), call('other')), current]},
    {...request, messages:[...request.messages, assistant(text('later'))]},
  ]) hidden(await ready(candidate));
  hidden(await ready(request, {...selected, model:'other'}));
  hidden(await ready(request, {id:'compatible', model:selected.model}));
  hidden(await prepareVisionRequest(request, selected));
  const duplicate = registerComputerVision(deny, deny, deny);
  try { hidden(await ready(request)); } finally { duplicate(); }
  code = 'private-unknown-code';
  hidden(await ready(request));
  dispose();
  hidden(await ready(request));
});

test('unregistration and cancellation invalidate an in-flight read', async () => {
  const image = await marker();
  for (const action of ['dispose', 'abort']) {
    const controller = new AbortController(), request = {...options(), signal:controller.signal};
    const dispose = registerComputerVision(async ({signal}) => {
      assert.equal(signal, controller.signal);
      if (action === 'abort') controller.abort();
      else dispose();
      return image;
    }, grants);
    try {
      if (action === 'abort') await assert.rejects(ready(request), {name:'AbortError'});
      else assert.match((await ready(request)).messages.at(-1).content[0].text, /已隐藏/);
    } finally { dispose(); }
  }
});

test('invalid, oversized or over-budget screens stop before model transport', async t => {
  const image = await marker();
  let frame;
  t.after(registerComputerVision(() => frame, grants));
  const fail = () => assert.fail('over-budget screen reached model');
  const twoMiB = Buffer.alloc(2 * 1024 * 1024);
  const store = {async readImageRequest() {return {mediaType:'image/png', data:twoMiB};}};
  const adapter = createSubscriptionAdapter(llm, {streamItems:fail}, config, undefined, undefined, () => store);
  const reject = request => assert.rejects(Array.fromAsync(adapter.stream(request)), {message:'computer_image_unreadable'});
  for (frame of [{...image, mediaType:'text/plain'}, {...image, data:Buffer.alloc(0)}, {...image, data:Buffer.alloc(twoMiB.length + 1)}]) {
    await reject(options());
  }
  frame = image;
  const reference = {type:'image', attachment:{attachmentId:'user-image', mediaType:'image/png', width:16, height:16}};
  const prompt = llm.createUserMessage({source:{kind:'user', rpcId:'turn-1'}, content:Array(8).fill(reference)});
  await reject(options([prompt, assistant(call('a')), result('a')]));
});

test('a compatible endpoint rejecting a screen never triggers a different model or text-only retry', async t => {
  const image = await marker(), calls = [];
  t.after(registerComputerVision(() => image, grants));
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    calls.push(JSON.parse(init.body));
    return new Response('unsupported', {status:415});
  });
  const provider = {id:'compatible', model:'chosen', baseUrl:'https://fixture.invalid/v1'};
  const adapter = createSubscriptionAdapter(llm, {}, config);
  await assert.rejects(Array.fromAsync(adapter.stream(options(), provider)), {message:'chat_image_request_rejected'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, provider.model);
  assert.equal(calls[0].messages.at(-1).content[1].image_url.url, url(image));
});

test('only currently authorized computer receipts reach the bound model and tool history keeps call IDs', async t => {
  const screen = JSON.stringify({source:'opennova.computer-use', tree:'private-ax', windows:[{title:'private-title'}]});
  const granted = details => grants(details) && details.selected.id === selected.id &&
    details.selected.model === selected.model && details.callId === 'read' && details.receipt === screen;
  const dispose = registerComputerVision(() => null, granted);
  t.after(dispose);
  const active = options([user(), assistant(call('read')), result('read', screen)]);
  const original = JSON.stringify(active);
  assert.equal(await ready(active), active);
  for (const [request, provider] of [
    [{...active, purpose:'compaction'}, selected],
    [{...active, tools:[]}, selected],
    [{...active, sessionId:'session-2'}, selected],
    [active, {...selected, model:'changed-model'}],
    [active, {id:'compatible', model:selected.model}],
    [options([...active.messages, user('turn-2')]), selected],
    [options([user('turn-2'), ...active.messages.slice(1)]), selected],
    [options([user(), assistant(call('read')), result('read', screen.slice(0, -3))]), selected],
  ]) {
    const prepared = await ready(request, provider);
    const out = prepared.messages.find(m => m.role === 'tool');
    assert.equal(out.toolCallId, 'read');
    assert.match(out.content[0].text, /已隐藏/);
    assert.doesNotMatch(JSON.stringify(prepared), /private-ax|private-title/);
  }
  dispose();
  const disabled = await prepareVisionRequest({...active, tools:[]}, selected);
  const {input, tools} = projectToolRequest(disabled, []);
  assert.equal(tools, undefined);
  assert.equal(input.at(-2).call_id, 'read');
  assert.equal(input.at(-1).call_id, 'read');
  assert.match(input.at(-1).output, /已隐藏/);
  assert.throws(() => projectToolRequest(active, []), /unsupported_tools/);
  assert.equal(JSON.stringify(active), original);
});

test('clipped tool history cannot release screen text and a forged marker cannot grant access', async t => {
  const prefix = '{"source":"opennova.computer-use","tree":"';
  const secret = 'private-clipped-tree';
  const ordinary = prefix + 'ordinary"}';
  const clipped = llm.createToolResultMessage({callId:'orphan', isError:false, content:[text('[clipped] ' + prefix.slice(0, 10)), text(prefix.slice(10) + secret)]});
  const request = options([clipped, assistant(call('old')), result('old', '... ' + secret),
    llm.createUserMessage({source:{kind:'user', rpcId:'turn-1'}, content:[text(ordinary)]}),
    assistant(call('read', 'other')), result('read', ordinary)]);
  const deny = () => assert.fail('a source marker cannot authorize a read');
  t.after(registerComputerVision(deny, deny));
  const {messages} = await ready(request);
  assert.doesNotMatch(JSON.stringify(messages), /private-clipped-tree/);
  assert.deepEqual(messages.slice(-3), request.messages.slice(-3));
});

test('old desktop arguments are removed from both transports while unrelated calls and authorized reused IDs survive', async t => {
  const desktop = {...call('same'), arguments:JSON.stringify({action:'fill', text:'private-fill', observation:'private-ref'})};
  const ordinary = {...call('neighbor', 'other'), arguments:JSON.stringify({app:'keep-app', text:'keep-text'})};
  const replay = block => ({type:'function_call', namespace:'opennova', call_id:block.id,
    name:block.name, arguments:block.arguments, status:'completed'});
  const reasoning = {type:'reasoning', id:'keep-reasoning'};
  const old = llm.createAssistantMessage({content:[desktop, ordinary], source:{...source, replayState:{
    response:{format:'opennova-responses-v1', model:NOVA_MODEL},
    blocks:[{items:[reasoning, replay(desktop)]}, {items:[replay(ordinary)]}],
  }}});
  const current = {...call('same'), arguments:JSON.stringify({action:'read', app:'active-app'})};
  const active = llm.createAssistantMessage({content:[current], source:{...source, replayState:{
    response:{format:'opennova-responses-v1', model:NOVA_MODEL}, blocks:[{items:[replay(current)]}],
  }}});
  const request = options([user('past'), old, result('same', 'private-tree'), result('neighbor', 'keep-result'),
    user(), active, result('same', 'active-tree')]);
  const before = JSON.stringify(request);
  t.after(registerComputerVision(() => null, grants));
  const prepared = await ready(request);
  assert.doesNotMatch(JSON.stringify(prepared), /private-fill|private-ref|private-tree/);
  assert.equal(prepared.messages[5], active);
  assert.equal(prepared.messages[1].content[1], old.content[1]);
  assert.equal(prepared.messages[1].source.replayState.blocks[1], old.source.replayState.blocks[1]);
  const {input} = projectToolRequest(prepared, config.allowedTools);
  assert.deepEqual(input.slice(1, 4), [reasoning, {...replay(desktop), arguments:'{}'}, replay(ordinary)]);
  assert.equal(input[4].call_id, 'same');
  assert.match(input[4].output, /已隐藏/);
  assert.equal(input[5].output, 'keep-result');
  assert.deepEqual(input.at(-2), replay(current));
  assert.equal(input.at(-1).output, 'active-tree');
  let sent;
  await Array.fromAsync(chatCompletionChunks({id:'compatible', model:'fixture', baseUrl:'https://fixture.invalid/v1'},
    prepared, config, undefined, {fetchImpl:async (_, init) => {sent = JSON.parse(init.body); return stream();}}));
  const [first, second] = sent.messages.filter(m => m.role === 'assistant');
  assert.deepEqual(first.tool_calls.map(c => [c.id, c.function.arguments]), [['same','{}'],['neighbor',ordinary.arguments]]);
  assert.equal(second.tool_calls[0].function.arguments, current.arguments);
  assert.equal(JSON.stringify(request), before);
});

test('missing, clipped, unapproved or compacted desktop receipts cannot retain app names or typed text', async t => {
  const block = {...call('read'), arguments:'{"action":"read","app":"private-target"}'};
  const request = options([user(), assistant(block), result('read', 'authorized')]);
  t.after(registerComputerVision(() => null, details => grants(details) && details.receipt === 'authorized'));
  for (const current of [{...request, purpose:'compaction'}, {...request, tools:[]},
    options(request.messages.slice(0, 2)), options([user(), assistant(block), result('read', 'clipped')])]) {
    const prepared = await ready(current);
    assert.equal(prepared.messages[1].content[0].arguments, '{}');
    assert.doesNotMatch(JSON.stringify(projectToolRequest(prepared, config.allowedTools)), /private-target/);
  }
  const unrelated = options([user(), assistant({...call('read', 'other'), arguments:block.arguments}), result('read')]);
  assert.equal(await ready(unrelated), unrelated);
});
