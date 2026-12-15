// Route the isolated test project's Vertex endpoint to the loopback model double.
import {apply as registerProvider,inject,name} from '../../../agent/provider.mjs';
export {inject,name};
export async function apply(ctx,config){
  const original=globalThis.fetch;
  const target='https://aiplatform.googleapis.com/v1/projects/reader-test/locations/global/endpoints/openapi/chat/completions';
  const intercept=(input,options)=>{
    if(String(input)===target)return original(process.env.NOVA_TEST_VERTEX_ENDPOINT,options);
    if(!['localhost','127.0.0.1','[::1]'].includes(new URL(String(input)).hostname))throw Error('unexpected_external_test_request');
    return original(input,options);
  };
  globalThis.fetch=intercept;
  ctx.effect(()=>()=>{if(globalThis.fetch===intercept)globalThis.fetch=original;});
  await registerProvider(ctx,config);
}
