/** Run the guest adapter and file reader under a fresh HOME with no live transport. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';

function fixture(root){
  const files=['upstream.lock.json','services/bot/friends-beta.mjs','services/bot/tasks/agent-files.mjs',
    'services/bot/model-providers.mjs','services/bot/model-settings-controls.mjs'];
  for(const dir of ['services/agent','services/runtime']){
    for(const name of readdirSync(join(ROOT,dir)))if(name.endsWith('.mjs'))files.push(join(dir,name));
  }
  for(const file of files){
    mkdirSync(dirname(join(root,file)),{recursive:true});
    copyFileSync(join(ROOT,file),join(root,file));
  }
  mkdirSync(join(root,'packaging/macos'),{recursive:true});
  writeFileSync(join(root,'packaging/macos/friends-beta.json'),'{"version":2,"chatgptOAuth":true}');
  return root;
}

test('Beta chat and vision require deliberate selection and stay separate from the saved API key',t=>{
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'nova-beta-models-')));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const home=join(temp,'home'),data=join(home,'Library/Application Support/OpenNova Beta');
  mkdirSync(join(data,'bot'),{recursive:true});
  const bundle=process.env.OPENNOVA_TEST_BETA_PAYLOAD;
  const cwd=bundle?join(realpathSync(bundle),'Contents/Resources/app'):fixture(join(temp,'app'));
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {join} from 'node:path';
    import {existsSync} from 'node:fs';
    import {setImmediate as tick} from 'node:timers/promises';
    import {loadSettings,friendsBeta} from './services/agent/settings.mjs';
    import {NOVA_MODEL,NOVA_PROVIDER} from './services/agent/model.mjs';
    import {createSubscriptionAdapter} from './services/agent/provider.mjs';
    import {createModelOAuth} from './services/agent/model-oauth.mjs';
    import {createProviderFileReader} from './services/agent/provider-file-reader.mjs';
    import {createNativeFileReader} from './services/agent/native-file-reader.mjs';
    import {createModelProviderStore} from './services/bot/model-providers.mjs';
    import {createModelSettingsControls} from './services/bot/model-settings-controls.mjs';
    globalThis.fetch=assert.fail;
    const data=process.env.OPENNOVA_APP_DATA,home=join(data,'bot');
    assert.equal(friendsBeta,true);
    assert.equal(loadSettings().storageDir,join(data,'auth'));
    const empty=createModelOAuth({home});
    assert.deepEqual(await empty.chatGPTConnection(),{connected:false,accounts:[]});
    empty.close();
    const calls=[];
    let active;
    const client={
      listProfiles:async()=>active?[active]:[],getSession:async()=>active,
      async streamItems(request){
        assert.ok(active);
        calls.push(request);
        const vision=request.input[0].content[0].type==='input_image';
        const text=vision?JSON.stringify({status:'read',content:'picture',limitation:null}):'reply';
        return {output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text}]}]};
      },
    };
    const oauth=createModelOAuth({home,clientFactory:({openBrowser}={})=>({...client,async signIn(){
      openBrowser('https://auth.openai.com/authorize');
      active={id:'test',label:'Test',active:true,sharing:true,status:'connected'};
      return active;
    }})});
    const store=createModelProviderStore(home);
    const handle=createModelSettingsControls({store,oauth,exclusive:fn=>fn(),googleSettings:()=>({}),antigravityExecutable:()=>null});
    const adapter=createSubscriptionAdapter({LlmAdapter:class {},LlmError:{fromFailure:({code})=>Error(code)}},
      client,{modelProviderHome:home,enableTools:true,allowedTools:[]});
    const prepare=()=>adapter.prepareCall(NOVA_PROVIDER,NOVA_MODEL);
    assert.equal((await adapter.listModels(NOVA_PROVIDER))[0].name,'unconfigured');
    await assert.rejects(prepare(),/spark_beta_chat_model_required/);
    const id='chatgpt';
    const {flowId}=await handle('/model-oauth-start',{id});
    await tick();
    assert.equal((await handle('/model-oauth-status',{id,flowId})).status,'connected');
    assert.equal((await handle('/model-settings',{})).activeProvider,null);
    await assert.rejects(prepare(),/spark_beta_chat_model_required/);
    assert.equal(calls.length,0);
    await handle('/model-provider-activate',{id});
    const ref=store.activeRef();
    const call=await prepare();
    assert.deepEqual(call.model.inputModalities,['text','image']);
    const result=await Array.fromAsync(call.stream({model:NOVA_MODEL,
      messages:[{role:'user',content:[{type:'text',text:'question'}]}]}));
    assert.equal(result.find(chunk=>chunk.type==='text-delta').text,'reply');
    assert.equal(calls[0].input[0].content,'question');
    const read=createProviderFileReader({getProvider:ref=>store.resolveRef(ref),modelProviderHome:home,
      readChatGPT:createNativeFileReader({clientFactory:()=>Promise.resolve(client)}),prepareDocument:assert.fail});
    const input={bytes:Buffer.from('image'),mime:'image/png',filename:'sample.png',question:'describe',
      requireVision:true,providerRef:ref};
    const picture=await read(input);
    assert.equal(picture.readerProvider,id);
    assert.equal(picture.content,'picture');
    assert.equal(calls[1].input[0].content[0].image_url,'data:image/png;base64,'+input.bytes.toString('base64'));
    assert.deepEqual(calls.map(request=>request.model),['gpt-6.3-astra','gpt-6.3-astra']);
    await handle('/model-provider-save',{id:'openai',apiKey:'fixture-only',active:true});
    assert.equal(createModelProviderStore(home).active().id,'openai');
    await assert.rejects(read(input),/model_provider_changed/);
    assert.equal(calls.length,2);
    assert.ok(!existsSync(process.env.OPENNOVA_SIWC_STORAGE));
    oauth.close();
  `],{cwd,encoding:'utf8',timeout:20000,env:{HOME:home,TMPDIR:home,OPENNOVA_PACKAGED:'1',
    OPENNOVA_APP_DATA:data,OPENNOVA_SIWC_STORAGE:join(temp,'other-profile')}});
  assert.equal(result.status,0,result.stderr||String(result.error));
});
