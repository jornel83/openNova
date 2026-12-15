"""Stage one portrait revision. Only the host may publish the resulting edition."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from PIL import Image

import plan_storyboard as planner
import prepare_fixed_storyboard as fixed
from plan_storyboard import require
from prepare_fixed_storyboard import digest, safe_path, write_json


def read_document(directory, name):
    file = safe_path(directory, name)
    require(file.is_file() and file.stat().st_size <= 256 * 1024, "原分镜文件无效")
    return json.loads(file.read_text(encoding="utf-8"))


def replacement(root, image, specs, size=(864, 1536)):
    required = {"shotId", "frameIndex", "portrait", "purpose", "path", "sha256", "label", "motionPrompt"}
    require(set(image) in (required, required | {"size"}) and type(image["frameIndex"]) is int
            and specs.get(image["shotId"]) == {k: image[k] for k in ("frameIndex", "portrait", "purpose")},
            "修改请求与本版的可修改镜头不匹配")
    resolution = "%dx%d" % size
    require(planner.valid_text(image["label"], 160) and planner.valid_text(image["motionPrompt"], 4000)
            and isinstance(image["path"], str) and image.get("size", resolution) == resolution,
            "修改首帧的回执无效")
    path = safe_path(root, image["path"])
    require(path.is_relative_to(root / "analysis/recast-images") and path.name == "image.png"
            and path.is_file() and path.stat().st_size <= 30 * 1024 * 1024 and digest(path) == image["sha256"],
            "修改首帧路径或摘要不符")
    with Image.open(path) as preview:
        require(preview.format == "PNG" and preview.size == size and preview.n_frames == 1,
                "修改首帧的格式或尺寸不符")
        preview.load()
    return path


def fixed_draft(root, names, hashes, old, board, timeline, image, version, staged, scratch):
    checksums = read_document(old, "checksums.json")
    require(fixed.edition_hashes(old) == checksums, "原版文件发生变化")
    labels = {s["id"]: dict(label=s["label"], motionPrompt=s["prompt"])
              for s in board["shots"] if s["id"] in fixed.IMAGE_FRAMES}
    require(fixed.documents(old.name, names[0], old / "previews", labels, hashes[0]) == (board, timeline),
            "原版与上传模板不匹配")
    src = replacement(root, image, fixed.IMAGE_FRAMES)
    # The frame description carries a fresh motion suggestion. Update the
    # selected shot only after verifying the complete previous edition.
    labels[image["shotId"]]["motionPrompt"] = image["motionPrompt"]
    previews = staged / "previews"
    previews.mkdir()
    for key, index, *_ in fixed.SHOTS:
        dest = previews / (key + ".png")
        if key != image["shotId"]:
            shutil.copyfile(safe_path(old, "previews/" + dest.name), dest)
            require(digest(dest) == checksums["previews/" + dest.name], "原版预览发生变化")
            for kind in ("frames", "overlays"):
                relative = kind + "/" + dest.name
                if relative in checksums:
                    (staged / kind).mkdir(exist_ok=True)
                    shutil.copyfile(safe_path(old, relative), staged / relative)
                    require(digest(staged / relative) == checksums[relative], "原版图层发生变化")
        elif key in fixed.CAPTION_LINES:
            fixed.extract_frames(root / names[0], scratch, [index])
            fixed.captioned_preview(key, scratch / "source-01.png", src, dest)
        else:
            shutil.copyfile(src, dest)
    updated, edit = fixed.documents(version, names[0], previews, labels, hashes[0])
    write_json(staged / "storyboard.json", updated)
    write_json(staged / "timeline.json", edit)
    write_json(staged / "checksums.json", fixed.edition_hashes(staged))


def adaptive_draft(root, names, hashes, old, board, timeline, image, version, staged, scratch):
    plan = read_document(old, "plan.json")
    paths = [root / name for name in names]
    target, count, audio = planner.probe(paths[0])
    require(plan["inputs"] == hashes and board["target"] == target, "上传素材与原分镜不符")
    require(plan.get("compiler", 1) in (1, planner.COMPILER_VERSION), "原版编译规则暂不支持")
    legacy = plan.get("compiler", 1) == 1
    observations = [{k: v for k, v in row.items() if k not in ("start", "reuse", "duration")}
                    for row in plan["shots"]]
    rows = planner.classify(observations, target, count)
    indices = sorted({row["frameIndex"] for row in rows.values()})
    fixed.extract_frames(paths[0], scratch, indices)
    frames = {n: scratch / f"source-{i+1:02d}.png" for i, n in enumerate(indices)}
    specs = {req["shotId"]: {k: v for k, v in req.items() if k != "shotId"}
             for req in planner.plan(rows, frames, target["fps"], legacy=legacy)}
    key = image["shotId"]
    require(list(rows.values()) == plan["shots"] and key in specs, "分镜规划已变化或本镜不是独立生成的首帧")
    square = rows[key].get("still") and target["width"] * 4 >= target["height"] * 3
    src = replacement(root, image, specs, (2048, 2048) if square else (864, 1536))

    # Replay only the layout. Existing portraits are already fitted, and their original
    # Spark jobs need not be present. Restore unchanged PNGs byte for byte below.
    shots = {shot["id"]: shot for shot in board["shots"]}
    images = {name: dict(file=str(src if name == key else safe_path(old, f"previews/{name}.png")),
                         motionPrompt=shots[name].get("prompt")) for name in specs}
    updated = planner.render(staged, version, target, rows, names, hashes, paths, frames, images, audio, legacy=legacy)
    edit = read_document(staged, "timeline.json")
    affected = {key} | {name for name, row in rows.items() if row.get("reuse") == key}
    copied = {}
    for shot in updated["shots"]:
        name = shot["id"]
        row = rows[name]
        if name in affected or row.get("first") in affected or row.get("second") in affected:
            continue
        prior = safe_path(old, f"previews/{name}.png")
        dest = staged / "previews" / prior.name
        shutil.copyfile(prior, dest)
        # A split preview already contains its lower panel. Its original bytes
        # and any references to them take precedence over a second composition.
        copied[f"analysis/{version}/previews/{name}.png"] = digest(dest)
        if "templateBelow" in row and not legacy:
            clean = staged / "frames" / prior.name
            shutil.copyfile(safe_path(old, "frames/" + prior.name), clean)
            copied[f"analysis/{version}/frames/{name}.png"] = digest(clean)
    for preview in updated["previews"]:
        if "sha256" in preview and preview["path"] in copied:
            preview["sha256"] = copied[preview["path"]]

    for shot in updated["shots"]:
        ref = shot.get("firstFrame")
        if ref and ref["path"] in copied:
            ref["sha256"] = edit["firstFrames"][shot["id"]]["sha256"] = copied[ref["path"]]
    for segment in edit["segments"]:
        for panel in ("source", "bottom", "right"):
            ref = segment.get(panel)
            if ref and ref.get("path") in copied:
                ref["sha256"] = copied[ref["path"]]

    # Check that replay reproduces the approved layout and every unrelated source.
    # Only hashes of the replaced first frame (including still uses) may change.
    original_files = {f"analysis/{old.name}/previews/{key}.png": digest(safe_path(old, f"previews/{key}.png"))}
    if "templateBelow" in rows[key] and not legacy:
        original_files[f"analysis/{old.name}/frames/{key}.png"] = digest(safe_path(old, f"frames/{key}.png"))

    def original(value):
        if isinstance(value, list):
            return [original(v) for v in value]
        if not isinstance(value, dict):
            return value
        item = {k: original(v) for k, v in value.items()}
        for field in ("path", "timelinePath", "outputDir", "exportPath", "version"):
            if field in item:
                item[field] = item[field].replace(version, old.name, 1)
        if "sha256" in item and item.get("path") in original_files:
            item["sha256"] = original_files[item["path"]]
        return item

    require(original([updated, edit]) == [board, timeline], "分镜清单或时间线与原版规划不匹配")
    # Preserve explicit choreography. Only a generated shot whose motion was
    # inferred from the old portrait needs the replacement's suggestion.
    if "duration" in rows[key] and "motion" not in rows[key]:
        shot = next(s for s in updated["shots"] if s["id"] == key)
        shot["prompt"] = image["motionPrompt"]
    write_json(staged / "storyboard.json", updated)
    write_json(staged / "timeline.json", edit)


def revise(root, names, base_version, base_sha256, image):
    root = Path(root).resolve(strict=True)
    require(re.fullmatch(r"fixed06-[0-9a-f]{16}|adaptive-[0-9a-f]{24}", base_version)
            and isinstance(image, dict) and isinstance(image.get("shotId"), str), "需要有效的原版和单镜回执")
    inputs = fixed.project_uploads(root, names)
    analysis = safe_path(root, "analysis")
    old = safe_path(analysis, base_version)
    canonical = safe_path(root, fixed.MANIFEST)
    with fixed.project_lock(analysis), tempfile.TemporaryDirectory(dir=analysis, prefix=".revise-") as tmp:
        scratch = Path(tmp)
        staged = scratch / "edition"
        staged.mkdir(mode=0o700)
        board = read_document(old, "storyboard.json")
        timeline = read_document(old, "timeline.json")
        require(canonical.is_file() and digest(canonical) == base_sha256 == digest(old / "storyboard.json")
                and board["version"] == timeline["version"] == base_version, "原分镜已变化，请刷新后重试")
        hashes = [digest(p) for p in inputs]
        resources = [Path(__file__), Path(fixed.__file__), Path(planner.__file__),
                     Path(__file__).with_name("storyboard_compiler.py"), fixed.ASSETS / "recipe.json"]
        suffix = planner.fingerprint([base_sha256, names, hashes, image, [digest(p) for p in resources]])
        known = base_version.startswith("fixed06-")
        version = "fixed06-" + suffix[:16] if known else "adaptive-" + suffix
        render = fixed_draft if known else adaptive_draft
        render(root, names, hashes, old, board, timeline, image, version, staged, scratch)
        require([digest(p) for p in inputs] == hashes and digest(canonical) == base_sha256 == digest(old / "storyboard.json")
                and digest(safe_path(root, image["path"])) == image["sha256"], "修改期间素材或分镜已变化")
        dest = safe_path(analysis, version)
        if not dest.exists():
            os.rename(staged, dest)
        else:
            for file in staged.rglob("*"):
                if file.is_file():
                    require(digest(file) == digest(safe_path(dest, file.relative_to(staged))), "修订草稿已变化")
        return {"stage": "review", "version": version}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("project", "template", "before", "after", "base-version", "base-sha256", "image-json"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(revise(args.project, [args.template, args.before, args.after], args.base_version,
                                args.base_sha256, json.loads(args.image_json)), ensure_ascii=False))
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, ZeroDivisionError) as error:
        print(json.dumps({"stage": "error", "message": str(error)[:220]}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
