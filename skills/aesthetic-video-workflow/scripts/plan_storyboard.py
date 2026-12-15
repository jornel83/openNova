"""Turn observed template shots into a reviewable, unpublished OpenNova edition."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageOps

from prepare_fixed_storyboard import (digest, extract_frames, project_lock, project_uploads,
                                      safe_path, write_json)
from storyboard_compiler import Storyboard, split_input
from template_scan import inspect, probe, same_view, thumbnail

PORTRAITS = {"before", "after"}
PEOPLE = {"portrait", "wardrobe", "state"}
CLIPS = {"animation", "operation", "source"}
COMMON = {"id", "label", "endFrame", "frameIndex", "type", "transitionFrames", "caption"}
COMPILER_VERSION = 2


def require(condition, message):
    if not condition:
        raise ValueError(message)


def valid_text(value, limit):
    return (isinstance(value, str) and 0 < len(value) <= limit and value == value.strip()
            and not re.search(r"[\x00-\x1f]", value))


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:24]


def classify(shots, target, count):
    """Only semantic observations come from the agent. Paths, tools and timing belong to the host."""
    require(isinstance(shots, list) and 1 <= len(shots) <= 50, "需要按时间顺序提供 1 至 50 个镜头")
    rows = {}
    start = 0
    for obs in shots:
        require(isinstance(obs, dict) and isinstance(obs.get("id"), str), "缺少镜号")
        key, kind, end = obs["id"], obs.get("type"), obs.get("endFrame")
        require(re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", key) and key not in PORTRAITS
                and key.casefold() not in (i.casefold() for i in rows), "镜号无效或重复")
        require(valid_text(obs.get("label"), 120), key + " 需要简短画面说明")
        require(type(end) is int and start < end <= count, key + " 结束帧超出范围或镜头乱序")
        frame = obs.get("frameIndex", (start + end - 1) // 2)
        transition = obs.get("transitionFrames", 0)
        require(type(frame) is int and start <= frame < end, key + " 代表帧不在本镜内")
        require(type(transition) is int and 0 <= transition <= end-start and (start or not transition),
                key + " 转场长度无效")
        require(isinstance(kind, str) and kind in PEOPLE | CLIPS | {"compare"}, key + " 镜头类型无效")
        if "caption" in obs:
            require(valid_text(obs["caption"], 100) and not set(obs["caption"]) & set("{}\\"),
                    key + " 剪辑字幕无效")
        row = dict(obs, start=start, frameIndex=frame)
        allowed = COMMON
        if kind in PEOPLE:
            allowed = COMMON | {"portrait", "motion", "still", "independent", "templateBelow"}
            require(obs.get("portrait") in ("before", "after"), key + " 缺少对应的人物原照")
            require(all(type(obs.get(k, False)) is bool for k in ("still", "independent")), key + " 标记无效")
            if obs.get("still"):
                require("motion" not in obs and "templateBelow" not in obs, key + " 静态镜头不能包含动态指令")
            else:
                if kind == "portrait" or "motion" in obs:
                    require(valid_text(obs.get("motion"), 1500), key + " 需要符合原照视角的动作")
                require((end-start)/target["fps"] <= 15, key + " 超过 Veda 的时长上限，请按动作拆镜")
            if "templateBelow" in obs:
                cut = obs["templateBelow"]
                require(target["width"] * 16 == target["height"] * 9 and type(cut) is int
                        and 2 <= cut <= target["height"]-2 and cut % 2 == 0,
                        key + " 上下拼接需 9:16 原片和偶数分割位置")
        if kind == "compare":
            allowed = COMMON | {"layout", "first", "second", "divider"}
            require(obs.get("layout") in ("stack", "side"), key + " 需要指定左右或上下布局")
            axis = target["width" if obs["layout"] == "side" else "height"]
            cut = obs.get("divider", axis // 4 * 2)
            require(type(cut) is int and 2 <= cut <= axis-2 and cut % 2 == 0, key + " 分割位置无效")
            row["divider"] = cut
            roles = []
            for panel in ("first", "second"):
                ref = obs.get(panel)
                require(isinstance(ref, str), key + " 缺少对照来源")
                if ref in PORTRAITS:
                    roles.append(ref)
                else:
                    prior = rows.get(ref)
                    require(prior and prior["type"] in PEOPLE and "templateBelow" not in prior,
                            key + " 对照只能用原照或此前单人镜头")
                    require(prior.get("still") or (end-start)/target["fps"] <= 15, key + " 动态对照超时")
                    roles.append(prior["portrait"])
            require(len(set(roles)) == 2, key + " 前后对照需要两种不同状态")
        require(not set(obs) - allowed, key + " 含不适用的参数，请检查镜头类型")
        rows[key] = row
        start = end
    require(start == count, "末镜结束帧须等于模板总帧数")
    return rows


def plan(rows, frames, fps, *, legacy=False):
    """Only reuse a matching prior shot within the same project, before submitting any image."""
    unique = {}
    views = {}
    requests = []
    for key, row in rows.items():
        kind = row["type"]
        if kind not in PEOPLE:
            continue
        views[key] = thumbnail(frames[row["frameIndex"]])
        # A repeated identity alone never establishes scene or motion continuity.
        # An inferred action is unknown at this stage. Matching portraits or
        # missing action fields cannot establish equivalent performances.
        reusable = legacy or row.get("still") or "motion" in row
        if reusable and not row.get("independent") and "templateBelow" not in row:
            for name, prior in unique.items():
                if (not prior.get("independent") and "templateBelow" not in prior
                        and all(row.get(k) == prior.get(k) for k in ("type", "portrait", "motion"))
                        and bool(row.get("still")) == bool(prior.get("still"))
                        and (legacy or row["label"] == prior["label"])
                        and same_view(views[key], views[name], legacy=legacy)):
                    row["reuse"] = name
                    break
        if "reuse" not in row:
            unique[key] = row
            if kind in ("wardrobe", "state"):
                requests.append(dict(shotId=key, frameIndex=row["frameIndex"], portrait=row["portrait"], purpose=kind))
    # Plan the longest use, including a later comparison, before requesting Veda.
    for key, row in rows.items():
        refs = [row["first"], row["second"]] if row["type"] == "compare" else [key]
        for ref in refs:
            if ref in rows and rows[ref]["type"] in PEOPLE and not rows[ref].get("still"):
                master = unique[rows[ref].get("reuse", ref)]
                seconds = math.ceil((row["endFrame"] - row["start"]) / fps)
                master["duration"] = max(master.get("duration", 4), seconds)
    return requests


def check_images(root, requests, images):
    require(isinstance(images, list) and len(images) == len(requests), "首帧回执数量不符")
    result = {}
    for req, item in zip(requests, images):
        key = req["shotId"]
        require(isinstance(item, dict) and all(item.get(k) == v for k, v in req.items())
                and isinstance(item.get("path"), str) and valid_text(item.get("motionPrompt"), 4000),
                key + " 首帧来源与规划不符")
        path = safe_path(root, item["path"])
        require(path.is_relative_to(root / "analysis/recast-images") and path.name == "image.png"
                and path.is_file() and digest(path) == item.get("sha256"), key + " 首帧校验失败")
        result[key] = dict(item, file=str(path))
    return result


def opened(path):
    with Image.open(path) as im:
        return ImageOps.exif_transpose(im).convert("RGB")


def padded(im, bounds):
    return ImageOps.pad(im, bounds, method=Image.Resampling.LANCZOS, color="black")


def render(folder, version, target, rows, names, hashes, paths, frames, images, audio, *, legacy=False):
    original = {"path": names[0], "sha256": hashes[0]}
    compiler = Storyboard(folder, version, target, original if audio else "mute")
    width, height = target["width"], target["height"]
    size = (width, height)
    files = {}
    sources = {}
    raw = {"before": paths[1], "after": paths[2]}
    (folder / "previews").mkdir()

    def local(file):
        return compiler.local(file.relative_to(folder))

    def panel(ref, bounds):
        if ref in raw:
            path = folder / (ref + ".png")
            if not path.exists():
                opened(raw[ref]).save(path)
            return padded(opened(path), bounds), local(path)
        return padded(opened(files[ref]), bounds), sources[ref]

    for key, row in rows.items():
        start, end, kind = row["start"], row["endFrame"], row["type"]
        path = folder / "previews" / (key + ".png")
        files[key] = path
        segment = {}
        if "caption" in row:
            segment["caption"] = row["caption"]
        if row.get("transitionFrames"):
            segment["transitionFrames"] = row["transitionFrames"]
        label = row["label"]
        if "reuse" in row:
            ref = row["reuse"]
            shutil.copyfile(files[ref], path)
            segment["source"] = sources[ref]
            if row.get("still") and len(label) + len(ref) < 150:
                label += " · 复用 " + ref
        elif kind in CLIPS:
            opened(frames[row["frameIndex"]]).save(path)
            segment["source"] = dict(original, startFrame=start)
        elif kind == "compare":
            cut = row["divider"]
            horizontal = row["layout"] == "side"
            bounds = (cut, height) if horizontal else (width, cut)
            other = (width - cut, height) if horizontal else (width, height - cut)
            canvas = Image.new("RGB", size)
            first, segment["source"] = panel(row["first"], bounds)
            second, segment["right" if horizontal else "bottom"] = panel(row["second"], other)
            segment["leftWidth" if horizontal else "topHeight"] = cut
            canvas.paste(first, (0, 0))
            canvas.paste(second, (cut, 0) if horizontal else (0, cut))
            canvas.save(path)
        else:
            image = opened(images[key]["file"] if key in images else raw[row["portrait"]])
            if "templateBelow" in row:
                cut = row["templateBelow"]
                canvas = opened(frames[row["frameIndex"]])
                canvas.paste(padded(image, (width, cut)), (0, 0))
                segment.update(bottom=dict(original, startFrame=start), topHeight=cut, topCrop="top", bottomCrop="bottom")
            elif row.get("still") and key in images:
                canvas = ImageOps.fit(image, size, method=Image.Resampling.LANCZOS)
            else:
                # Veda's pinned workflow is portrait-only. The editor letterboxes it into the final canvas.
                canvas = padded(image, size if row.get("still") else (864, 1536))
            canvas.save(path)
            segment["source"] = local(path) if row.get("still") else {"shotId": key}
        sources[key] = segment["source"]
        if "templateBelow" in row and not legacy:
            split_input(path, folder / "frames" / path.name, row["templateBelow"])
        motion = None
        if "duration" in row:
            motion = row.get("motion") or images[key]["motionPrompt"]
        compiler.append(key, label, start, end, segment, motion=motion, duration=row.get("duration"))
    board, timeline = compiler.finish()
    write_json(folder / "timeline.json", timeline)
    write_json(folder / "storyboard.json", board)
    plan = dict(shots=list(rows.values()), inputs=hashes)
    if not legacy:
        plan["compiler"] = COMPILER_VERSION
    write_json(folder / "plan.json", plan)
    return board


def prepare(root, names, shots=None, images=None):
    root = Path(root).resolve(strict=True)
    paths = project_uploads(root, names)
    target, count, audio = probe(paths[0])
    hashes = [digest(p) for p in paths]
    analysis = safe_path(root, "analysis")
    analysis.mkdir(mode=0o700, exist_ok=True)
    with project_lock(analysis), tempfile.TemporaryDirectory(dir=analysis, prefix=".adaptive-") as tmp:
        scratch = Path(tmp)
        staged = scratch / "edition"
        staged.mkdir(mode=0o700)
        if shots is None:
            for role, path in zip(("前状态", "后状态"), paths[1:]):
                try:
                    with Image.open(path) as image:
                        image.verify()
                except OSError as error:
                    raise ValueError(role + "原照无法读取") from error
            cuts, sheets, signature = inspect(paths[0], scratch, target, count)
            for name in sheets:
                os.rename(scratch / name, staged / name)
            key = "scan-" + fingerprint([hashes[0], [digest(staged / s) for s in sheets]])
            result = dict(stage="observed", target=target, totalFrames=count, hasAudio=audio,
                          candidateCuts=cuts, signature=signature, sheets=["analysis/" + key + "/" + name for name in sheets])
        else:
            rows = classify(shots, target, count)
            indices = sorted({r["frameIndex"] for r in rows.values()})
            extract_frames(paths[0], scratch, indices)
            frames = {n: scratch / f"source-{i+1:02d}.png" for i, n in enumerate(indices)}
            requests = plan(rows, frames, target["fps"])
            reuse = {k: r["reuse"] for k, r in rows.items() if "reuse" in r}
            if requests and images is None:
                return dict(stage="needs_images", shots=requests, reuse=reuse)
            receipts = check_images(root, requests, images or [])
            resources = [Path(__file__), Path(__file__).with_name("storyboard_compiler.py"),
                         Path(__file__).with_name("template_scan.py")]
            key = "adaptive-" + fingerprint([names, hashes, rows, images, [digest(p) for p in resources]])
            board = render(staged, key, target, rows, names, hashes, paths, frames, receipts, audio)
            result = dict(stage="review", version=key, previews=board["previews"], reuse=reuse,
                          images=[r["shotId"] for r in requests],
                          generateShots=[s["id"] for s in board["shots"] if s["kind"] == "generate"])
        require(hashes == [digest(p) for p in paths], "准备期间素材已变化")
        dest = safe_path(analysis, key)
        if not dest.exists():
            os.rename(staged, dest)
        else:
            for entry in staged.rglob("*"):
                if entry.is_file():
                    require(digest(entry) == digest(safe_path(dest, entry.relative_to(staged))),
                            "本版内容已变更，请核对原有文件")
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("project", "template", "before", "after"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--shots-json", type=json.loads)
    parser.add_argument("--images-json", type=json.loads)
    args = parser.parse_args()
    try:
        print(json.dumps(prepare(args.project, [args.template, args.before, args.after],
                                 args.shots_json, args.images_json), ensure_ascii=False))
    except (ValueError, TypeError, OSError, subprocess.SubprocessError, ZeroDivisionError, KeyError) as error:
        print(json.dumps({"stage": "error", "message": str(error)[:220]}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
