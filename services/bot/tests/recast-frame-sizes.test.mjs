import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createRecastFrames} from '../tasks/recast-frames.mjs';

test('recast checks the original portrait and template without padding or approximating a size, and preserves existing jobs',async t=>{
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
  const square='inputs/square.png';
  picture(join(root,square),'120x120');
  function template(key,after=args.after){
    const template='inputs/'+key+'.mp4';
    picture(join(root,template),key);
    return {root,projectId:'P',key:key+'-'+after,args:{...args,template,after}};
  }

  const shot={shotId:'opening',frameIndex:0,portrait:'after',purpose:'wardrobe'};
  const still={geometry:'still',check(){},waitMs:0};
  const calls=[],reads=[],probes=[];
  // Recast pins its own template sizes even when both tiers are enabled.
  const full={version:1,create:['864x1536'],edit:['1024x1024','1152x2048','864x1536','2048x2048'],multi:[]};
  let profile=full, incorrectSize=false, wrongSampling=false, afterRead;
  const opts={home,getRuntime:()=>({version:'test'}),
    async readH3Image(path){
      assert.equal(path,home);
      probes.push(profile);
      return profile;
    },async readNative({bytes,question}){
    reads.push({template:dimensions(bytes),question});
    afterRead?.();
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
    const generation={model,provider,taskId:'h3-image-'+'e'.repeat(32),size,samplingSize:wrongSampling?'1536x2048':size};
    if(calls.length===1)return {...job,status:'pending',generation};
    const path=join(root,input.outputPath);
    const output=incorrectSize?'864x1536':size;
    picture(path,output);
    const [width,height]=output.split('x').map(Number);
    const sha256=createHash('sha256').update(readFileSync(path)).digest('hex');
    return {...job,status:'completed',generation:{...generation,status:'succeeded'},
      artifact:{path,width,height,sha256},fileValidation:{status:'passed'}};
  }};
  const initial=createRecastFrames(opts);
  const wide=template('160x90'), portrait=template('90x160'), matched=template('96x96',square);
  for(const mismatch of [wide,template('120x160'),template('96x96'),template('90x160',square),template('90x162')])
    await assert.rejects(initial(mismatch,shot,still),/unsupported_spark_image_size/);
  await assert.rejects(initial(matched,shot,{check(){}}),/unsupported_spark_image_size/);
  // Neither sibling files nor aliases to non-uploaded pictures can authorize an edit.
  picture(join(root,'unregistered.png'),'90x160');
  symlinkSync(join(root,'unregistered.png'),join(root,'inputs','alias.png'));
  for(const after of ['unregistered.png','inputs/alias.png','inputs/../unregistered.png'])
    await assert.rejects(initial({...portrait,args:{...portrait.args,after}},shot,still),/recast_input_unavailable|film_path_changed/);
  assert.equal(probes.length,0);
  profile={...full,edit:[],create:['2048x2048'],multi:['2048x2048']};
  await assert.rejects(initial(matched,shot,still),/unsupported_spark_image_size/);
  profile=null;
  await assert.rejects(initial(matched,shot,still),/spark_image_capabilities_unavailable/);
  assert.equal(existsSync(join(root,'analysis')),false);
  assert.deepEqual([reads.length,calls.length],[0,0]);
  profile=full;
  const pending=await initial(matched,shot,still);
  assert.equal(pending.stage,'pending');
  assert.equal(pending.size,'2048x2048');
  const prepare=createRecastFrames(opts);
  const probeCount=probes.length;
  profile=null;
  const resumed=await prepare(matched,shot,still);
  assert.equal(probes.length,probeCount);
  assert.equal(resumed.size,'2048x2048');
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(reads.length,1);
  assert.equal(reads[0].template,'96x96');
  assert.match(reads[0].question,/1:1/);
  assert.doesNotMatch(reads[0].question,/补边|裁切/);
  profile=full;
  afterRead=()=>{profile={...full,edit:['2048x2048']};};
  await assert.rejects(prepare(portrait,shot,still),/unsupported_spark_image_size/);
  assert.equal(calls.length,2);
  profile=full;
  afterRead=undefined;
  const vertical=await prepare(portrait,shot,still);
  assert.equal(vertical.size,'864x1536');
  assert.equal(reads.length,2);
  const motion=await prepare(portrait,shot,{check(){}});
  assert.notEqual(vertical.path,motion.path);
  assert.equal(motion.size,undefined);
  assert.equal(calls.at(-1).size,'864x1536');
  assert.match(reads.at(-1).question,/9:16/);
  const rotated='inputs/rotated.jpg';
  execFileSync(python,['-I','-B','-c',
    'import sys; from PIL import Image; exif=Image.Exif(); exif[274]=6; Image.new("RGB",(160,90),"red").save(sys.argv[1],exif=exif)',
    join(root,rotated)]);
  assert.equal((await prepare(template('90x160',rotated),shot,still)).size,'864x1536');
  const rotatedVideo='inputs/rotated.mp4';
  execFileSync(ffmpeg,['-nostdin','-v','error','-display_rotation:v:0','90','-i',join(root,wide.args.template),
    '-map','0:v:0','-c','copy',join(root,rotatedVideo)]);
  const upright={...wide,key:'upright',args:{...wide.args,template:rotatedVideo}};
  assert.equal((await prepare(upright,shot,still)).size,'864x1536');
  wrongSampling=true;
  await assert.rejects(prepare(matched,{...shot,shotId:'sampling'},still),/invalid_image_executor_receipt/);
  wrongSampling=false;
  incorrectSize=true;
  await assert.rejects(prepare(matched,{...shot,shotId:'other'},still),/invalid_image_executor_receipt/);
});
