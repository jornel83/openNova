// Loaded from the temporary lifecycleHost plugin patch in its child process only.
// Install the hook before evaluating host.mjs and its static dependencies.
import {registerHooks} from 'node:module';

const native = new URL('../../desktop/computer-native.mjs', import.meta.url).href;
const mock = new URL('./computer-fake-native.mjs', import.meta.url).href;
registerHooks({resolve(specifier, context, next) {
  const resolution = next(specifier, context);
  return resolution.url === native ? {url:mock, shortCircuit:true} : resolution;
}});
export const {name, inject, apply} = await import('./offline-bot.mjs');
