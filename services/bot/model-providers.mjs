import {join} from 'node:path';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {googleOAuthSettings} from '../agent/google-oauth.mjs';
import {modelCapabilities} from '../agent/model-capabilities.mjs';
import {ANTIGRAVITY_MODEL,NOVA_MODEL} from '../agent/model.mjs';
import {readJson,saveJson} from './tasks/agent-files.mjs';
import {accounts,modelCredentialFile} from '../agent/settings.mjs';

const betaData = accounts.profile === 'beta';
const allowEmpty = accounts.unified || betaData;

function checkProfile(ref) {
  if (ref.dataProfile === undefined ? accounts.profile === 'test' : ref.dataProfile !== accounts.profile)
    throw Error('model_provider_changed');
}

// Only for hashing a binding already held inside this profile's database.
// .109 hashed the exact JSON of the ref. Keep the scope on run specs and
// on every actual credential lookup. Test has no .109 records to preserve.
export function modelBindingRef(ref) {
  if (ref?.dataProfile === undefined) return ref;
  checkProfile(ref);
  if (accounts.profile === 'test') return ref;
  const {dataProfile,...binding}=ref;
  return binding;
}

const templates = new Map([
  ['chatgpt', {name:'ChatGPT', authType:'oauth', model:'gpt-6.3-astra'}],
  ['antigravity', {name:'Google AI Pro（Antigravity）', authType:'cli', model:ANTIGRAVITY_MODEL}],
  ['google', {name:'Google Gemini（Vertex AI）', authType:'oauth', model:'google/gemini-3.5-flash'}],
  ['deepseek', {name:'DeepSeek', authType:'apiKey', model:'deepseek-flash', baseUrl:'https://api.deepseek.com'}],
  ['openai', {name:'OpenAI', authType:'apiKey', model:'gpt-4.1', baseUrl:'https://api.openai.com/v1'}],
  ['compatible', {name:'OpenAI 兼容 API', authType:'apiKey', model:'', baseUrl:''}],
]);

function templateFor(id) {
  const template = templates.get(id);
  if (!template) throw Error('unknown_model_provider');
  return template;
}

function supportsThinking(id,model) {
  return id === 'deepseek' && modelCapabilities({id,model}).thinking;
}

function validThinking(id,model,source) {
  return !Object.hasOwn(source,'thinking') || (typeof source.thinking === 'boolean' && supportsThinking(id,model));
}

function thinkingSetting(id,model,value) {
  return supportsThinking(id,model) ? {thinking:value === true} : {};
}

function apiBase(value) {
  let url;
  try { url = new URL(value); } catch { throw Error('invalid_model_base_url'); }
  const loopback = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || value.length > 2048) {
    throw Error('invalid_model_base_url');
  }
  return url.href.replace(/\/+$/, '');
}

// The bot host is the sole writer. Workers read a complete file generation for
// each model call, including after a settings change or a bot restart.
export function createModelProviderStore(home) {
  const file = () => modelCredentialFile(home, 'model-providers.json');
  // Older main installations may have SIWC but no provider file. A first
  // login later in this session is not evidence of an earlier selection.
  const legacyLogin = accounts.unified && accounts.profile === 'main' &&
    existsSync(join(accounts.dataRoot,'auth/chatgpt-auth.json'));
  const legacyDefault = !allowEmpty || legacyLogin;
  const initialModel = legacyLogin ? NOVA_MODEL : templateFor('chatgpt').model;
  function read() {
    try {
      const state = readJson(file(), {activeProvider:legacyDefault?'chatgpt':null, entries:{chatgpt:{model:initialModel}}});
      if (!state?.entries?.chatgpt || (!(allowEmpty && state.activeProvider === null) &&
          (!templates.has(state.activeProvider) || !Object.hasOwn(state.entries, state.activeProvider)))) throw Error();
      // The first guest build stored 'chatgpt' as a placeholder for no
      // selection, including when removing a default API key. An OAuth
      // callback alone must never turn that placeholder into consent.
      if (state.activeProvider === 'chatgpt' &&
          (betaData ? state.betaChatGPTSelected !== true : accounts.unified && state.chatGPTSelected === false))
        state.activeProvider = null;
      for (const [id, entry] of Object.entries(state.entries)) {
        const template = templateFor(id);
        if (!entry || typeof entry.model !== 'string' || !/^[\w][\w.:/-]{0,199}$/.test(entry.model)) throw Error();
        if (!validThinking(id,entry.model,entry)) throw Error();
        if (Object.hasOwn(entry,'visualRevision') && (id !== 'deepseek' ||
            typeof entry.visualRevision !== 'string' || !/^[a-f0-9]{32}$/.test(entry.visualRevision))) throw Error();
        if (id === 'antigravity' && (entry.model !== template.model || Object.keys(entry).some(key => key !== 'model'))) throw Error();
        if (template.authType === 'apiKey' && (typeof entry.apiKey !== 'string' || !entry.apiKey)) throw Error();
        if (id === 'compatible' && apiBase(entry.baseUrl) !== entry.baseUrl) throw Error();
      }
      return state;
    } catch { throw Error('invalid_model_settings'); }
  }
  function snapshot(state = read()) {
    const providers = Array.from(templates, ([id, template]) => {
      const saved = state.entries[id], model = saved?.model ?? template.model;
      return {id, ...template, model, ...thinkingSetting(id,model,saved?.thinking),
        ...(id === 'compatible' ? {baseUrl:saved?.baseUrl ?? ''} : {}),
        configured:!!saved, active:id === state.activeProvider, hasApiKey:!!saved?.apiKey};
    });
    return {activeProvider:state.activeProvider, providers};
  }
  function persisted(state) {
    // .109 expects a valid id on disk even when no provider is selected.
    if (betaData) return {...state,activeProvider:state.activeProvider ?? 'chatgpt',
      betaChatGPTSelected:state.activeProvider === 'chatgpt'};
    if (accounts.unified && accounts.profile==='main') {
      const {chatGPTSelected,...rest}=state;
      return state.activeProvider===null ? {...rest,activeProvider:'chatgpt',chatGPTSelected:false} : rest;
    }
    return state;
  }
  function persist(state) {
    saveJson(file(),persisted(state));
    return snapshot(state);
  }
  function saveEntry(state,id,entry,activate) {
    if (id === 'deepseek') {
      // Scope new visual consent to one selection without changing historical run references.
      const previous = state.entries[id];
      if (!previous || entry.apiKey !== previous.apiKey || entry.model !== previous.model ||
          (entry.thinking === true) !== (previous.thinking === true) || (activate && state.activeProvider !== id)) {
        entry.visualRevision = randomBytes(16).toString('hex');
      } else if (previous.visualRevision) {
        entry.visualRevision = previous.visualRevision;
      }
    }
    state.entries[id] = entry;
    if (activate) state.activeProvider = id;
    return persist(state);
  }
  function configured(state,id,binding=state.entries[id]){
    const entry=state.entries[id];
    if(!entry)throw Error('model_provider_changed');
    const {model}=binding;
    return {id,...templateFor(id),model,...thinkingSetting(id,model,binding.thinking),
      ...(id==='compatible'?{baseUrl:entry.baseUrl}:{}),apiKey:entry.apiKey};
  }
  function selected(){
    const state=read();
    return state.activeProvider===null ? null : configured(state,state.activeProvider);
  }
  function active(){
    const provider=selected();
    if (!provider) throw Error('spark_beta_chat_model_required');
    return provider;
  }
  function endpointKey(provider){
    const target=provider.id==='google'?googleOAuthSettings(home).projectId:provider.baseUrl;
    // Desktop retry also checks this key. Keep pre-switch digests byte-for-byte when off.
    const binding=[provider.id,target];
    if(provider.thinking === true) binding.push('thinking');
    return createHash('sha256').update(JSON.stringify(binding)).digest('hex');
  }
  return {
    snapshot:() => snapshot(),
    // Persist the unselected state before SIWC can create its first pending
    // registration. A restart after cancellation must not enable ChatGPT.
    prepareChatGPTLogin() {
      if (!accounts.unified || accounts.profile!=='main' || legacyDefault || existsSync(file())) return;
      // The launcher can also start a native login child. Never replace a
      // provider that the host saved concurrently with that child.
      try {
        mkdirSync(home,{recursive:true,mode:0o700});
        writeFileSync(file(),JSON.stringify(persisted(read())),{flag:'wx',mode:0o600});
      } catch (error) { if (error.code!=='EEXIST') throw Error('invalid_model_settings'); }
    },
    // Private transport input. Only snapshot() may cross the HTTP boundary.
    active, selected,
    visualRevision() {
      const state = read();
      return state.activeProvider === 'deepseek' ? state.entries.deepseek.visualRevision ?? null : null;
    },
    // Bind the model and its thinking mode for this run. Resolve credentials privately at use time.
    activeRef(){
      const provider=active();
      return {id:provider.id,model:provider.model,endpointKey:endpointKey(provider),
        ...(provider.thinking === true ? {thinking:true} : {}),
        ...(accounts.unified?{dataProfile:accounts.profile}:{})};
    },
    resolveRef(ref){
      const state=read();
      // Old main and Beta runs have no profile field. Their saved bot home
      // is checked above. Newly created runs cannot move across profiles.
      checkProfile(ref);
      if (allowEmpty && ref.id==='chatgpt' && state.activeProvider!=='chatgpt') throw Error('model_provider_changed');
      // A missing flag in an old run means off, even if the user enabled it later.
      if(typeof ref.model!=='string'||!/^[\w][\w.:/-]{0,199}$/.test(ref.model))
        throw Error('model_provider_changed');
      if(!validThinking(ref.id,ref.model,ref)) throw Error('model_provider_changed');
      const provider=configured(state,ref.id,ref);
      if(ref.endpointKey!==endpointKey(provider) ||
          (ref.id === 'antigravity' && ref.model !== state.entries[ref.id].model)) throw Error('model_provider_changed');
      return provider;
    },
    save(input) {
      const {id} = input;
      const template = templateFor(id), state = read(), previous = state.entries[id];
      const model = (input.model ?? previous?.model ?? template.model);
      if (typeof model !== 'string' || !/^[\w][\w.:/-]{0,199}$/.test(model.trim())) throw Error('invalid_model_name');
      const entry = {model:model.trim()};
      if (Object.hasOwn(input,'visualRevision') || !validThinking(id,entry.model,input)) throw Error('invalid_model_settings');
      Object.assign(entry,thinkingSetting(id,entry.model,input.thinking ?? previous?.thinking));
      if (id === 'antigravity' && (entry.model !== template.model ||
          Object.keys(input).some(key => !['id','active','model'].includes(key)))) throw Error('invalid_model_settings');
      if (template.authType === 'apiKey') {
        const previousUrl = previous?.baseUrl ?? template.baseUrl;
        const baseUrl = apiBase(input.baseUrl ?? previousUrl);
        if (id !== 'compatible' && baseUrl !== template.baseUrl) throw Error('invalid_model_base_url');
        if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw Error('invalid_model_api_key');
        const apiKey = input.apiKey?.trim() || (baseUrl === previousUrl ? previous?.apiKey : '');
        if (!apiKey) throw Error('model_api_key_required');
        if (apiKey.length > 8192 || /[^\x21-\x7e]/.test(apiKey)) throw Error('invalid_model_api_key');
        Object.assign(entry, {apiKey}, id === 'compatible' ? {baseUrl} : {});
      }
      return saveEntry(state,id,entry,input.active === true);
    },
    activate(id) {
      templateFor(id);
      const state = read();
      if (id === 'google' && !state.entries.google) state.entries.google = {model:templateFor(id).model};
      if (!state.entries[id]) throw Error('model_provider_not_configured');
      return saveEntry(state,id,state.entries[id],true);
    },
    remove(id, fallbackProvider) {
      templateFor(id);
      if (id === 'chatgpt') throw Error('default_provider_remove');
      const state = read();
      if (state.activeProvider === id) {
        if (fallbackProvider !== (allowEmpty ? null : 'chatgpt')) throw Error('active_provider_remove');
        state.activeProvider = fallbackProvider;
      }
      delete state.entries[id];
      return persist(state);
    },
  };
}
