import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {rewriteMotion} from '../tasks/recast-prompt.mjs';
import {conflictsWithExclusions} from '../tasks/recast-exclusions.mjs';

const motion='人物正面平视，保持配饰和衣领稳定，轻微呼吸。';
const input={motion,feedback:'不要带眼镜，现在画面怎么还是有眼镜'};
const clean='Live-action close-up. Her eyes and nose bridge stay clearly visible as she breathes softly.';
const answer=(prompt,exclude=[])=>JSON.stringify({prompt,exclude});
const resultFor=prompt=>[
  'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.',
  'integrated_multimodal_description: [Shot 1] '+prompt,
  'overall_soundscape: N/A',
  'non_diegetic_music: N/A',
].join('\n\n');

test('first takes follow the H3 I2VA structure and preserve quoted screen text',async()=>{
  const visual='Live-action. The person in <Picture 1> blinks once in the upper panel. The caption "第 7 天" stays fixed.';
  const shot={motion,duration:4,visibleSeconds:1.7,split:'top'};
  const complete=async ({system,text})=>{
    assert.match(system,/首帧/);
    assert.match(system,/英文/);
    assert.deepEqual(JSON.parse(text),shot);
    return answer(visual,['eyewear']);
  };
  const prompt=await rewriteMotion(complete,shot);
  assert.equal(prompt,resultFor(visual));
  const revised=await rewriteMotion(async()=>answer(clean),{...input,motion:prompt});
  assert.equal(revised,resultFor(clean));
});

test('hybrid prompts keep facial mesh animation local while preserving clothing and quoted text',async()=>{
  const request={motion,duration:4,feedback:'加上三维人脸网格',routing:{hasBase:false,hasTemplate:true}};
  const overlay={face:[0.2,0.1,0.6,0.8],elements:[{kind:'mesh',points:[[0.2,0.1],[0.8,0.9]]}]};
  const response=prompt=>JSON.stringify({prompt,route:'hybrid',overlay,exclude:[]});
  const clothing='She turns in a mesh blouse. The words "Face Mesh" are printed on the sleeve.';
  for(const dirty of ['An animated facial mesh follows her gaze.',
    'A digital 3D face-mesh slowly turns with her.',
    'A glowing wireframe traces the jawline.',
    'A mesh of triangles is projected onto her face.',
    'A triangular mesh fades in across her left cheek.']){
    let calls=0;
    const fixed=await rewriteMotion(async()=>response(++calls===1?dirty:clothing),request);
    assert.equal(calls,2);
    assert.equal(fixed,resultFor(clothing));
  }
  for(const visual of ['She wears an airy mesh face mask.',
    'The mesh appears on the sleeve as her face turns.',
    'A white face mesh veil frames her shoulders.']){
    assert.equal(await rewriteMotion(async()=>response(visual),request),resultFor(visual));
  }
  await assert.rejects(rewriteMotion(async()=>response('An animated face mesh traces her nose.'),request),
    /recast_route_invalid/);
});

test('only a positive standalone description reaches the video request, with one repair at most',async()=>{
  for(const feedback of [input.feedback,'画面里不要出现人物带眼镜','全程不戴眼镜','请去掉眼镜']){
    const calls=[];
    const result=await rewriteMotion(async options=>{
      calls.push(options);
      return calls.length===1?answer('She wears black glasses.'):answer(clean,['accessories','glasses']);
    },{motion,feedback});
    assert.equal(result,resultFor(clean));
    assert.equal(calls.length,2);
    assert.deepEqual(JSON.parse(calls[0].text),{motion,feedback});
    assert.equal(calls[0].text,calls[1].text);
    assert.notEqual(calls[0].system,calls[1].system);
  }
});

test('removal is contextual and the exclusion list is checked for other objects too',async()=>{
  const keep='She nods softly, keeping the original glasses in place.';
  await assert.rejects(rewriteMotion(async()=>answer(keep),{motion:'全程不戴眼镜，自然眨眼。'}),/recast_prompt_invalid/);
  for(const feedback of ['不要摘掉眼镜','加上眼镜','保留眼镜，轻轻点头']){
    assert.equal(await rewriteMotion(async()=>answer(keep),{motion,feedback}),resultFor(keep));
  }
  await assert.rejects(rewriteMotion(async()=>answer('Her silver earrings remain visible.',['earrings']),
    {motion,feedback:'请去掉耳环'}),/recast_prompt_invalid/);
  assert.equal(conflictsWithExclusions('耳 环保持原样。',['耳环']),true);
  assert.equal(conflictsWithExclusions('The woman wears a thin bandage.',['ear','band']),false);
  assert.equal(conflictsWithExclusions('She wears a HEAD-band.',['head band']),true);
  assert.equal(conflictsWithExclusions('She wears glasses.',[],'Please remove the glasses'),true);
  assert.equal(conflictsWithExclusions('She wears glasses.',[],'Do not remove glasses'),false);
});

test('invalid replies, leaked conflicting descriptions and additional settings fail closed',async()=>{
  for(const raw of ['unparsed', 'null', answer(''), answer('a'.repeat(4001)),answer(motion),
    answer('出现黑色镜框'),answer(clean,[null]),answer(clean,'眼镜'),answer('No eyeglasses.'),
    answer('The woman turns without moving her head.'),answer('Her hair is blonde. 人物正面'),
    answer('Static portrait <Picture 2> from another shot.'),answer('She blinks. [Shot 2] Cut to a wide shot.'),
    answer(resultFor(clean)),answer('Her hair is blonde.\noverall_soundscape: busy streets'),
    answer(clean+'a'.repeat(3800)),
    JSON.stringify({prompt:clean,exclude:[],seed:1101})]){
    let calls=0;
    await assert.rejects(rewriteMotion(async()=>{ calls++;return raw; },input),/recast_prompt_invalid/);
    assert.equal(calls,2);
  }
});

test('unreadable frames never silently switch to a text-only rewrite',async()=>{
  let count=0;
  const unreadable=async()=>{ count++; throw Object.assign(Error('image failure'),{code:'recast_motion_unreadable'}); };
  await assert.rejects(rewriteMotion(unreadable,{motion}),/recast_motion_unreadable/);
  assert.equal(count,1);
});

test('unsupported model channels require a switch and cannot silently select a different account',async()=>{
  const unsupported=async()=>{ throw Object.assign(Error('unavailable'),{code:'antigravity_host_tools_unsupported'}); };
  await assert.rejects(rewriteMotion(unsupported,input),/recast_prompt_unsupported/);
});

test('timeout and shutdown abort even a non-cooperative provider and never start another attempt',async()=>{
  for(const stop of [true,false]){
    const host=new AbortController();
    let calls=0,received;
    const result=rewriteMotion(({signal})=>{
      calls++;
      received=signal;
      return delay(40,answer(clean));
    },input,host.signal,10);
    if(stop)host.abort();
    await assert.rejects(result,stop?/host_stopping/:/recast_motion_timeout/);
    assert.ok(received.aborted);
    assert.equal(calls,1);
  }
});
