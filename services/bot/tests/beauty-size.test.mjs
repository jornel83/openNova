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

test('Spark selects the closest canvas independently of the original pixel count', () => {
  for (const [width, height, expected] of [
    [15,15,'2048x2048'], [2048,2048,'2048x2048'], [864,1536,'864x1536'], [18,32,'864x1536'],
    [2049,2049,'2048x2048'], [873,1552,'864x1536'], [863,1536,'864x1536'], [864,865,'2048x2048'],
    [1280,854,'2048x2048'], [1536,864,'2048x2048'], [3000,4000,'2048x2048'], [2000,3000,'864x1536'],
    [8000,4000,'2048x2048'], [16384,1024,'2048x2048'], [8193,1000,'2048x2048'],
    [14,14,null], [9,16,null], [8001,4000,null], [16385,1200,null], [1601,100,null], [256,200.2,null],
  ]) assert.equal(beautySize(dimensions(width, height), 'spark'), expected, width + 'x' + height);
  assert.equal(beautySize(null,'spark'),null);
  assert.deepEqual(beautyCapabilities(dimensions(1280,854)),{canSpark:true,canCloud:true,sparkUpscale:false});
  assert.deepEqual(beautyCapabilities(dimensions(900,1400)),{canSpark:true,canCloud:true,sparkUpscale:true});
  assert.deepEqual(beautyCapabilities(dimensions(6000,4000)),{canSpark:true,canCloud:false,sparkUpscale:true});
  assert.deepEqual(beautyCapabilities(null),{canSpark:false,canCloud:false,sparkUpscale:false});
});

test('beauty removes centered padding, preserving aspect, odd dimensions and originals beyond the tool export edge', local, async () => {
  for (const [width,height,w,h] of [[1280,854,2048,2048],[1001,1501,864,1536],[4201,2357,2048,2048]]) {
    const source = execFileSync(python,['-I','-B','-c',`
from PIL import Image, ImageOps
import sys
frame = ImageOps.pad(Image.new("RGB", (${width},${height}), "blue"), (${w},${h}), color="red")
frame.save(sys.stdout.buffer,"PNG")
`], {env:imageRuntimeEnv({credentials:false})});
    const after = await beautyJpeg(source,dimensions(width,height),w+'x'+h,'spark');
    assert.deepEqual(await inspectStill(after),{width,height,mime:'image/jpeg'});
    execFileSync(python,['-I','-B','-c',`
from PIL import Image
import sys
im=Image.open(sys.stdin.buffer)
for x in [6,im.width//2,im.width-7]:
    for y in [6,im.height//2,im.height-7]:
        r,g,b=im.getpixel((x,y))
        assert b > 230 and r < 25
`], {input:after,env:imageRuntimeEnv({credentials:false})});
  }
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
