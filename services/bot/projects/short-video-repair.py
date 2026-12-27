"""Local 24 fps YUV420p caption repair. Touch only approved pixels on a temporary video copy."""
import json
import sys
import numpy as np


def displacement(current, reference, xs, y, radius):
    # Match texture immediately above and below the hidden area. A small
    # regularizer prefers still pixels when the surface has no texture.
    values = np.arange(-radius, radius + 1, 2)
    dy, dx = np.meshgrid(values, values, indexing="ij")
    sy, sx = np.mgrid[-10:11:2, -21:22:3]
    rows = y + sy.ravel()
    shifts = []
    for x in xs:
        columns = np.clip(x + sx.ravel(), radius, current.shape[1] - 1 - radius)
        base = current[rows, columns].astype(np.float32)
        probe = reference[rows + dy[..., None], columns + dx[..., None]]
        cost = np.minimum(np.abs(probe - base), 34).mean(axis=-1) + .003 * (dx * dx + dy * dy)
        i, j = np.unravel_index(cost.argmin(), cost.shape)
        shifts.append([dy[i, j], dx[i, j]])
    padded = np.pad(np.array(shifts, dtype=float), ((1, 1), (0, 0)), mode="edge")
    return (padded[:-2] + 2 * padded[1:-1] + padded[2:]) / 4


def matched(frame, ref, rect):
    x0, y0, x1, y1 = rect
    xs = np.linspace(x0, x1, max(2, (x1-x0)//32 + 1)).astype(int)
    lo, hi = y0 - 13, y1 + 13
    radius = min(22, lo - 11, frame[0].shape[0] - hi - 12) // 2 * 2
    if radius < 4:
        raise ValueError()
    shifts = [displacement(frame[0], ref[0], xs, y, radius) for y in (lo, hi)]
    for k, src in zip([1, 2, 2], ref):
        y, x = np.mgrid[y0//k:y1//k, x0//k:x1//k]
        t = (k*y-lo)/(hi-lo)

        def warp(grid, axis):
            a, b = [np.interp(k*x, xs, row[:, axis])/k for row in shifts]
            return np.clip(grid + (1-t)*a + t*b, 0, src.shape[axis]-1.001)

        v, u = warp(y, 0), warp(x, 1)
        j, i = v.astype(int), u.astype(int)
        dv, du = v-j, u-i
        pixels = ((1-dv)*((1-du)*src[j, i] + du*src[j, i+1]) +
                  dv*((1-du)*src[j+1, i] + du*src[j+1, i+1]))
        distance = np.minimum(np.minimum(k*x-x0, x1-k*x), np.minimum(k*y-y0, y1-k*y))
        alpha = np.clip((distance+1)/7, 0, 1)
        yield pixels, alpha*alpha*(3-2*alpha), y, x


def repair(filename, width, height, regions):
    if (width, height) not in ((576, 1024), (1024, 576)):
        raise ValueError()
    raw = np.memmap(filename, mode="r+", dtype=np.uint8).reshape((-1, height*width*3//2))
    if not 1 <= len(raw) <= 384:
        raise ValueError()

    def planes(index):
        a, b, c = np.split(raw[index], [height*width, height*width*5//4])
        return a.reshape(height, width), b.reshape(height//2, width//2), c.reshape(height//2, width//2)

    occupied = np.zeros(len(raw), dtype=bool)
    for start, stop, _ in regions:
        occupied[start:stop] = True
    for start, stop, rect in regions:
        x0, y0, x1, y1 = rect

        def glyphs(t):
            # Reject nearby frames that still contain the same outlined glyphs.
            zone = planes(t)[0][y0:y1, x0:x1]
            mask = (zone[:, 2:-2] >= 196) & (np.minimum(zone[:, :-4], zone[:, 4:]) < 110)
            return int(mask.sum())

        peak = max(glyphs(t) for t in range(start, stop))
        if peak < 10:
            raise ValueError()

        def reference(candidates):
            for t in candidates:
                if not occupied[t] and glyphs(t) < max(7, .14*peak):
                    return t
            return None

        left = reference(range(start-1, max(-1, start-17), -1))
        right = reference(range(stop, min(len(raw), stop+16)))
        if left is None and right is None:
            raise ValueError()
        before = planes(right if left is None else left)
        after = planes(left if right is None else right)
        for t in range(start, stop):
            dest = planes(t)
            ratio = (t-start+1)/(stop-start+1)
            for plane, a, b in zip(dest, matched(dest, before, rect), matched(dest, after, rect)):
                pixels, blend, y, x = a
                replacement = pixels*(1-ratio) + b[0]*ratio
                plane[y, x] = np.rint(plane[y, x]*(1-blend) + replacement*blend).astype(np.uint8)
    raw.flush()


if __name__ == "__main__":
    repair(sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), json.loads(sys.argv[4]))
