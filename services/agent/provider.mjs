/** External Cordis provider; the Harness continues to own history and turn settlement. */
import {NOVA_MODEL,NOVA_MODEL_NAME,NOVA_PROVIDER,isGoogleNeon} from './model.mjs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createClient } from './chatgpt.mjs';
import { responseChunks } from './provider-core.mjs';
import { responseToolChunks } from './responses-protocol.mjs';
import {chatImageTarget,prepareVisionRequest,supportsChatImages} from './chat-vision.mjs';
import {chatCompletionChunks} from './chat-completions.mjs';
import {createModelProviderStore} from '../bot/model-providers.mjs';
import {accounts,friendsBeta,refreshHarnessProxy} from './settings.mjs';
import {errorEvent} from './errors.mjs';
import {toolFailureMessage} from './tool-diagnostic.mjs';
import {MODEL_RETRY_POLICY} from './model-retry.mjs';
import {randomUUID} from 'node:crypto';

export const name = 'opennova-chatgpt';
export const inject = ['llm'];

export async function apply(ctx, config) {
  if (!config?.harnessRoot) throw new Error('harnessRoot_required');
  await refreshHarnessProxy();
  const llm = await import(pathToFileURL(join(config.harnessRoot, 'packages/llm/llm/lib/index.js')).href);
  let session;
  const getClient = () => session ??= createClient({capabilities:config.enableTools?'tools':'text'}).catch(error => {
    session = undefined;
    throw error;
  });
  const client = {
    streamItems:async request => (await getClient()).streamItems(request),
    streamResponse:async request => (await getClient()).streamResponse(request),
  };
  const filter=config.requestFilter?(await import(pathToFileURL(config.requestFilter).href)).filterRequest:options=>options;
  ctx.effect(() => ctx.llm.registerAdapter([NOVA_PROVIDER], createSubscriptionAdapter(llm,client,config,filter,
    frame=>ctx.emit('opennova/reply-stream',frame),()=>ctx.get('attachments'))));
}

export function createSubscriptionAdapter({LlmAdapter,LlmError},client,config,filter=options=>options,onPreview,getAttachments=()=>undefined){
  const store = config.modelProviderHome && createModelProviderStore(config.modelProviderHome);
  const pinned = config.pinModelProvider && (config.modelProviderRef ? store.resolveRef(config.modelProviderRef) : store?.active());
  const selection = (catalog=false) => {
    if (pinned) return pinned;
    if (store) {
      // The Harness queries capabilities before a fresh profile has a model.
      // A catalog entry cannot authorize an actual request.
      if (catalog) return store.selected() ?? {id:'unconfigured',model:'unconfigured'};
      return store.active();
    }
    if (accounts.unified || friendsBeta) throw Error('spark_beta_chat_model_required');
    return {id:'chatgpt',model:NOVA_MODEL};
  };
  return new class SubscriptionAdapter extends LlmAdapter {
    imageRequestTarget(_provider,_model,image) {
      return chatImageTarget(image);
    }
    providerRetryPolicy(provider){
      return provider===NOVA_PROVIDER?MODEL_RETRY_POLICY:undefined;
    }
    info(provider,id=NOVA_MODEL,selected=selection(true)) {
      const budget=config.modelBudget;
      const defaultMaxTokens=isGoogleNeon(selected) && budget?.googleNeonDefaultMaxTokens!==undefined
        ? budget.googleNeonDefaultMaxTokens : budget?.defaultMaxTokens;
      const name=selected.id==='chatgpt'&&selected.model===NOVA_MODEL ? NOVA_MODEL_NAME : selected.model;
      return {provider,id,name,inputModalities:config.enableTools&&supportsChatImages(selected)?['text','image']:['text'],
        ...(budget?{context:{contextWindow:budget.contextWindow},defaultMaxTokens}:{})};
    }
    async listModels(provider) {
      return [this.info(provider)];
    }
    async resolveModel(provider, model) {
      if (model !== NOVA_MODEL) throw new Error('unsupported_model');
      return this.info(provider,model);
    }
    async prepareCall(provider,model) {
      if (model !== NOVA_MODEL) throw Error('unsupported_model');
      const selected = selection();
      return {model:this.info(provider,model,selected),stream:options=>this.stream(options,selected)};
    }
    async *stream(options,selected=selection()) {
      try{
        await refreshHarnessProxy(selected.id);
        // Antigravity owns its agent loop. Internal model calls must never send its tasks to an API.
        if(selected.id==='antigravity')throw Error('antigravity_host_tools_unsupported');
        const filtered=filter(options,config,selected);
        if(filtered.model!==NOVA_MODEL)throw Error('unsupported_model');
        const computerVision=config.enableTools && config.allowedTools?.includes('computer_use');
        const request=await prepareVisionRequest(filtered,selected,getAttachments(),{computerVision});
        const attemptId=randomUUID();
        const preview=onPreview?event=>onPreview({sessionId:options.sessionId,purpose:options.purpose,attemptId,...event}):undefined;
        if(selected.id!=='chatgpt') yield* chatCompletionChunks(selected,request,config,preview);
        else if(config.enableTools) yield* responseToolChunks(client,request,config.allowedTools,preview,{enabled:config.replyMode!=='settled'},selected.model);
        else yield* responseChunks(client,request,selected.model,preview);
      }catch(error){
        // Native LlmError preserves safe provider facts through finish and turn/end.
        const diagnostic=errorEvent(error,'conversation');
        const {code,status,requestId,providerRetryAfterMs}=diagnostic;
        const unavailable = status===503 && (selected.id!=='chatgpt' || ['api_error','server_error','model_service_unavailable','subscription_sharing_usage_unavailable'].includes(code));
        const failureCode=unavailable?'model_service_unavailable':code==='model_service_unavailable'?'agent_runtime_failed':code;
        const message=failureCode==='unsupported_tools'?toolFailureMessage(diagnostic):failureCode;
        throw LlmError.fromFailure({message,code:failureCode,status,requestId,providerRetryAfterMs});
      }
    }
  }();
}
