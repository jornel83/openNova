import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createRecastFrames} from '../tasks/recast-frames.mjs';

test('still edits choose a real Spark size from template frames and keep Veda jobs independent',async t=>{
  const ffmpeg=process.env.OPENNOVA_BIN_DIR ? join(process.env.OPENNOVA_BIN_DIR,'ffmpeg') : 'ffmpeg';
  const python=process.env.OPENNOVA_PORTRAIT_PYTHON||process.env.OPENNOVA_PYTHON||'python3';
  if(spawnSync(ffmpeg,['-version'],{stdio:'ignore'}).status!==0||
      spawnSync(python,['-B','-c','import PIL'],{stdio:'ignore'}).status!==0){
    t.skip('frame extraction requires FFmpeg and Pillow');
    return;
  }
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-frame-size-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'work');
  mkdirSync(join(root,'inputs'),{recursive:true});
  const picture=(path,size)=>execFileSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i',
    'color=blue:s='+size,'-frames:v','1','-threads','1','-y',path]);
  const dimensions=bytes=>bytes.readUInt32BE(16)+'x'+bytes.readUInt32BE(20);
  const args={before:'inputs/before.png',after:'inputs/after.png'};
  picture(join(root,args.before),'90x160');
  picture(join(root,args.after),'90x160');
  function template(key){
    const template='inputs/'+key+'.mp4';
    picture(join(root,template),key);
    return {root,projectId:'P',key,args:{...args,template}};
  }

  const shot={shotId:'opening',frameIndex:0,portrait:'after',purpose:'wardrobe'};
  const still={geometry:'still',check(){},waitMs:0};
  const calls=[],reads=[];
  let incorrectSize=false;
  const opts={home,getRuntime:()=>({version:'test'}),async readNative({bytes,question}){
    reads.push({template:dimensions(bytes),question});
    return {status:'read',content:JSON.stringify({label:'开场',overview:'The portrait is centered.',
      changes:'the setting',details:'Natural light fills the room.',motionPrompt:'眨眼',exclude:[]})};
  },async runner({tool,arguments:input,context:{operationId,binding}}){
    const {references,size,model,provider}=input;
    assert.equal(model,'minimax-h3-image');
    assert.equal(provider,'spark');
    assert.ok(input.prompt.includes(size==='2048x2048'?'square 1:1':'vertical 9:16'));
    assert.equal(references.length,1);
    assert.match(references[0],/\/after\.png$/);
    const ref=readFileSync(join(root,references[0]));
    assert.equal(dimensions(ref),size==='2048x2048'?'1024x1024':'720x1280');
    calls.push({operationId,size});
    const job={tool,operationId,binding};
    const generation={model,provider,taskId:'h3-image-'+'e'.repeat(32)};
    if(calls.length===1)return {...job,status:'pending',generation};
    const path=join(root,input.outputPath);
    const output=incorrectSize?'864x1536':size;
    picture(path,output);
    const [width,height]=output.split('x').map(Number);
    const sha256=createHash('sha256').update(readFileSync(path)).digest('hex');
    return {...job,status:'completed',generation:{...generation,status:'succeeded'},
      artifact:{path,width,height,sha256},fileValidation:{status:'passed'}};
  }};
  const wide=template('160x90');
  const pending=await createRecastFrames(opts)(wide,shot,still);
  assert.equal(pending.stage,'pending');
  assert.equal(pending.size,'2048x2048');
  const prepare=createRecastFrames(opts);
  const resumed=await prepare(wide,shot,still);
  assert.equal(resumed.size,'2048x2048');
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(reads.length,1);
  assert.equal(reads[0].template,'160x90');
  assert.match(reads[0].question,/1:1/);
  const motion=await prepare(wide,shot,{check(){}});
  assert.notEqual(resumed.path,motion.path);
  assert.equal(motion.size,undefined);
  assert.equal(calls.at(-1).size,'864x1536');
  assert.match(reads.at(-1).question,/9:16/);
  assert.equal((await prepare(template('90x160'),shot,still)).size,'864x1536');
  assert.equal((await prepare(template('96x96'),shot,still)).size,'2048x2048');
  incorrectSize=true;
  await assert.rejects(prepare(wide,{...shot,shotId:'other'},still),/invalid_image_executor_receipt/);
});
