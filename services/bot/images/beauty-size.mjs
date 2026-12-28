import {spawn} from 'node:child_process';
import {imageRuntimeEnv, legacyImagePython} from './runtime.mjs';
import {h3NativeSize,h3NativeSizes,sameRatio} from './h3-native.mjs';
import {validBeautySource} from './beauty-plan.mjs';

// The original is measured upright, before the analysis preview is reduced.
// This is the provider's native size, not the size of the delivered JPEG.
export function beautySize(image, provider, h3Image) {
  const {width, height} = image ?? {};
  if (provider === 'spark') {
    return validBeautySource(image)?h3NativeSize(width,height,'edit',h3Image):null;
  }
  if (![width, height].every(n => Number.isInteger(n) && n > 14 && n <= 8192)) return null;
  if (provider !== 'cloud' || Math.min(width, height) < 128 ||
      Math.max(width, height) > 3 * Math.min(width, height) || width * height > 20_000_000) return null;
  const scale = Math.ceil(Math.sqrt(655_360 / (width * height)));
  return width * scale + 'x' + height * scale;
}

// Evaluate on read, including projects analyzed with an earlier release.
export function beautyCapabilities(base) {
  // Geometry only. The workbench and generation path recheck live capabilities.
  const size = validBeautySource(base)&&h3NativeSizes.find(id=>sameRatio(base.width,base.height,id));
  const [w,h] = size ? size.split('x').map(Number) : [];
  return {canCloud:!!beautySize(base, 'cloud'), canSpark:!!size,
    sparkUpscale:!!size && (base.width > w || base.height > h)};
}

const maxBytes = 30 * 1024 * 1024;
const convert = String.raw`
import io, sys, warnings
from PIL import Image, ImageOps
warnings.simplefilter("error", Image.DecompressionBombWarning)
format_name, size, width, height = sys.argv[1:]
generated = tuple(map(int, size.split("x")))
target = int(width), int(height)
data = sys.stdin.buffer.read()
with Image.open(io.BytesIO(data), formats=[format_name]) as source:
    if source.format != format_name or getattr(source, "is_animated", False):
        raise ValueError("not a still")
    if source.size not in (generated, generated[::-1]):
        raise ValueError("unexpected size")
    source.load()
    orientation = source.getexif().get(274, 1)
    if orientation not in range(1, 9):
        raise ValueError("invalid orientation")
    ImageOps.exif_transpose(source, in_place=True)
    if source.size != generated:
        raise ValueError("unexpected upright size")
    if format_name == "JPEG" and orientation == 1 and target == generated:
        sys.stdout.buffer.write(data)
    else:
        image = source.convert("RGB")
        if target[0] * generated[1] != target[1] * generated[0]:
            raise ValueError("aspect mismatch")
        if target != generated:
            image = image.resize(target, Image.Resampling.LANCZOS)
        # Retain the original pixel dimensions even for large portraits.
        for quality in (95, 90, 85, 80):
            output = io.BytesIO()
            image.save(output, "JPEG", quality=quality, subsampling=0)
            if output.tell() <= ${maxBytes}:
                sys.stdout.buffer.write(output.getbuffer())
                break
        else:
            raise ValueError("output too large")
`;

// Verify the requested geometry again before decoding a provider result. No
// project paths, API keys or temporary image files are passed to the decoder.
export async function beautyJpeg(bytes, image, size, provider, signal) {
  signal?.throwIfAborted();
  const validSize=provider==='spark'?validBeautySource(image)&&sameRatio(image.width,image.height,size):size===beautySize(image,provider);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes || !size || !validSize)
    throw Error('beauty_output_invalid');
  const format = provider === 'cloud' ? 'JPEG' : 'PNG';
  return new Promise((resolve, reject) => {
    const child = spawn(legacyImagePython(), ['-I', '-B', '-c', convert, format, size, String(image.width), String(image.height)], {
      signal, timeout:30000, env:imageRuntimeEnv({credentials:false}), stdio:['pipe','pipe','ignore'],
    });
    const chunks = [];
    let length = 0;
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length > maxBytes) child.kill();
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.once('error', () => reject(signal?.reason ?? Error('image_python_unavailable')));
    child.once('close', code => {
      if (signal?.aborted) return reject(signal.reason);
      if (code !== 0 || !length || length > maxBytes) return reject(Error('beauty_output_invalid'));
      resolve(Buffer.concat(chunks, length));
    });
    child.stdin.end(bytes);
  });
}
