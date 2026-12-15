"""Measure uploaded media and build numbered contact sheets for the foreground visual reader."""
from fractions import Fraction
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess

import numpy as np
from PIL import Image, ImageDraw


def executable(name):
    directory = os.environ.get("OPENNOVA_BIN_DIR")
    return str(Path(directory) / name) if directory else name


def probe(template):
    streams = json.loads(subprocess.check_output([
        executable("ffprobe"), "-v", "error", "-show_streams", "-of", "json", str(template)
    ], stderr=subprocess.PIPE))["streams"]
    video = next((s for s in streams if s["codec_type"] == "video"), None)
    if not video:
        raise ValueError("模板缺少视频流")
    audio = next((s for s in streams if s["codec_type"] == "audio"), None)
    w, h = video["width"], video["height"]
    if any(abs(s.get("rotation", 0)) % 180 == 90 for s in video.get("side_data_list", [])):
        w, h = h, w
    fps = float(Fraction(video["avg_frame_rate"]))
    if not 1 <= fps <= 60 or max(w, h) > 3840 or min(w, h) < 2 or w % 2 or h % 2:
        raise ValueError("模板的尺寸或帧率超出本地剪辑范围，需按实测画幅单独准备时间线")
    count = int(video.get("nb_frames") or 0)
    if not count:
        count = int(subprocess.check_output([
            executable("ffprobe"), "-v", "error", "-count_frames", "-select_streams", "v:0",
            "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(template)
        ], stderr=subprocess.PIPE))
    if count < 1:
        raise ValueError("模板无有效视频帧")
    # Frame numbers are used for the source trims too. Refuse a drifting time base
    # before any model calls instead of silently shifting the operation or ending.
    if video.get("r_frame_rate") != video.get("avg_frame_rate"):
        timestamps = json.loads(subprocess.check_output([
            executable("ffprobe"), "-v", "error", "-select_streams", "v:0", "-show_frames",
            "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", str(template)
        ], stderr=subprocess.PIPE))["frames"]
        times = [float(f["best_effort_timestamp_time"]) for f in timestamps]
        if len(times) != count or any(abs((t-times[0])*fps-i) > 1 for i, t in enumerate(times)):
            raise ValueError("模板时间戳不均匀，需按实测时间单独准备剪辑时间线")
    if audio and float(audio.get("duration", count / fps)) < (count - 1) / fps:
        raise ValueError("模板音轨短于画面，请核对音轨或按实测情况单独准备时间线")
    return {"width": w, "height": h, "fps": fps, "duration": count / fps}, count, bool(audio)


def inspect(template, folder, target, count):
    # Scan presentation-order frames. Only two low-resolution frames are kept in memory.
    cmd = [executable("ffmpeg"), "-nostdin", "-v", "error", "-i", str(template), "-map", "0:v:0",
           "-vf", "scale=64:36:flags=area", "-fps_mode", "passthrough", "-pix_fmt", "rgb24",
           "-f", "rawvideo", "-"]
    signature = hashlib.sha256(json.dumps(target, sort_keys=True).encode())
    prior = None
    peaks = []
    i = 0
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as process:
        while data := process.stdout.read(64 * 36 * 3):
            signature.update(data)
            frame = np.frombuffer(data, dtype=np.uint8).astype(np.int16)
            if prior is not None:
                score = float(np.abs(frame - prior).mean())
                if score >= 19:
                    if peaks and i - peaks[-1][0] <= 2:
                        if score > peaks[-1][1]:
                            peaks[-1] = (i, score)
                    else:
                        peaks.append((i, score))
            prior, i = frame, i + 1
        if process.wait() or i != count:
            raise ValueError("模板解码帧数与视频信息不一致，请核对实际时间线")
    cuts = sorted(x for x, _ in sorted(peaks, key=lambda p: -p[1])[:49])
    # Include the last valid image, short scenes and intervals without abrupt cuts.
    step = max(1, round(target["fps"] / 2), math.ceil(count / 60))
    indices = sorted({0, count-1, *range(0, count, step),
                      *((a + b - 1) // 2 for a, b in zip([0] + cuts, cuts + [count]))})
    select = "+".join(f"eq(n\\,{index})" for index in indices)
    subprocess.run([executable("ffmpeg"), "-nostdin", "-v", "error", "-i", str(template),
                    "-map", "0:v:0", "-vf", f"select={select},scale=304:272:force_original_aspect_ratio=decrease",
                    "-fps_mode", "passthrough", str(folder / "sample-%03d.png")], check=True, capture_output=True)
    sheets = []
    for start in range(0, len(indices), 20):
        part = indices[start:start + 20]
        sheet = Image.new("RGB", (4 * 320, math.ceil(len(part) / 4) * 302), "#121720")
        draw = ImageDraw.Draw(sheet)
        for j, index in enumerate(part):
            x, y = (j % 4) * 320, (j // 4) * 302
            with Image.open(folder / f"sample-{start+j+1:03d}.png") as image:
                sheet.paste(image, (x + (320-image.width)//2, y + (272-image.height)//2))
            draw.text((x+12, y+277), f"#{index}  /  {index/target['fps']:.3f} s", fill="white")
        name = f"sheet-{len(sheets) + 1}.jpg"
        sheet.save(folder / name, quality=92)
        sheets.append(name)
    return cuts, sheets, signature.hexdigest()


def thumbnail(path):
    with Image.open(path) as im:
        return np.asarray(im.convert("RGB").resize((64, 64), Image.Resampling.BOX), dtype=np.int16)


def same_view(left, right, *, legacy=False):
    """A conservative veto for reuse in addition to state, edit, and motion equality."""
    diff = np.abs(left - right)
    if diff.mean() > 4 or np.percentile(diff, 95) > 14 or diff[12:52, 12:52].mean() > 5:
        return False
    if legacy:
        return True
    # A small local change (tape, bandage) can be diluted in the frame mean.
    # Reject high-contrast changes even when only a single small tile differs.
    tiles = diff.reshape(16, 4, 16, 4, 3).mean(axis=(1, 3, 4))
    return tiles.max() <= 14 and diff.max() <= 48


def frame_signatures(template):
    """Per-frame low-frequency perceptual hashes and mean colors, never source frames."""
    pixels = subprocess.check_output([
        executable("ffmpeg"), "-nostdin", "-v", "error", "-i", str(template),
        "-map", "0:v:0", "-vf", "scale=24:32:flags=area", "-frames:v", "406",
        "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"
    ], stderr=subprocess.PIPE)
    rgb = np.frombuffer(pixels, dtype=np.uint8).reshape((405, 32, 24, 3))
    def basis(n, k):
        return np.cos(np.arange(k)[:, None] * (np.arange(n) + .5) * np.pi / n)
    coefficients = basis(32, 16) @ rgb.mean(axis=3) @ basis(24, 8).T
    signs = np.packbits((coefficients > 0).reshape(405, -1), axis=1)
    means = np.rint(rgb.mean(axis=(1, 2))).astype(np.uint8)
    return np.concatenate((signs, means), axis=1)


def match_reviewed(template, reference):
    # The original template's crop windows, text positions and source audio require
    # the same geometry, exact time base, every scene and a complete soundtrack.
    target, count, audio = probe(template)
    if (not audio or count != 405 or target != {"width":720, "height":1280, "fps":30, "duration":13.5}):
        return False
    expected = np.frombuffer(reference.read_bytes(), dtype=np.uint8).reshape((405, 19))
    current = frame_signatures(template)
    colors = np.abs(current[:, 16:].astype(np.int16) - expected[:, 16:])
    distance = np.unpackbits(current[:, :16] ^ expected[:, :16], axis=1).sum(axis=1)
    return bool(colors.max() <= 3 and distance.max() <= 7 and distance.mean() <= 1.5)
