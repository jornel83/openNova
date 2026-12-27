import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runImageGenerator} from '../images/runner.mjs';
import {sparkApiControl,sparkConnection} from '../images/spark-api.mjs';
import {checkVedaMemory,videoSparkConnection} from '../skills/video-spark.mjs';

test('guest and disconnected guest never reuse SSH for a historical image, series or video',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-guest-transport-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const credentials=join(home,'credentials'),operationId='op1';
  mkdirSync(credentials,{mode:0o700});
  mkdirSync(join(home,operationId));
  const file=join(credentials,'spark-api.json');
  const connect=userId=>writeFileSync(file,JSON.stringify({userId,endpoint:'https://spark.example.ts.net:9443',
    instanceId:'a'.repeat(32),token:'b'.repeat(64)}),{mode:0o600});
  const provider='minimax-h3-veda',task_id='veda_'+'1'.repeat(32);
  const follow={home,provider,args:{task_id,output_dir:home},record:{}};
  writeFileSync(join(home,'task.json'),JSON.stringify({host:'original',id:task_id,provider}));
  writeFileSync(join(home,operationId,'operation.json'),JSON.stringify({operationId,tool:'image_generate',
    generation:{provider:'spark',taskId:'h3-image-'+'0'.repeat(32)},sparkHost:'original'}));
  const image=context=>runImageGenerator({tool:'image_generate',arguments:{provider:'spark'},
    context:{stateDir:home,...context}},{home,recoverOnly:true});
  connect('guest_'+'c'.repeat(32));
  for(const disconnected of [false,true]){
    if(disconnected)await sparkApiControl('/media-credential-clear',{provider:'spark'},home);
    for(const attempt of [()=>image({operationId}),()=>image({operationId:'op2',sparkSeries:{leaderOperationId:operationId}}),
      ()=>videoSparkConnection(follow),()=>checkVedaMemory(home,follow.record)]){
      assert.throws(attempt,/spark_api_legacy_denied/);
    }
    if(disconnected)assert.throws(()=>sparkConnection(home),/spark_api_disconnected/);
  }
  connect('owner');
  assert.equal(videoSparkConnection(follow),null);
});
