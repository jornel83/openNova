"""Local, shot-scoped face geometry. No landmark data is written to disk."""
import hashlib
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageDraw


MODEL_SHA256 = '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff'
POINTS = 478
# Forehead, eye corners, nose bridge and upper cheeks. Exclude lips and
# moveable eyelids from the rigid fit, but keep them on the deformable surface.
RIGID = [10, 67, 297, 109, 338, 33, 133, 362, 263, 168, 6, 197, 195, 5, 1,
         116, 345, 123, 352, 127, 356, 50, 280, 101, 330]


class Unavailable(Exception):
    """An optional inference dependency or the trusted model is unavailable."""


class Lost(Exception):
    """The model cannot establish a continuous track."""


class Ambiguous(Exception):
    """Do not follow another person or draw an unbound mesh."""


def topology(connections):
    # The pinned task supplies directed triples of edges for each triangle.
    edges = np.array([(edge.start, edge.end) for edge in connections], dtype=int)
    if not len(edges) or len(edges) % 3 or edges.min() < 0 or edges.max() >= 468:
        raise Unavailable()
    edges = edges.reshape(-1, 3, 2)
    if (np.any(edges[:, :, 0] == edges[:, :, 1]) or
            not np.array_equal(edges[:, :, 1], edges[:, [1, 2, 0], 0])):
        raise Unavailable()
    return edges[:, :, 0]


def cross(a, b):
    return a[..., 0]*b[..., 1]-a[..., 1]*b[..., 0]


def areas(points, triangles):
    a, b, c = points[triangles].transpose(1, 0, 2)
    return cross(b-a, c-a)


def choose_face(candidates, expected):
    """Select by overlap with the approved box, then by temporal continuity."""
    scores = []
    for points in candidates:
        if points.shape != (POINTS, 3) or not np.isfinite(points).all():
            continue
        lo, hi = points[:468, :2].min(0), points[:468, :2].max(0)
        extent = hi-lo
        if min(extent) < 32 or np.ptp(points[:, 2]) > 2*max(extent):
            continue
        overlap = np.minimum(hi, expected[:2]+expected[2:])-np.maximum(lo, expected[:2])
        area = np.prod(np.maximum(0, overlap))
        iou = area/(np.prod(extent)+np.prod(expected[2:])-area)
        if iou >= .32:
            scores.append((iou, points, np.concatenate((lo, extent))))
    if not scores:
        if candidates:
            raise Ambiguous()
        raise Lost()
    scores.sort(key=lambda row: -row[0])
    if len(scores) > 1 and scores[0][0]-scores[1][0] < .18:
        raise Ambiguous()
    return scores[0][1:]


def pose(first, current):
    """Fit a proper scaled XYZ rotation, then project roll for flat labels."""
    src, dst = first[RIGID], current[RIGID]
    origin, center = src.mean(0), dst.mean(0)
    a, b = src-origin, dst-center
    try:
        u, singular, vt = np.linalg.svd(a.T @ b)
    except np.linalg.LinAlgError as exc:
        raise Lost() from exc
    if singular[1] < 1:
        raise Lost()
    if np.linalg.det(u @ vt) < 0:
        # Nearly planar patches have an unconstrained depth axis. Correct its
        # sign only in this case; reject true reflections of a 3-D surface.
        if singular[2] > singular[1]*1e-5:
            raise Lost()
        u[:, 2] *= -1
        singular[2] *= -1
    rotation = u @ vt
    scale = singular.sum()/np.sum(a*a)
    error = np.linalg.norm(scale*a @ rotation-b, axis=1)
    roll = complex(rotation[0, 0]+rotation[1, 1], rotation[0, 1]-rotation[1, 0])
    if (not .65 < scale < 1.55 or rotation[2, 2] < .42 or abs(roll) < .1 or
            np.median(error) > .12*min(np.ptp(src[:, :2], axis=0))):
        raise Lost()
    factor = scale*roll/abs(roll)
    if abs(factor-1) >= .7:
        raise Lost()
    return factor, complex(*center[:2])-factor*complex(*origin[:2])


class Surface:
    """Bind overlays once in the first frame, not to new screen positions."""
    def __init__(self, first, triangles):
        self.first, self.triangles = first, triangles
        self.facing = np.sign(np.median(areas(first, triangles)))
        if not self.facing:
            raise Lost()

    def bind(self, point):
        # Barycentric coordinates attach the tip of an arrow or the centre of
        # a decal to the frontmost triangle, even when the expression changes.
        a, b, c = self.first[self.triangles].transpose(1, 0, 2)
        u, v, p = b-a, c-a, point-a[:, :2]
        area = cross(u, v)
        ids = np.flatnonzero(area*self.facing > .05)
        x = cross(p[ids], v[ids])/area[ids]
        y = cross(u[ids], p[ids])/area[ids]
        weights = np.stack([1-x-y, x, y], axis=1)
        valid = weights.min(1) >= -1e-6
        if not valid.any():
            return None
        triangles, weights = self.triangles[ids[valid]], weights[valid]
        idx = np.argmin((weights*self.first[triangles, 2]).sum(1))
        return triangles[idx], weights[idx]

    def select(self, corners):
        lo, hi = corners.min(0), corners.max(0)
        centers = self.first[self.triangles, :2].mean(axis=1)
        selected = self.triangles[np.all((centers >= lo) & (centers <= hi), axis=1)]
        if not len(selected):
            raise Lost()
        return selected

    def visible(self, points, triangles):
        return areas(points, triangles)*self.facing > .05

    def draw(self, frame, points, triangles, width, color, alpha, slide):
        # Cull back-facing facets using the projected XYZ winding. Draw only
        # the selected surface patch, with bounded 2x supersampling.
        visible = triangles[self.visible(points, triangles)]
        if not len(visible):
            return False
        xy = points[:, :2]+slide
        region = xy[visible].reshape(-1, 2)
        lo = np.maximum(0, np.floor(region.min(0)-width-2).astype(int))
        hi = np.minimum(frame.size, np.ceil(region.max(0)+width+2).astype(int))
        size = hi-lo
        if min(size) <= 0:
            return False
        factor = 2 if np.prod(size) <= 3_000_000 else 1
        mask = Image.new('L', tuple(size*factor))
        draw = ImageDraw.Draw(mask)
        pixels = np.rint((xy-lo)*factor).astype(int)
        lines = [tuple(p) for p in pixels.tolist()]
        for i, j, k in visible:
            draw.line([lines[i], lines[j], lines[k], lines[i]], fill=round(alpha*255),
                      width=max(1, round(width*factor)))
        if factor > 1:
            mask = mask.resize(tuple(size), Image.Resampling.LANCZOS)
        if not mask.getbbox():
            return False
        frame.paste(color, (*lo, *hi), mask)
        return True


def track(frames, face, size, fps, count):
    """Preflight the full clean take so a fallback never splices two tracks."""
    expected = face*np.array(size*2)
    # Keep the approved subject large enough for a vertical medium shot.
    # Use a fixed window so the video detector never sees a moving crop.
    center = expected[:2]+expected[2:]/2
    radius = 1.3*max(expected[2:])
    lo = np.maximum(0, np.floor(center-radius).astype(int))
    hi = np.minimum(size, np.ceil(center+radius).astype(int))
    if min(hi-lo) < 32:
        raise Lost()
    units = np.array([*(hi-lo), hi[0]-lo[0]])
    origin = np.array([*lo, 0])
    try:
        model = Path(sys.executable).resolve().parents[2]/'models/face_landmarker.task'
        if not model.is_file() or model.is_symlink() or model.stat().st_size > 8*1024*1024:
            raise Unavailable()
        payload = model.read_bytes()
    except OSError as exc:
        raise Unavailable() from exc
    if hashlib.sha256(payload).hexdigest() != MODEL_SHA256:
        raise Unavailable()
    try:
        # Import the task directly. The private runtime ships inference only.
        from mediapipe.tasks.python.vision import face_landmarker as vision
        from mediapipe.tasks.python.core.base_options import BaseOptions
        from mediapipe.tasks.python.vision.core.vision_task_running_mode import VisionTaskRunningMode
        from mediapipe.tasks.python.vision.core.image import Image as Frame, ImageFormat
        triangles = topology(vision.FaceLandmarksConnections.FACE_LANDMARKS_TESSELATION)
        options = vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_buffer=payload),
            running_mode=VisionTaskRunningMode.VIDEO, num_faces=2,
            min_face_detection_confidence=.55, min_face_presence_confidence=.55,
            min_tracking_confidence=.55)
        detector = vision.FaceLandmarker.create_from_options(options)
    except (ImportError, AttributeError, OSError, ValueError, RuntimeError) as exc:
        raise Unavailable() from exc
    result = []
    with detector:
        for index, frame in enumerate(frames):
            if index >= count+1:
                raise Lost()
            image = Frame(image_format=ImageFormat.SRGB, data=np.asarray(frame.crop((*lo, *hi))))
            try:
                reading = detector.detect_for_video(image, round(1000*index/float(fps)))
            except (ValueError, RuntimeError) as exc:
                raise Lost() from exc
            candidates = [np.array([(p.x, p.y, p.z) for p in face_points])*units+origin
                          for face_points in reading.face_landmarks if len(face_points) == POINTS]
            points, box = choose_face(candidates, expected)
            if result:
                previous = result[-1][0]
                step = np.linalg.norm(points[RIGID]-previous[RIGID], axis=1)
                if np.median(step) > .16*min(expected[2:]):
                    raise Ambiguous()
                points = .75*points+.25*previous
                transform = pose(result[0][0], points)
            else:
                transform = 1+0j, 0j
            result.append((points, transform))
            expected = box
    if not result or abs(len(result)-count) > 1:
        raise Lost()
    return Surface(result[0][0], triangles), result
