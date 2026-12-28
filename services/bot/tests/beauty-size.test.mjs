import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {beautyCapabilities, beautyJpeg, beautySize} from '../images/beauty-size.mjs';
import {imageRuntimeEnv, legacyImagePython} from '../images/runtime.mjs';
import {inspectStill} from '../images/ai-edit-files.mjs';

const python = legacyImagePython();
const local = {skip:existsSync(python) ? false : '需本地图片运行环境'};
const dimensions = (width, height) => ({width, height});
const fixture = (width, height, format = 'JPEG', orientation = 1) => execFileSync(python, ['-I','-B','-c',`
import sys
from PIL import Image
image = Image.new("RGB", (${width}, ${height}), "blue")
image.paste("red", (0, 0, ${width} // 2, ${height}))
exif = image.getexif()
exif[274] = ${orientation}
image.save(sys.stdout.buffer, "${format}", exif=exif)
`], {env:imageRuntimeEnv({credentials:false})});

test('cloud requests exact full-size pixels or the smallest whole-number multiple for small originals', () => {
  for (const [width, height, expected] of [
    [640,1024,'640x1024'], [5000,4000,'5000x4000'], [600,1800,'600x1800'], [1800,600,'1800x600'],
    [508,508,'1016x1016'], [128,128,'896x896'], [271,203,'1084x812'], [640,1023,'1280x2046'],
    [600,1801,null], [1801,600,null], [127,128,null], [5001,4000,null], [8193,3072,null],
    [0,500,null], [-1,128,null], [300.5,300,null], [128,'128',null], [NaN,256,null],
  ]) assert.equal(beautySize(dimensions(width, height), 'cloud'), expected, width + 'x' + height);
  assert.equal(beautySize(null, 'cloud'), null);
  assert.equal(beautySize(dimensions(500, 500), 'unconfigured'), null);
});

const nativeSizes=['1536x2048','2048x2048','2048x1536','1152x2048','2048x1152','864x1536'];
const h3Image={version:1,edit:nativeSizes,multi:nativeSizes,create:nativeSizes.slice(0,5)};

test('Spark accepts only exact upright ratios and an explicitly advertised edit size',()=>{
  for(const [w,h,size] of [[15,15,'2048x2048'],[864,1536,'1152x2048'],[3072,4096,'1536x2048'],
    [1600,1200,'2048x1536'],[1536,864,'2048x1152'],[1280,854,null],[640,1024,null],[1023,1024,null],
    [14,14,null],[16384,16384,null],[240.5,280,null]]){
    assert.equal(beautySize(dimensions(w,h),'spark',h3Image),size);
  }
  assert.equal(beautySize(dimensions(900,1600),'spark',{...h3Image,edit:['864x1536']}),'864x1536');
  const all={...h3Image,edit:['960x1280',...nativeSizes]};
  assert.equal(beautySize(dimensions(888,1184),'spark',all),'1536x2048');
  assert.equal(beautySize(dimensions(888,1184),'spark',{...all,edit:['960x1280']}),'960x1280');
  assert.equal(beautySize(dimensions(900,1600),'spark'),null);
  assert.deepEqual(beautyCapabilities(dimensions(1280,854)),{canSpark:false,canCloud:true,sparkUpscale:false});
  assert.deepEqual(beautyCapabilities(dimensions(1800,2400)),{canSpark:true,canCloud:true,sparkUpscale:true});
  assert.deepEqual(beautyCapabilities(null),{canSpark:false,canCloud:false,sparkUpscale:false});
});

test('Spark beauty refuses cross-ratio output and keeps all four corners during an exact reduction',local,async()=>{
  const source=fixture(1536,2048,'PNG');
  await assert.rejects(beautyJpeg(source,dimensions(888,1185),'1536x2048','spark'),/beauty_output_invalid/);
  const after=await beautyJpeg(source,dimensions(888,1184),'1536x2048','spark');
  assert.deepEqual(await inspectStill(after),{width:888,height:1184,mime:'image/jpeg'});
  execFileSync(python,['-I','-B','-c',`
from PIL import Image
import sys
im=Image.open(sys.stdin.buffer)
for y in [0,im.height-1]:
    assert im.getpixel((0,y))[0]>240 and im.getpixel((im.width-1,y))[2]>240
`],{input:after,env:imageRuntimeEnv({credentials:false})});
});

test('a verified upright JPEG passes through unchanged, a scaled JPEG returns to original dimensions', local, async () => {
  const bytes = fixture(1016, 1016);
  assert.deepEqual(await beautyJpeg(bytes, dimensions(1016,1016), '1016x1016', 'cloud'), bytes);
  const result = await beautyJpeg(bytes, dimensions(508,508), '1016x1016', 'cloud');
  assert.deepEqual(await inspectStill(result), {width:508, height:508, mime:'image/jpeg'});
});

test('rotated returns are checked upright and stored with corrected pixels, including mirrored images', local, async () => {
  for (const [orientation, expected] of [[6,'RRBB'], [2,'BRBR']]) {
    const bytes = orientation === 6 ? fixture(1024,640,'JPEG',6) : fixture(640,1024,'JPEG',2);
    const result = await beautyJpeg(bytes, dimensions(640,1024), '640x1024', 'cloud');
    const corners = execFileSync(python, ['-I','-B','-c',`
import sys
from PIL import Image
im = Image.open(sys.stdin.buffer)
assert im.size == (640,1024) and im.getexif().get(274,1) == 1
print("".join("R" if im.getpixel((x,y))[0] > 200 else "B" for y in (10,1014) for x in (10,630)))
`], {input:result, env:imageRuntimeEnv({credentials:false}), encoding:'utf8'});
    assert.equal(corners.trim(), expected);
  }
});

test('Spark portrait PNG is delivered as a JPEG of the original size', local, async () => {
  const result = await beautyJpeg(fixture(864,1536,'PNG'), dimensions(450,800), '864x1536', 'spark');
  assert.deepEqual(await inspectStill(result), {width:450, height:800, mime:'image/jpeg'});
});

test('mismatched, corrupt and incorrectly oriented outputs cannot become beauty candidates', local, async () => {
  const bytes = fixture(640,1024);
  for (const data of [bytes.subarray(0, bytes.length / 2), fixture(640,1024,'PNG'), fixture(640,1024,'JPEG',6),
    fixture(640,1024,'JPEG',9), fixture(641,1024), Buffer.from('untrusted')])
    await assert.rejects(beautyJpeg(data, dimensions(640,1024), '640x1024', 'cloud'), /beauty_output_invalid/);
  await assert.rejects(beautyJpeg(bytes, dimensions(639,1024), '640x1024', 'cloud'), /beauty_output_invalid/);
  await assert.rejects(beautyJpeg(bytes, dimensions(640,1024), null, 'unknown'), /beauty_output_invalid/);
  await assert.rejects(beautyJpeg(bytes, dimensions(640,1024), '640x1024', 'cloud', AbortSignal.abort()), {name:'AbortError'});
});
