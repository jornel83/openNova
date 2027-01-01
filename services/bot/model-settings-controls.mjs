import {getAntigravityExecutable} from '../agent/antigravity.mjs';
import {accounts as accountSpace,friendsBeta,refreshHarnessProxy} from '../agent/settings.mjs';

/** The browser receives provider metadata. Credentials stay with the model runtime. */
export const modelSettingsRoutes = [
  'model-settings', 'model-provider-save', 'model-provider-activate', 'model-provider-remove',
  'model-oauth-start', 'model-oauth-status', 'model-oauth-cancel', 'model-chatgpt-account-select',
];

const oauthProvider = id => id === 'chatgpt' || id === 'google';

export function createModelSettingsControls({store, oauth, googleSettings, exclusive, antigravityExecutable=getAntigravityExecutable}) {
  async function view() {
    const {connected,accountLabel,accounts=[]} = await oauth.chatGPTConnection();
    const google = googleSettings();
    const {activeProvider, providers} = store.snapshot();
    const disconnected = (accountSpace.unified || friendsBeta) && activeProvider === 'chatgpt' && !connected;
    return {
      activeProvider: disconnected ? null : activeProvider,
      providers: providers.map(provider => {
        if (provider.id === 'chatgpt') return {...provider, active:provider.active && !disconnected,
          connected, accounts, ...(accountLabel ? {accountLabel} : {})};
        if (provider.id === 'antigravity') return {...provider, installed:!!antigravityExecutable()};
        if (provider.id === 'google') return {
          ...provider, configured:provider.configured || google.connected,
          connected:google.connected, clientId:google.clientId, projectId:google.projectId,
          hasClientSecret:google.hasClientSecret,
        };
        return provider;
      }),
    };
  }

  async function requireConnection(id) {
    if (id === 'antigravity' && !antigravityExecutable()) throw Error('antigravity_cli_missing');
    if (oauthProvider(id) && !await oauth.connected(id)) throw Error('model_authorization_required');
  }

  return async (path, body) => {
    if (body && Object.hasOwn(body,'thinking') &&
        (path !== '/model-provider-save' || body.id !== 'deepseek' || typeof body.thinking !== 'boolean'))
      throw Error('invalid_model_settings');
    switch (path) {
      case '/model-settings':
        return view();
      case '/model-oauth-start': {
        const {id, ...options} = body;
        if (!oauthProvider(id)) throw Error('invalid_model_settings');
        await refreshHarnessProxy(id);
        if (id==='chatgpt') store.prepareChatGPTLogin?.();
        return oauth.start(id, options);
      }
      case '/model-oauth-status':
        return oauth.status(body.flowId,body.id);
      case '/model-oauth-cancel': {
        const result = await oauth.cancel(body.flowId,body.id);
        return {...result, cancelled:result.error === 'oauth_cancelled'};
      }
      case '/model-chatgpt-account-select':
        await exclusive(() => oauth.selectChatGPTAccount(body.profileId));
        break;
      case '/model-provider-save':
        await exclusive(async () => {
          if (body.active) await requireConnection(body.id);
          store.save(body);
        });
        break;
      case '/model-provider-activate':
        await exclusive(async () => {
          await requireConnection(body.id);
          store.activate(body.id);
        });
        break;
      case '/model-provider-remove':
        await exclusive(async () => {
          store.remove(body.id, body.fallbackProvider);
          if (body.id === 'google') await oauth.disconnectGoogle();
        });
        break;
      default:
        throw Error('unknown_route');
    }
    return view();
  };
}
