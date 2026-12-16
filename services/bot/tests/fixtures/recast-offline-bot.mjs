// The lifecycle child uses the real Host, both recast tools and the published
// storyboard validator. Replace the Python and Spark boundary before import.
import {registerHooks} from 'node:module';

const frames = new URL('../../tasks/recast-frames.mjs', import.meta.url).href;
const fixture = new URL('./recast-offline-media.mjs', import.meta.url).href;
registerHooks({resolve(specifier, context, next) {
  const resolution = next(specifier, context);
  if (resolution.url !== frames || context.parentURL === fixture) return resolution;
  return {url:fixture, shortCircuit:true};
}});
export const {name, inject, apply} = await import('./offline-bot.mjs');
