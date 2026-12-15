"""Compile one set of reviewed shot inputs into the host's board and edit timeline."""
import hashlib
from pathlib import Path
import re


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def safe_path(root, relative):
    rel = Path(relative)
    if rel.is_absolute() or ".." in rel.parts or not rel.parts:
        raise ValueError("需要项目内的相对路径")
    target = root / rel
    if target.resolve() != target:
        raise ValueError("项目制作路径中含有符号链接")
    return target


def split_input(preview, output, cut):
    """Retain the upper subject at the exact crop used by the editor."""
    from PIL import Image
    output.parent.mkdir(exist_ok=True)
    with Image.open(preview) as canvas:
        if not 0 < cut < canvas.height:
            raise ValueError("分屏位置超出首帧")
        upper = Image.new("RGB", canvas.size, "black")
        upper.paste(canvas.crop((0, 0, canvas.width, cut)))
        upper.save(output)


class Storyboard:
    """One compiler for fixed and observed layouts. Files live in an unpublished staging folder."""
    def __init__(self, folder, version, target, audio):
        self.folder = folder
        self.base = "analysis/" + version
        self.export = "exports/" + version
        self.board = dict(kind="recast_storyboard_v1", version=version, timelinePath=self.base + "/timeline.json",
                          exportPath=self.export + "/final.mp4", target=target, shots=[], previews=[])
        self.timeline = dict(kind="film_edit_v1", version=version, audio=audio, segments=[], firstFrames={})
        self.ids = set()
        self.cursor = 0

    def local(self, relative):
        return {"path": self.base + "/" + str(relative), "sha256": digest(safe_path(self.folder, relative))}

    def append(self, key, label, start, end, edit, *, motion=None, duration=None):
        fps = self.board["target"]["fps"]
        if (not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", key) or key.casefold() in self.ids
                or start != self.cursor or end <= start or len(self.ids) >= 50):
            raise ValueError("镜号或镜头时间线无效")
        self.ids.add(key.casefold())
        self.cursor = end
        preview = self.local("previews/" + key + ".png")
        shot = dict(id=key, label=label, kind="local", start=start/fps, end=end/fps)
        segment = dict(shot=key, inFrame=start, outFrame=end, **edit)
        first = "frames/" + key + ".png"
        layer = "overlays/" + key + ".png"
        layered = safe_path(self.folder, first).is_file()
        if safe_path(self.folder, layer).is_file():
            if not layered:
                raise ValueError("字幕图层缺少独立首帧")
            segment["overlay"] = self.local(layer)
        if duration is not None:
            if (not motion or not 4 <= duration <= 15 or duration < (end-start)/fps or
                    segment.get("source") != {"shotId": key}):
                raise ValueError("动态镜头的动作、时长或来源与时间线不符")
            # Legacy editions and ordinary full-frame shots share the same PNG.
            # A separate clean input is bound to the matching composite preview.
            if layered and "overlay" not in segment and "bottom" not in segment:
                raise ValueError("缺少分屏或字幕图层")
            reference = self.local(first) if layered else preview
            self.timeline["firstFrames"][key] = reference
            shot.update(kind="generate", model="minimax-h3-veda", firstFrame=reference, duration=duration,
                        outputDir=self.export + "/shots/" + key, prompt=motion)
        elif layered or "source" not in segment:
            raise ValueError("本地镜头的画面来源无效")
        self.board["shots"].append(shot)
        self.board["previews"].append({"id": key, **preview} if layered else {"id": key, "path": preview["path"]})
        self.timeline["segments"].append(segment)

    def finish(self):
        target = self.board["target"]
        if self.cursor != round(target["duration"] * target["fps"]):
            raise ValueError("镜头时间线未覆盖全片")
        return self.board, self.timeline
