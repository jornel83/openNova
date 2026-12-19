"""Offline renderer. Only CLI arguments identify files; the plan supplies geometry and timing."""
import argparse
from contextlib import closing, nullcontext
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess as sp
import sys
import tempfile
from fractions import Fraction
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

INVALID = 'recast_overlay_invalid'
SOURCE = 'recast_overlay_source_invalid'
TRACK = 'recast_overlay_tracking_failed'
RENDER = 'recast_overlay_render_failed'
FONT = 'recast_overlay_font_unavailable'
MESH = 'recast_overlay_mesh_unavailable'

# The packaged renderer runs under -I. Load only the adjacent, host-owned
# implementation, never a module supplied by the editable project or plan.
_spec = importlib.util.spec_from_file_location('recast_face_mesh', Path(__file__).resolve().with_name('recast_face_mesh.py'))
mesh = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mesh)


class Failure(Exception):
    pass


def require(condition, code=INVALID):
    if not condition:
        raise Failure(code)


def finite(value, lo, hi):
    require(type(value) in (float, int) and lo <= value <= hi)
    return value


def vector(values, n, lo=0, hi=1):
    require(isinstance(values, list) and len(values) == n)
    return np.array([finite(v, lo, hi) for v in values], dtype=float)


def probe(path):
    require(path.is_file() and not path.is_symlink(), SOURCE)
    try:
        result = sp.check_output([
            'ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
            '-show_entries', 'stream=codec_type,width,height,avg_frame_rate,duration:stream_side_data=rotation',
            '-of', 'json', str(path)], stderr=sp.DEVNULL, timeout=12)
        streams = json.loads(result)['streams']
        video = [s for s in streams if s.get('codec_type') == 'video'][0]
        w, h = video['width'], video['height']
        fps = Fraction(video['avg_frame_rate'])
        seconds = float(video['duration'])
        require(not any(s.get('rotation') for s in video.get('side_data_list', [])), SOURCE)
        require(32 <= min(w, h) and max(w, h) <= 8192 and not (w % 2 or h % 2) and w*h <= 4096*2160 and
                1 <= fps <= 120 and 0 < seconds <= 60 and seconds*fps <= 2400, SOURCE)
        return w, h, fps, seconds, any(s.get('codec_type') == 'audio' for s in streams)
    except (ValueError, ZeroDivisionError, LookupError, TypeError, sp.SubprocessError):
        raise Failure(SOURCE) from None


def sample(img, x, y):
    """Bilinear samples for a batch of subpixel patches."""
    x = np.clip(x, 0, img.shape[1]-1.001)
    y = np.clip(y, 0, img.shape[0]-1.001)
    i, j = x.astype(np.int32), y.astype(np.int32)
    p, q = x-i, y-j
    return ((1-q)*((1-p)*img[j, i]+p*img[j, i+1]) + q*((1-p)*img[j+1, i]+p*img[j+1, i+1]))


def corners(img, box):
    """One well-conditioned corner per face cell, rather than a cluster on one eyelid."""
    x, y, w, h = box
    require(min(w, h) >= 42, TRACK)
    dy, dx = np.gradient(img)
    def sums(values):
        integral = np.pad(values, 3).cumsum(0, dtype=float).cumsum(1)
        return integral[6:, 6:]-integral[6:, :-6]-integral[:-6, 6:]+integral[:-6, :-6]
    xx, xy, yy = sums(dx*dx), sums(dx*dy), sums(dy*dy)
    scores = (xx+yy-np.hypot(xx-yy, 2*xy))/2
    found = []
    for j in range(7):
        for i in range(7):
            u, v = (i+.5)/7, (j+.5)/7
            if (u-.5)**2+(v-.5)**2 > .24:
                continue
            left, top = int(x+w*(u-.054)), int(y+h*(v-.054))
            region = scores[top:top+max(3, int(.108*h)), left:left+max(3, int(.108*w))]
            if region.size and region.max() > 45:
                b, a = np.unravel_index(region.argmax(), region.shape)
                found.append(complex(left+a, top+b))
    require(len(found) >= 9, TRACK)
    return np.array(found)


def similarity(origin, target, valid, tolerance):
    # Deterministically score all anchor pairs. Reject inconsistent motion
    # (blinks, lip movements, occlusion) before fitting the remaining points.
    ids = np.flatnonzero(valid)
    require(len(ids) >= max(6, len(origin)*.36), TRACK)
    src, dst = origin[ids], target[ids]
    i, j = np.triu_indices(len(src), 1)
    scale = (dst[i]-dst[j])/(src[i]-src[j])
    offset = dst[i]-scale*src[i]
    errors = abs(scale[:, None]*src+offset[:, None]-dst)
    keep = (errors < tolerance)[(errors < tolerance).sum(axis=1).argmax()]
    require(keep.sum() >= max(6, len(origin)*.36), TRACK)
    src, dst = src[keep], dst[keep]
    loc = src-src.mean()
    require(np.sqrt(np.mean(abs(loc)**2)) > 2*tolerance, TRACK)
    scale = np.vdot(loc, dst-dst.mean())/np.vdot(loc, loc)
    offset = dst.mean()-scale*src.mean()
    return scale, offset, len(src)


class Tracker:
    """Inverse compositional Lucas-Kanade against one fixed reference frame."""
    def __init__(self, first, face):
        self.ratio = min(1, 800/max(first.size))
        self.size = tuple(round(a*self.ratio) for a in first.size)
        x, y, w, h = face
        require(x+w <= 1.000001 and y+h <= 1.000001 and min(w, h) > 0)
        box = face*np.array(self.size*2)
        self.span = min(box[2:])
        images = self.pyramid(first)
        self.src = corners(images[-1], box)
        self.scale, self.offset = 1+0j, 0j
        self.minimum = len(self.src)
        self.levels = []
        for factor, image, radius in zip((4, 2, 1), images, (4, 6, 9)):
            v, u = np.mgrid[-radius:radius+1, -radius:radius+1].reshape(2, -1)
            x = (self.src.real[:, None]+.5)/factor-.5+u
            y = (self.src.imag[:, None]+.5)/factor-.5+v
            patch = sample(image, x, y)
            jac = np.stack([(sample(image, x+1, y)-sample(image, x-1, y))*.5,
                            (sample(image, x, y+1)-sample(image, x, y-1))*.5], axis=2)
            jac -= jac.mean(axis=1, keepdims=True)
            self.levels.append((factor, x, y, patch-patch.mean(axis=1, keepdims=True), np.linalg.pinv(jac)))

    def pyramid(self, frame):
        base = frame.convert('L').resize(self.size, Image.Resampling.BILINEAR)
        return [np.asarray(base.resize(tuple(n//s for n in self.size), Image.Resampling.BILINEAR)
                           .filter(ImageFilter.GaussianBlur(.8)), np.float32) for s in (4, 2, 1)]

    def update(self, frame):
        prev = self.src*self.scale+self.offset
        delta = prev-self.src
        for image, (factor, x, y, patch, inv) in zip(self.pyramid(frame), self.levels):
            for _ in range(6):
                current = sample(image, x+delta.real[:, None]/factor, y+delta.imag[:, None]/factor)
                current -= current.mean(axis=1, keepdims=True)
                step = np.clip((inv @ (patch-current)[..., None])[:, :, 0], -1.8, 1.8)
                delta += factor*(step[:, 0]+1j*step[:, 1])
                if np.max(abs(step)) < .025:
                    break
        quality = (current*patch).sum(1)/(np.linalg.norm(current, axis=1)*np.linalg.norm(patch, axis=1)+1e-6)
        points = self.src+delta
        visible = ((points.real >= 0) & (points.imag >= 0) &
                   (points.real < self.size[0]) & (points.imag < self.size[1]))
        scale, offset, n = similarity(self.src, points, visible & (quality > .68), max(2, self.span*.016))
        shift = abs(self.src*scale+offset-prev).mean()
        require(.65 < abs(scale) < 1.55 and abs(scale-1) < .7 and shift < self.span*.13, TRACK)
        alpha = min(1, .49+shift*.38)
        self.scale += alpha*(scale-self.scale)
        self.offset += alpha*(offset-self.offset)
        self.minimum = min(self.minimum, n)
        return self.scale, self.offset/self.ratio


class RecoveringTracker:
    """Re-anchor only to a clean, successfully tracked frame, never a lost one."""
    def __init__(self, first, face):
        self.tracker = Tracker(first, face)
        self.src = self.tracker.src
        self.minimum = len(self.src)
        self.center = complex(*((face[:2]+face[2:]/2)*first.size))
        self.extent = face[2:]
        self.scale = self.base_scale = 1+0j
        self.offset = self.base_offset = 0j
        self.recoveries = self.stable = 0
        self.previous = None

    def update(self, frame):
        try:
            scale, offset = self.tracker.update(frame)
        except Failure as error:
            if str(error) != TRACK or self.recoveries >= 2 or self.stable < 6:
                raise
            # Use the last accepted transform to locate the face in the previous
            # frame. The new tracker must pass the same corner and motion tests.
            center = self.scale*self.center+self.offset
            extent = self.extent*abs(self.scale)
            origin = np.array([center.real, center.imag])/frame.size-extent/2
            require(np.all(origin >= 0) and np.all(origin+extent <= 1.000001), TRACK)
            candidate = Tracker(self.previous, np.concatenate((origin, extent)))
            scale, offset = candidate.update(frame)
            self.tracker = candidate
            self.base_scale, self.base_offset = self.scale, self.offset
            self.recoveries += 1
            self.stable = 0
        # Compose the local transform with the reference's original pose.
        # Limit cumulative scale and rotation even across separate references.
        self.scale = scale*self.base_scale
        self.offset = scale*self.base_offset+offset
        require(.65 < abs(self.scale) < 1.55 and abs(self.scale-1) < .7, TRACK)
        self.minimum = min(self.minimum, self.tracker.minimum)
        self.stable += 1
        # encode() mutates the RGB frame when it draws. Keep just its luminance
        # before that happens, so arrows can never become new tracking points.
        self.previous = frame.convert('L')
        return self.scale, self.offset


# Cubics in local grid coordinates, independent of frame size or face position.
# The mirrored version follows the opposite orbital contour.
GRID = np.array([
    [[.01, 0], [.10, .26], [.10, .67], [.07, .93]],
    [[.17, .32], [.16, .47], [.22, .62], [.29, .75]],
    [[.25, .38], [.32, .65], [.67, .91], [.99, 1]],
    [[.31, .24], [.42, .49], [.64, .71], [1, .72]],
    [[.05, .47], [.29, .52], [.50, .41], [.58, .24]],
    [[.07, .63], [.40, .71], [.68, .53], [.75, .36]],
    [[.21, .78], [.45, .90], [.73, .65], [.84, .50]],
    [[.48, .88], [.67, .98], [.81, .81], [.91, .70]],
])


def stroke(draw, points, width, taper=True):
    t = np.linspace(0, 1, 64)[:, None]
    curve = sum(p*math.comb(len(points)-1, i)*t**i*(1-t)**(len(points)-1-i)
                for i, p in enumerate(points))
    d = np.gradient(curve, axis=0)
    norm = np.maximum(np.linalg.norm(d, axis=1, keepdims=True), .001)
    normal = np.stack([d[:, 1], -d[:, 0]], axis=1)/norm
    weight = .16+.84*np.minimum(1, np.minimum(t, 1-t)*7)**.66 if taper else 1.
    side = width/2*normal*weight
    draw.polygon(list(map(tuple, np.vstack([curve+side, (curve-side)[::-1]]))), fill=255)


def label(draw, text, a, b):
    require(isinstance(text, str) and 0 < len(text.strip()) <= len(text) <= 80 and text.isprintable())
    font = next((file for file in (
        '/System/Library/Fonts/Hiragino Sans GB.ttc', '/System/Library/Fonts/PingFang.ttc',
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', 'C:/Windows/Fonts/msyh.ttc',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf') if os.path.isfile(file)), None)
    require(font, FONT)
    base = ImageFont.truetype(font, 100)
    def bounds(f):
        left, top, right, bottom = draw.textbbox((0, 0), text, font=f)
        return np.array([left, top]), np.array([max(1, right-left), max(1, bottom-top)])
    _, size = bounds(base)
    final = base.font_variant(size=max(1, int(100*min((b-a)/size))))
    origin, size = bounds(final)
    at = (a+b-size)/2-origin
    draw.text(tuple(at), text, font=final, fill=255, stroke_width=max(1, round(final.size*.03)),
              stroke_fill=120)


class Element:
    """Rasterize one antialiased layer once, then transform only its local bounds."""
    def __init__(self, item, duration, size, face):
        require(isinstance(item, dict))
        kind, coords = item.get('kind'), item.get('points')
        require(kind in ('grid','mesh','arrow','line','ellipse','text') and isinstance(coords, list))
        require(2 <= len(coords) <= (4 if kind in ('line', 'arrow') else 2))
        pts = np.array([vector(p, 2)*size for p in coords])
        span = np.ptp(pts, axis=0)
        require((span.max() if kind in ('line','arrow') else span.min()) >= 1)
        self.drawn = False
        self.start = finite(item.get('start', 0), 0, duration)
        self.end = finite(item.get('end', duration), 0, duration+.001)
        require(self.end > self.start)
        self.fade = min(finite(item.get('fade', 0), 0, duration+.001), self.end-self.start)
        self.hold = self.end >= duration-.001
        self.slide = vector(item.get('slide', [0, 0]), 2, -1, 1)*size
        self.opacity = finite(item.get('opacity', 1), 0, 1)
        require(self.opacity > 0)
        self.tracked = item.get('track', face is not None)
        require(isinstance(self.tracked, bool) and (not self.tracked or face is not None))
        color = item.get('color', '#ffffff')
        require(isinstance(color, str) and re.fullmatch('#[A-Fa-f0-9]{6}', color))
        self.color = tuple(bytes.fromhex(color[1:]))
        width = max(.85, finite(item.get('width', .003), .0005, .05)*min(size))
        self.mesh = kind == 'mesh'
        self.binding = None
        self.point = pts[-1] if kind == 'arrow' else pts.mean(0)
        if self.mesh:
            require(self.tracked and not np.any(self.slide) and 'text' not in item)
            self.selection, self.width = pts, width
            return
        margin = math.ceil(2*width + 4)
        if kind == 'arrow':
            margin = math.ceil(max(margin, min(8*width, .32*np.linalg.norm(span))))
        origin = np.floor(pts.min(0))-margin
        self.origin = complex(*origin)
        box = np.ceil(span+2*margin+2).astype(int)
        # Bound temporary allocations even for full-screen overlays.
        factor = max(1, min(4, int(math.sqrt(12e6/np.prod(box)))))
        layer = Image.new('L', tuple(box*factor))
        pen = ImageDraw.Draw(layer)
        points = (pts-origin)*factor
        width *= factor
        a, b = points.min(0), points.max(0)
        if kind == 'grid':
            center = .5 if face is None else face[0]+face[2]/2
            right = pts[:, 0].mean() > center*size[0]
            for guide in GRID:
                curve = a+guide*(b-a)
                if right:
                    curve[:, 0] = a[0]+b[0]-curve[:, 0]
                stroke(pen, curve, width)
        elif kind == 'ellipse':
            pen.ellipse([tuple(a), tuple(b)], outline=255, width=max(1, round(width)))
        elif kind == 'text':
            label(pen, item.get('text'), a, b)
        else:
            stroke(pen, points, width, taper=kind=='arrow')
            if kind == 'arrow':
                end = points[-1]
                tangent = next(p-end for p in points[-2::-1] if np.linalg.norm(end-p) > .1)
                back = tangent/np.linalg.norm(tangent)*min(7*width, .27*np.linalg.norm(b-a))
                wing = np.array([-back[1], back[0]])*.35
                for side in (wing, -wing):
                    stroke(pen, [end+back+side, end+back*.4+side*.28, end], width*.84)
        self.mask = layer.resize(tuple(box), Image.Resampling.LANCZOS)
        if kind != 'text':
            self.mask = self.mask.filter(ImageFilter.GaussianBlur(min(.7, width/factor*.17)))
        require(self.mask.getbbox() is not None)
        self.extent = np.array([0j, box[0], 1j*box[1], complex(*box)])

    def bind(self, surface):
        if self.mesh:
            self.triangles = surface.select(self.selection)
        elif self.tracked:
            self.binding = surface.bind(self.point)

    def paste(self, frame, seconds, scale, offset, surface=None, points=None):
        t = seconds-self.start
        if t < 0 or (not self.hold and seconds >= self.end):
            return
        if not self.tracked:
            scale, offset = 1+0j, 0j
        alpha = self.opacity
        if self.fade:
            alpha *= min(1, t/self.fade, 1 if self.hold else (self.end-seconds)/self.fade)
        if alpha <= .001:
            return
        if self.mesh:
            self.drawn |= surface.draw(frame, points, self.triangles, self.width, self.color, alpha, self.slide)
            return
        if self.binding is not None:
            triangle, weights = self.binding
            if not surface.visible(points, triangle[None, :])[0]:
                return
            anchor = weights @ points[triangle, :2]
            offset = complex(*anchor)-scale*complex(*self.point)
        slide = (1-min(1, t/(self.fade or .25)))**3
        loc = self.origin*scale+offset+complex(*self.slide)*slide
        ends = self.extent*scale+loc
        left, top = max(0, math.floor(min(ends.real))), max(0, math.floor(min(ends.imag)))
        right = min(frame.width, math.ceil(max(ends.real)))
        bottom = min(frame.height, math.ceil(max(ends.imag)))
        if right <= left or bottom <= top:
            return
        k = 1/scale
        p = (complex(left, top)-loc)*k
        mask = self.mask.transform((right-left, bottom-top), Image.Transform.AFFINE,
                                   (k.real, -k.imag, p.real, k.imag, k.real, p.imag),
                                   Image.Resampling.BICUBIC)
        mask = mask.point(lambda x: x*alpha)
        if not self.drawn and mask.getbbox():
            self.drawn = True
        frame.paste(self.color, (left, top, right, bottom), mask)


def push(frame, zoom, center, seconds, duration):
    start, scale = zoom
    t = min(1., (seconds-start)/(duration-start))
    if t <= 0:
        return frame
    strength = (scale-1)*t*t
    count = 9 if seconds < duration+.05 else 1
    for i in range(count):
        k = 1/(1+strength*(1+.46*((i+.5)/count-.5)))
        part = frame.transform(frame.size, Image.Transform.AFFINE,
                               (k, 0, (1-k)*center.real, 0, k, (1-k)*center.imag),
                               Image.Resampling.BILINEAR)
        result = part if i == 0 else Image.blend(result, part, 1/(i+1))
    return result


def frame_stream(source, size):
    args = ['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-threads', '2',
            '-protocol_whitelist', 'file', '-f', 'mov', '-i', str(source), '-map', '0:v:0',
            '-an', '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']
    with sp.Popen(args, stdout=sp.PIPE, stderr=sp.DEVNULL) as child:
        length = size[0]*size[1]*3
        try:
            while data := child.stdout.read(length):
                require(len(data) == length, SOURCE)
                yield Image.frombytes('RGB', size, data)
            require(child.wait() == 0, SOURCE)
        finally:
            if child.poll() is None:
                child.kill()


def encode(source, target, config, still, image, size, fps, count, duration):
    face = vector(config['face'], 4) if config.get('face') is not None else None
    if face is not None:
        require(np.all(face[2:] > 0) and np.all(face[:2]+face[2:] <= 1.000001))
    layers = []
    allocated = 0
    for element in config['elements']:
        layer = Element(element, duration, size, face)
        if not layer.mesh:
            allocated += layer.mask.width*layer.mask.height
        require(allocated <= 64*1024*1024)
        layers.append(layer)
    explicit_mesh = any(layer.mesh for layer in layers)
    tracking = not still and any(layer.tracked for layer in layers)
    surface, samples = None, []
    if tracking or explicit_mesh:
        # Analyse the same immutable input. Never switch algorithms mid-take
        # or silently remove a requested wireframe from the output.
        clean = iter([image]) if still else frame_stream(source, size)
        try:
            with closing(clean) if not still else nullcontext(clean):
                surface, samples = mesh.track(clean, face, size, fps, 1 if still else count)
            for layer in layers:
                layer.bind(surface)
        except mesh.Ambiguous:
            raise Failure(TRACK) from None
        except (mesh.Unavailable, mesh.Lost) as error:
            if explicit_mesh:
                raise Failure(MESH if isinstance(error, mesh.Unavailable) else TRACK) from None
            surface, samples = None, []
    zoom = config.get('zoom')
    if zoom is not None:
        require(isinstance(zoom, dict))
        start = finite(zoom.get('start'), 0, duration)
        scale = finite(zoom.get('scale'), 1, 2)
        require(start < duration and scale > 1)
        zoom = (start, scale)
    center = (.5, .5) if face is None else face[:2]+face[2:]/2
    anchor = complex(*(np.asarray(center)*size))
    args = ['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
            '-video_size', '%dx%d'%size, '-framerate', str(fps), '-i', 'pipe:0']
    if not still:
        args.extend(['-protocol_whitelist', 'file', '-f', 'mov', '-i', str(source),
                     '-map', '0:v:0', '-map', '1:a:0?', '-c:a', 'copy'])
    args.extend(['-map_metadata', '-1', '-vf', 'scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p,setsar=1',
                 '-c:v', 'libx264', '-crf', '15', '-preset', 'fast', '-threads', '3',
                 '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
                 '-movflags', '+faststart', '-f', 'mp4', str(target)])
    tracker = None
    transform = (1+0j, 0j)
    frames = 0
    stream = (image.copy() for _ in range(count)) if still else frame_stream(source, size)
    with sp.Popen(args, stdin=sp.PIPE, stderr=sp.DEVNULL) as child:
        try:
            for index, frame in enumerate(stream):
                require(index < count+1, SOURCE)
                if index % 12 == 0 and target.exists():
                    require(target.stat().st_size <= 64*1024*1024, RENDER)
                seconds = index/float(fps)
                points = None
                if surface is not None:
                    require(still or index < len(samples), SOURCE)
                    points, transform = samples[0 if still else index]
                elif tracking:
                    if not index:
                        tracker = RecoveringTracker(frame, face)
                    else:
                        transform = tracker.update(frame)
                if seconds >= duration:
                    require(all(layer.drawn for layer in layers))
                for layer in layers:
                    layer.paste(frame, seconds, *transform, surface, points)
                if zoom:
                    frame = push(frame, zoom, anchor*transform[0]+transform[1], seconds+1/float(fps), duration)
                child.stdin.write(frame.tobytes())
                frames += 1
            child.stdin.close()
            require(frames and abs(frames-count) <= 1, SOURCE)
            require(all(layer.drawn for layer in layers))
            require(child.wait() == 0, RENDER)
        finally:
            stream.close()
            if child.poll() is None:
                child.kill()
    return dict(frames=frames, tracked=bool(surface or tracker), anchors=len(tracker.src) if tracker else 0,
                trackingMode='face_mesh' if surface else 'optical_flow' if tracker else 'none',
                landmarkCount=mesh.POINTS if surface else 0, meshFallback=bool(tracker),
                recoveries=tracker.recoveries if tracker else 0,
                minInliers=tracker.minimum if tracker else 0, clean=not (layers or zoom))


def main():
    parser = argparse.ArgumentParser()
    for name in ('source', 'output', 'plan'):
        parser.add_argument('--'+name, type=Path, required=True)
    args = parser.parse_args()
    source, output = args.source, args.output
    require(not output.is_symlink() and not output.exists() and output.parent.is_dir(), RENDER)
    require(args.plan.is_file() and not args.plan.is_symlink() and args.plan.stat().st_size <= 65536)
    with args.plan.open('rb') as f:
        config = json.loads(f.read(65537))
    require(isinstance(config, dict))
    items = config.get('elements')
    require(isinstance(items, list) and len(items) <= 24)
    still = config.get('still', False)
    require(isinstance(still, bool))
    image, has_audio = None, False
    if still:
        require(source.is_file() and not source.is_symlink() and source.stat().st_size <= 30*1024*1024, SOURCE)
        try:
            with Image.open(source, formats=['PNG']) as png:
                w, h = png.size
                require(min(w, h) >= 32 and max(w, h) <= 8192 and w*h <= 4096*2160, SOURCE)
                w, h = w+w%2, h+h%2
                image = png.convert('RGB').resize((w, h), Image.Resampling.LANCZOS)
        except OSError:
            raise Failure(SOURCE) from None
        fps = Fraction(finite(config.get('fps'), 1, 120)).limit_denominator(10000)
        length = finite(config.get('duration'), 1/float(fps), 60)
        require(length*fps <= 2400)
    else:
        w, h, fps, length, has_audio = probe(source)
    duration = finite(config.get('visibleSeconds', length), .001, 60)
    require(duration <= length+1/float(fps), SOURCE)
    count = round(length*fps)
    # Publish only a verified, complete MP4. Never replace an existing sample.
    with tempfile.TemporaryDirectory(prefix='.overlay-', dir=output.parent) as directory:
        target = Path(directory)/'result.mp4'
        if not still and not items and config.get('zoom') is None:
            shutil.copyfile(source, target)
            result = dict(frames=count, tracked=False, anchors=0, minInliers=0, clean=True)
        else:
            result = encode(source, target, config, still, image, (w, h), fps, count, duration)
            ow, oh, rate, seconds, audio = probe(target)
            require((ow, oh, audio) == (w, h, has_audio) and abs(rate-fps)<.001 and
                    abs(seconds*fps-result['frames'])<.1, RENDER)
        require(target.stat().st_size <= 64*1024*1024, RENDER)
        target.chmod(0o600)
        os.link(target, output)
    print(json.dumps(dict(width=w, height=h, fps=float(fps), hasAudio=has_audio, **result), allow_nan=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        code = str(error) if isinstance(error, Failure) else INVALID if isinstance(error, ValueError) else RENDER
        print(json.dumps({'error': code}), file=sys.stderr)
        sys.exit(1)
