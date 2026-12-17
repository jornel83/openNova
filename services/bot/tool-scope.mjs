/** Filter the actual root that Harness snapshots before each model step. */
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

export async function installToolScope(ctx,harnessRoot,permits,{visible=()=>true}={}) {
  const {AgentToolRegistry,NativeToolRegistry}=await import(pathToFileURL(join(harnessRoot,'packages/core/tools/lib/pipeline.js')));
  // Host registries receive the current native root, including preset plugins.
  // Never look up ctx.tools from inside a registry (that would recurse).
  const root=new NativeToolRegistry(),selected=new AgentToolRegistry();
  selected.include(root);
  function select(agent) {
    if(agent)selected.set(agent,root.getAll(agent).filter(t=>permits(agent,t.name)&&visible(t.name)).map(t=>t.name));
    return selected.getAll(agent);
  }
  ctx.tools.setHosts({
    register:tool=>root.register(tool),
    include:source=>root.include(source),
    getAll:select,
    get:(name,agent)=>agent&&!permits(agent,name)?undefined:selected.get(name,agent),
  });
  // Unknown and stale entries can otherwise reach a tools/execute wrapper
  // before the native body checks its definition.
  ctx.tools.guard(exec=>exec.agent&&exec.definition&&permits(exec.agent,exec.name)
    ?undefined:'Tool unavailable for this session.');
  return select;
}

/** Run one host-authorized operation outside a model step, without a model log. */
export async function executeTool(tools,{agent,name,args,callId,signal}) {
  const calls=[{type:'tool-call',id:callId,name,arguments:JSON.stringify(args)}];
  const {results}=await tools.execute({agent,signal,calls});
  if(results.length!==1||results[0].callId!==callId)throw Error('tool_result_mismatch');
  return results[0].result;
}
