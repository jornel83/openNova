import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const page = readFileSync(new URL('../xiaozhi-station.html', import.meta.url), 'utf8');
const script = page.match(/<script>([\s\S]+?)<\/script>/)[1];
const ready = {network:'ready', host:'xiaozhi-mac.local', port:60908, paired:true,
  lastBootAt:1727000000000, lastAuthAt:1727000002000, lastRejection:null,
  wifi:'standby', phase:'standby', connected:false, muted:false};
const flush = () => new Promise(resolve => setImmediate(resolve));

async function openPanel(initial = ready) {
  const ui = Object.fromEntries(Array.from(page.matchAll(/<[^<>]* id="(\w+)"[^>]*>/g), ([tag,id]) =>
    [id, {hidden:tag.includes(' hidden'), disabled:tag.includes(' disabled'), textContent:'',
      setAttribute(key,value) { this[key] = value; }, focus() {}, select() { this.selected = true; }}]));
  const events = {}, timers = new Map(), calls = [];
  const listen = (event,fn) => { events[event] = fn; };
  const document = {getElementById:id => ui[id], addEventListener:listen};
  const app = {ui, calls, events, document, data:initial, setup:null, copied:null,
    tick(ms = 1000) {
      const timer = timers.get(ms);
      assert.ok(timer);
      timers.delete(ms);
      return timer();
    }};
  runInNewContext(script, {
    document, window:{addEventListener:listen}, URL, AbortSignal,
    navigator:{clipboard:{writeText(text) { app.copied = text; if (app.denyCopy) throw Error(); }}},
    setTimeout(fn,ms) { timers.set(ms,fn); return ms; },
    clearTimeout(id) { timers.delete(id); },
    async fetch(path,options) {
      calls.push({path,options});
      const value = path === '/setup' ? app.setup : app.data;
      return {ok:Boolean(value), json:async () => value};
    }
  });
  await flush();
  return app;
}

test('service readiness, pairing and previous successful authentication do not imply a live connection', async () => {
  const app = await openPanel();
  const {ui} = app;
  assert.equal(ui.network.textContent, '已就绪');
  assert.equal(ui.paired.textContent, '已配对');
  assert.equal(ui.auth.textContent, new Date(ready.lastAuthAt).toLocaleString('zh-CN',{hour12:false}));
  assert.equal(ui.connection.textContent,'未连接');
  assert.equal(ui.end.disabled,true);
  assert.equal(ui.title.textContent,'等待唤醒');
  for (const [phase,title] of Object.entries({connecting:'正在连接',listening:'正在聆听',
    thinking:'正在处理',playing:'正在播报',resuming:'等待追问',closing:'正在结束'})) {
    app.data = {...ready,phase,connected:true};
    await app.tick();
    assert.equal(ui.title.textContent,title);
    assert.equal(ui.end.disabled,phase === 'closing');
  }
});

test('controls post once, ignore stale polls and explain muted rejections', async () => {
  const app = await openPanel({...ready,phase:'listening',connected:true});
  const {ui} = app;
  const stale = Promise.withResolvers();
  app.data = stale.promise;
  const pending = app.tick();
  await flush();
  app.data = {...ready,phase:'muted',muted:true,lastRejection:'muted'};
  const mute = ui.toggle.onclick();
  assert.ok(ui.end.disabled && ui.toggle.disabled);
  await mute;
  stale.resolve(ready);
  await pending;
  assert.match(ui.hint.textContent,/已向小智发送“麦克风已关闭”提示.*重新唤醒/);
  assert.ok(ui.end.disabled);
  app.data = ready;
  await ui.toggle.onclick();
  app.data = {...ready,phase:'thinking',connected:true};
  await app.tick();
  app.data = ready;
  await ui.end.onclick();
  assert.ok(ui.end.disabled);
  assert.deepEqual(app.calls.map(call => call.path),['/status','/status','/mute','/unmute','/status','/end']);
  for (const {path,options} of app.calls) {
    assert.equal(options.method,path === '/status' ? 'GET' : 'POST');
    assert.equal(options.headers['X-Voice-Control'],'1');
    assert.equal(options.mode,'same-origin');
    assert.equal(options.cache,'no-store');
  }
});

test('network and control failures allow recovery without repeating a POST', async () => {
  const app = await openPanel();
  const {ui} = app;
  app.data = null;
  await ui.toggle.onclick();
  assert.match(ui.error.textContent,/未确认/);
  assert.equal(ui.toggle.textContent,'重试');
  assert.ok(ui.end.disabled && ui.reveal.disabled);
  app.data = {...ready,phase:'waiting',wifi:'waiting',paired:false,lastAuthAt:null};
  await ui.toggle.onclick();
  assert.equal(app.calls.at(-1).path,'/status');
  assert.equal(ui.auth.textContent,'暂无记录');
  for (const network of ['offline','binding','port-busy','address-mismatch','error']) {
    app.data = {...ready,network,muted:true,phase:'muted'};
    await app.tick();
    assert.ok(ui.issue.textContent && ui.reveal.disabled && ui.toggle.disabled);
  }
  app.data = {...ready,wifi:'wifi-mismatch'};
  await app.tick();
  assert.match(ui.hint.textContent,/重新获取配置/);
  assert.equal(ui.reveal.disabled,false);
});

test('setup requires a click, can retry, handles clipboard denial and clears the URL after 60 seconds', async () => {
  const app = await openPanel();
  const {ui} = app;
  assert.deepEqual(app.calls.map(call => call.path),['/status']);
  await ui.reveal.onclick();
  assert.match(ui.setupError.textContent,/重试/);
  assert.equal(ui.reveal.disabled,false);
  app.setup = {url:'http://xiaozhi-mac.local:60908/m0/sample'};
  await ui.reveal.onclick();
  const {path,options} = app.calls.at(-1);
  assert.equal(path,'/setup');
  assert.equal(options.method,'POST');
  assert.equal(options.headers['X-Voice-Control'],'1');
  assert.equal(ui.private.hidden,false);
  assert.equal(ui.url.value,app.setup.url);
  await ui.copy.onclick();
  assert.equal(app.copied,app.setup.url);
  app.denyCopy = true;
  await ui.copy.onclick();
  assert.equal(ui.url.selected,true);
  await app.tick();
  assert.equal(ui.url.value,app.setup.url);
  await app.tick(60000);
  assert.equal(ui.url.value,'');
  assert.equal(ui.private.hidden,true);
});

test('late private responses cannot reopen a hidden or collapsed guide', async () => {
  const app = await openPanel();
  for (const hide of [() => app.ui.guide.ontoggle(), () => app.events.pagehide(),
    () => { app.document.hidden = true; app.events.visibilitychange(); }]) {
    const delayed = Promise.withResolvers();
    app.setup = delayed.promise;
    const request = app.ui.reveal.onclick();
    hide();
    delayed.resolve({url:'http://xiaozhi-mac.local:60908/m0/sample'});
    await request;
    assert.equal(app.ui.private.hidden,true);
    assert.equal(app.ui.url.value,'');
  }
});

test('initial setup and configured states are visible even when muted', async () => {
  const app = await openPanel({...ready,muted:true,phase:'muted',wifi:'waiting',paired:false,
    lastBootAt:null,lastAuthAt:null});
  assert.equal(app.ui.title.textContent,'已闭麦');
  assert.match(app.ui.hint.textContent,/首次使用/);
  app.data = {...ready,muted:true,phase:'muted',wifi:'configured',lastAuthAt:null};
  await app.tick();
  assert.match(app.ui.hint.textContent,/已下发配置/);
  assert.equal(app.ui.auth.textContent,'暂无记录');
  app.setup = {url:'http://other.invalid:60908/m0/sample'};
  await app.ui.reveal.onclick();
  assert.equal(app.ui.private.hidden,true);
  assert.equal(app.ui.url.value,'');
  assert.match(app.ui.setupError.textContent,/重试/);
});
