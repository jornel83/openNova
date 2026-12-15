#!/usr/bin/env python3
"""Prepare the reviewed seven-shot recast from the three project uploads, without generating video."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from storyboard_compiler import Storyboard, digest, safe_path, split_input


HERE = Path(__file__).resolve().parent
ASSETS = HERE.parent / "assets/fixed06"
RECIPE = json.loads((ASSETS / "recipe.json").read_text(encoding="utf-8"))
TEMPLATE_SHA = RECIPE["templateSha256"]
MANIFEST = "analysis/recast-storyboard.json"
TARGET = RECIPE["target"]
IMAGE_FRAMES = json.loads((ASSETS / "image-frames.json").read_text(encoding="utf-8"))
LAYOUT = {entry["id"]: entry for entry in RECIPE["shots"]}
CAPTION_LINES = {key: row["captionLines"] for key, row in LAYOUT.items() if "captionLines" in row}


def shot_intervals():
    start = 0
    for key, row in LAYOUT.items():
        end = row["endFrame"]
        frame = IMAGE_FRAMES.get(key, row)["frameIndex"]
        if not start <= frame < end:
            raise ValueError("配方代表帧不在镜头区间内")
        yield key, frame, start, end, row.get("label"), row.get("motion")
        start = end


SHOTS = tuple(shot_intervals())


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@contextmanager
def project_lock(directory):
    fd = os.open(directory / ".fixed-recast.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def project_uploads(root, names):
    uploads = [safe_path(root, name) for name in names]
    for path in uploads:
        if not path.is_relative_to(root / "inputs") or not path.is_file():
            raise ValueError("需要已上传的模板、前状态图和后状态图")
    return uploads


def extract_frames(template, scratch, indices):
    bin_dir = os.environ.get("OPENNOVA_BIN_DIR")
    ffmpeg = str(Path(bin_dir, "ffmpeg")) if bin_dir else "ffmpeg"
    select = "+".join(f"eq(n\\,{index})" for index in indices)
    subprocess.run([ffmpeg, "-nostdin", "-loglevel", "error", "-i", str(template), "-map", "0:v:0",
                    "-vf", "select=" + select, "-fps_mode", "vfr", "-frames:v", str(len(indices)),
                    str(scratch / "source-%02d.png")], check=True, capture_output=True)
    if not (scratch / f"source-{len(indices):02d}.png").is_file():
        raise ValueError("所选帧超出模板视频范围")


def extract_image_frame(root, names, frame_index, image_dir, portrait="before", *, still=False):
    """Prepare a scene reference for analysis and a separate single identity input for Spark."""
    from PIL import Image, ImageOps

    if type(frame_index) is not int or frame_index < 0 or not image_dir:
        raise ValueError("需要有效的模板帧号和分镜目录")
    root = Path(root).resolve(strict=True)
    if portrait not in ("before", "after"):
        raise ValueError("需要指定前状态或后状态原图")
    template, before, after = project_uploads(root, names)
    reference = before if portrait == "before" else after
    filename = portrait + ".png"
    analysis = safe_path(root, "analysis")
    dest = safe_path(root, image_dir)
    if analysis not in dest.parents:
        raise ValueError("分镜目录需位于项目 analysis 内")
    analysis.mkdir(mode=0o700, exist_ok=True)
    with project_lock(analysis), tempfile.TemporaryDirectory(dir=analysis, prefix=".recast-frame-") as temp:
        scratch = Path(temp)
        extract_frames(template, scratch, [frame_index])
        result = {"stage": "extracted", "frameIndex": frame_index, "portrait": portrait}
        input_size = (720, 1280)
        if still:
            # Only 1:1 and 9:16 edits are deployed. The geometric midpoint of
            # their aspect ratios (3:4) minimizes cropping at the final fit.
            with Image.open(scratch / "source-01.png") as frame:
                square = frame.width * 4 >= frame.height * 3
            if square:
                input_size = (1024, 1024)
            result["size"] = "2048x2048" if square else "864x1536"
        with Image.open(reference) as source:
            upright = ImageOps.exif_transpose(source).convert("RGB")
            # Identity must survive off-centre and wide photos. Only the final
            # layouts may crop; model references always keep the entire photo.
            image = ImageOps.pad(upright, input_size, method=Image.Resampling.LANCZOS, color="#808080")
            image.save(scratch / filename)
        pairs = {"templateFrame": (scratch / "source-01.png", safe_path(dest, "template.png")),
                 "reference": (scratch / filename, safe_path(dest, filename))}
        for key, (source, target) in pairs.items():
            sha = digest(source)
            if target.exists() and (not target.is_file() or digest(target) != sha):
                raise ValueError("分镜目录中已有不同的参考图，请使用新目录")
            result[key] = {"path": str(target.relative_to(root)), "sha256": sha}
        dest.mkdir(mode=0o700, parents=True, exist_ok=True)
        for source, target in pairs.values():
            if not target.exists():
                os.link(source, target)
        return result


def validated_images(root, images):
    from PIL import Image

    if not isinstance(images, list) or len(images) != len(IMAGE_FRAMES):
        raise ValueError("需要全部待生成镜头的首帧")
    selected = {}
    paths = set()
    for item in images:
        if not isinstance(item, dict) or set(item) != {"shotId", "frameIndex", "portrait", "purpose",
                                                       "path", "sha256", "label", "motionPrompt"}:
            raise ValueError("分镜首帧参数不完整")
        shot = item["shotId"]
        if (not isinstance(shot, str) or shot in selected or type(item["frameIndex"]) is not int
                or IMAGE_FRAMES.get(shot) != {k: item[k] for k in ("frameIndex", "portrait", "purpose")}):
            raise ValueError("分镜首帧与模板镜头不匹配")
        for field, limit in (("label", 160), ("motionPrompt", 4000)):
            text = item[field]
            if (not isinstance(text, str) or not text.strip() or len(text.encode("utf-16-le")) > limit * 2
                    or "\0" in text or field == "label" and any(ord(char) < 32 for char in text)):
                raise ValueError("分镜标题或动作提示词无效")
        if not isinstance(item["path"], str):
            raise ValueError("分镜首帧路径无效")
        path = safe_path(root, item["path"])
        if (path in paths or root / "analysis" not in path.parents or path.suffix.lower() != ".png"
                or not path.is_file() or path.stat().st_size > 30 * 1024 * 1024 or digest(path) != item["sha256"]):
            raise ValueError("分镜首帧路径或文件摘要不匹配")
        with Image.open(path) as image:
            if image.format != "PNG" or image.size != (864, 1536) or image.n_frames != 1:
                raise ValueError("需要 Spark 生成的 864×1536 单帧 PNG")
            image.load()
        paths.add(path)
        selected[shot] = dict(item, label=item["label"].strip(), motionPrompt=item["motionPrompt"].strip())
    return selected


def apply_template_caption(shot, frame, original, destination, layer_path=None):
    from PIL import Image, ImageChops, ImageFilter, ImageOps

    with Image.open(frame) as template, Image.open(original) as generated:
        result = generated.convert("RGB")
        layer = Image.new("RGBA", template.size)
        for row, box in enumerate(CAPTION_LINES[shot]):
            line = template.crop(box).convert("RGBA")
            x, y = box[:2]
            if LAYOUT[shot].get("rebuildOutline"):
                # The template's white knit blends into the white outline. Rebuild that
                # outline from the dark glyphs without importing any fabric or skin.
                glyphs = line.convert("L").point(lambda v: max(0, min(255, (135 - v) * 3)))
                outline = glyphs.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(0.5))
                for color, alpha in (("white", outline), ("black", glyphs)):
                    patch = Image.new("RGBA", alpha.size, color)
                    patch.putalpha(alpha)
                    layer.alpha_composite(patch, (x, y))
                continue
            # Black letters have a white outline. Only the yellow day number has an external black edge.
            white = Image.new("L", line.size)
            ink = Image.new("L", line.size)
            pixels = line.get_flattened_data()
            white.putdata([255 if min(r, g, b) > 205 else 0 for r, g, b, _ in pixels])
            ink.putdata([255 if max(r, g, b) < 80 or (r > 150 and g > 115 and b < 90 and g - b > 75)
                         else 0 for r, g, b, _ in pixels])
            text = ImageChops.lighter(white, ink)
            interior = (4, 4, line.width - 4, line.height - 4)
            mask = white.copy()
            mask.paste(text.crop(interior), interior)
            if row == 1:
                digit = (line.width - 43, 0, line.width, line.height)
                mask.paste(text.crop(digit), digit)
            # Close hairline gaps between the letters and their antialiased outlines.
            mask = ImageOps.expand(mask, 2).filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
            mask = mask.crop((2, 2, line.width + 2, line.height + 2))
            line.putalpha(mask.filter(ImageFilter.GaussianBlur(0.5)))
            layer.alpha_composite(line, (x, y))
        if layer_path:
            layer_path.parent.mkdir(exist_ok=True)
            layer.save(layer_path)
        overlay = layer.resize(result.size, Image.Resampling.LANCZOS)
        result.paste(overlay, mask=overlay.getchannel("A"))
        result.save(destination)


def captioned_preview(shot, frame, original, destination):
    folder = destination.parent.parent
    clean = folder / "frames" / destination.name
    clean.parent.mkdir(exist_ok=True)
    shutil.copyfile(original, clean)
    apply_template_caption(shot, frame, clean, destination, folder / "overlays" / destination.name)


def make_previews(root, uploads, scratch, output, images):
    from PIL import Image

    template, before, after = uploads
    extract_frames(template, scratch, [shot[1] for shot in SHOTS])
    compose = HERE / "compose_first_frame.py"

    def recast(portrait, frame, destination, *args):
        subprocess.run([sys.executable, str(compose), "--portrait", str(portrait),
                        "--template-frame", str(frame), "--output", str(destination), *map(str, args)],
                       check=True, capture_output=True)

    for index, (shot, *_) in enumerate(SHOTS, 1):
        frame = scratch / f"source-{index:02}.png"
        dest = output / (shot + ".png")
        layout = LAYOUT[shot]
        if "templateBelow" in layout:
            recast(before, frame, dest, "--panel", *layout["personPanel"])
            split_input(dest, output.parent / "frames" / dest.name, layout["templateBelow"])
        elif layout.get("keepOriginal"):
            shutil.copyfile(frame, dest)
        elif shot in images:
            original = safe_path(root, images[shot]["path"])
            if shot in CAPTION_LINES:
                captioned_preview(shot, frame, original, dest)
            else:
                shutil.copyfile(original, dest)
            if digest(original) != images[shot]["sha256"]:
                raise ValueError("生成首帧在制作分镜期间发生变化")
        elif "divider" in layout:
            upper = scratch / "upper.png"
            with Image.open(frame) as image:
                labels = Image.new("L", image.size)
                labels.paste(255, tuple(layout["labelBounds"]))
                labels.save(scratch / "labels.png")
            recast(before, frame, upper, "--panel", 0, 0, TARGET["width"], layout["divider"], "--foreground-mask", scratch / "labels.png")
            recast(after, upper, dest, "--panel", 0, layout["divider"], TARGET["width"], TARGET["height"], "--foreground-mask", scratch / "labels.png")
        else:
            raise ValueError("缺少本镜首帧：" + shot)


def documents(version, template, previews, images, template_sha=None):
    source = {"path": template, "sha256": template_sha or TEMPLATE_SHA}
    compiler = Storyboard(previews.parent, version, TARGET, source)
    for shot, _, start, end, label, prompt in SHOTS:
        layout = LAYOUT[shot]
        if shot in images:
            label = images[shot]["label"]
            prompt = images[shot]["motionPrompt"]
        if prompt:
            segment = {"source": {"shotId": shot}}
        elif layout.get("keepOriginal"):
            segment = {"source": dict(source, startFrame=start)}
        else:
            segment = {"source": compiler.local("previews/" + shot + ".png")}
        if "templateBelow" in layout:
            segment.update(bottom=dict(source, startFrame=start), topHeight=layout["templateBelow"],
                           topCrop="top", bottomCrop="bottom")
        if "transitionFrames" in layout:
            segment["transitionFrames"] = layout["transitionFrames"]
        compiler.append(shot, label, start, end, segment, motion=prompt, duration=4 if prompt else None)
    return compiler.finish()


def edition_hashes(directory):
    files = ["storyboard.json", "timeline.json", *("previews/" + row[0] + ".png" for row in SHOTS)]
    files.extend(f"{folder}/{key}.png" for folder in ("frames", "overlays") for key in LAYOUT
                 if safe_path(directory, f"{folder}/{key}.png").is_file())
    return {name: digest(safe_path(directory, name)) for name in files}


def matches_template(template, sha):
    if sha == TEMPLATE_SHA:
        return True
    try:
        from template_scan import match_reviewed
        return match_reviewed(template, HERE.parent / "assets/fixed06/frames.phash")
    except (ImportError, OSError, ValueError, KeyError, ZeroDivisionError, subprocess.SubprocessError):
        # Uncertain recognition returns to new-template analysis before any Spark work.
        return False


def prepare(root, names, images=None):
    root = Path(root).resolve(strict=True)
    uploads = project_uploads(root, names)
    template_sha = digest(uploads[0])
    if not matches_template(uploads[0], template_sha):
        return {"stage": "unsupported_template"}
    if images is None:
        return {"stage": "needs_images", "shots": [{"shotId": shot, **spec} for shot, spec in IMAGE_FRAMES.items()]}
    selected = validated_images(root, images)
    # Changing the recipe or one of its local composition resources gives the new edition a separate directory.
    resources = [Path(__file__), HERE / "compose_first_frame.py", HERE / "portrait_geometry.swift",
                 HERE / "storyboard_compiler.py", ASSETS / "recipe.json", ASSETS / "image-frames.json"]
    hashes = [template_sha, digest(uploads[1]), digest(uploads[2])]
    signature = json.dumps([names, hashes, [digest(p) for p in resources], selected],
                           sort_keys=True, ensure_ascii=False).encode()
    version = "fixed06-" + hashlib.sha256(signature).hexdigest()[:16]
    result = {"stage": "ready", "version": version, "manifestPath": MANIFEST}
    analysis = safe_path(root, "analysis")
    analysis.mkdir(mode=0o700, exist_ok=True)
    with project_lock(analysis), tempfile.TemporaryDirectory(dir=analysis, prefix=".fixed-recast-") as temp:
        scratch = Path(temp)
        dest = safe_path(root, "analysis/" + version)
        current = safe_path(root, MANIFEST)
        if not dest.exists():
            staged = scratch / "edition"
            previews = staged / "previews"
            staged.mkdir(mode=0o700)
            previews.mkdir(mode=0o700)
            make_previews(root, uploads, scratch, previews, selected)
            board, timeline = documents(version, names[0], previews, selected, template_sha)
            write_json(staged / "timeline.json", timeline)
            write_json(staged / "storyboard.json", board)
            write_json(staged / "checksums.json", edition_hashes(staged))
            if [digest(p) for p in uploads] != hashes:
                raise ValueError("上传素材在制作分镜期间发生变化，请重试")
            os.rename(staged, dest)
        else:
            checksums = safe_path(dest, "checksums.json")
            if edition_hashes(dest) != json.loads(checksums.read_text(encoding="utf-8")):
                raise ValueError("已保存的固定分镜文件发生变化，请核对项目目录")
            if [digest(p) for p in uploads] != hashes:
                raise ValueError("上传素材在等待准备分镜期间发生变化，请重试")
        # The complete versioned directory is in place before the sole, atomically replaced active pointer.
        edition = dest / "storyboard.json"
        if current.exists():
            if current.read_bytes() == edition.read_bytes():
                return result
            history = safe_path(root, "analysis/.recast-history")
            history.mkdir(mode=0o700, exist_ok=True)
            archive = safe_path(root, history.relative_to(root) / (digest(current) + ".json"))
            if not archive.exists():
                saved = scratch / "prior.json"
                shutil.copyfile(current, saved)
                os.replace(saved, archive)
        pointer = scratch / "active.json"
        shutil.copyfile(edition, pointer)
        os.replace(pointer, current)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("project", "template", "before", "after"):
        parser.add_argument("--" + name, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--extract-image-frame", type=int)
    mode.add_argument("--images-json")
    parser.add_argument("--image-dir")
    parser.add_argument("--portrait", choices=("before", "after"))
    parser.add_argument("--still", action="store_true")
    args = parser.parse_args()
    try:
        names = [args.template, args.before, args.after]
        if args.extract_image_frame is not None:
            result = extract_image_frame(args.project, names, args.extract_image_frame, args.image_dir,
                                         args.portrait or "before", still=args.still)
        elif args.image_dir is not None or args.portrait is not None or args.still:
            raise ValueError("分镜目录与人物参考需与模板帧号一起使用")
        else:
            images = json.loads(args.images_json) if args.images_json is not None else None
            result = prepare(args.project, names, images)
        print(json.dumps(result, ensure_ascii=False))
    except (ValueError, OSError, subprocess.SubprocessError, ImportError) as error:
        message = error.stderr.decode(errors="replace").strip()[-1500:] if isinstance(error, subprocess.CalledProcessError) and error.stderr else str(error)
        print(json.dumps({"stage": "error", "error": "fixed_recast_prepare_failed", "message": message}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
