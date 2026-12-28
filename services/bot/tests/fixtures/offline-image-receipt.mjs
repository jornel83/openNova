import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {ROOT} from '../../../runtime/sources.mjs';
import {Operations} from '../../operations.mjs';
import {createImageGenerator} from '../../images/generator.mjs';
import {createWorkContext} from '../../desktop/context.mjs';

export function attachLegacyImage(f,hostEnv,shim){
  // Prepare historical receipts with the original worker in the same isolated
  // database. An authenticated daemon API is not interactive UI consent.
  f.legacyImage=async(id,args)=>{
    const {state}=await f.api('/projects');
    const {projectId}=state,{project}=await f.api('/project-detail',{projectId});
    const context=createWorkContext({});
    context.restore((await f.api('/snapshot')).workContext);
    const ops=new Operations({home:f.home,workspace:f.workspace});
    const request={id,projectId,binding:{...state,cwd:project.workspace,context:context.capture()}};
    const payload='lifecycle:'+JSON.stringify({name:'image_generate',arguments:args});
    ops.submit(id,payload,'voice',context.capture(),{projectId,binding:request.binding});
    const generator=createImageGenerator({home:f.home,ops,context,projects:{state:()=>state,saveContext(){}},getRequest:()=>request,
      runner:envelope=>{
        const result=spawnSync(shim,['-I','-B',join(ROOT,'tools/image/tool.py'),'--request','-'],{
          env:{...hostEnv,HOME:f.home,PATH:process.env.PATH},encoding:'utf8',input:JSON.stringify(envelope),timeout:20000});
        assert.equal(result.status,0,result.stderr);
        return JSON.parse(result.stdout).result;
      }});
    try{
      const image=await generator.generate(args,{callId:'original'});
      assert.equal(image.status,'completed',JSON.stringify(image));
      ops.finish(id,{status:'completed'});
      await f.api('/image-select',{operationId:image.id,expectedProject:state});
      return image;
    }finally{await generator.close();ops.close();}
  };
  return f;
}
