#!/usr/bin/env python3
"""Make a local identity-preserving first-frame candidate from an RGB portrait and one template panel."""
import argparse
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import sys

if __name__ == "__main__":
    runtime_python = os.environ.get("OPENNOVA_PORTRAIT_PYTHON") or (
        os.environ.get("OPENNOVA_PYTHON") if os.environ.get("OPENNOVA_PACKAGED") == "1" else None)
    if runtime_python and Path(sys.executable).absolute() != Path(runtime_python).absolute():
        os.execv(runtime_python, [runtime_python, *sys.argv])

import numpy as np
from PIL import Image, ImageFilter, ImageOps


def smooth(value):
    fraction = np.clip(value, 0, 1)
    return fraction * fraction * (3 - 2 * fraction)


def inverse_alignment(source, target):
    """Place both eyes by a similarity transform, preserving the shape of the face."""
    source_eyes, target_eyes = (np.asarray(face["eyes"]) for face in (source, target))
    a, b = (eyes[1] - eyes[0] for eyes in (source_eyes, target_eyes))
    source_span, target_span = np.linalg.norm(a), np.linalg.norm(b)
    if min(source_span, target_span) < 8:
        raise ValueError("Face too small for reliable eye alignment")
    angle = math.atan2(a[1], a[0]) - math.atan2(b[1], b[0])
    scale = source_span / target_span
    cosine, sine = scale * math.cos(angle), scale * math.sin(angle)
    matrix = np.array([[cosine, -sine], [sine, cosine]])
    offset = source_eyes.mean(axis=0) - matrix @ target_eyes.mean(axis=0)
    return (*matrix[0], offset[0], *matrix[1], offset[1])


def mask_float(image):
    return np.asarray(image.convert("L"), dtype=np.float32) / 255


def extend_background(frame, person_mask):
    """Estimate hidden background from a soft pyramid of visible surrounding pixels."""
    # Vision's semitransparent silhouette still contains traces of the old face
    # and hair. Exclude a margin before sampling real background.
    small = (max(1, frame.width // 4), max(1, frame.height // 4))
    matte = Image.fromarray((person_mask * 255).astype("uint8")).resize(small)
    kernel = 2 * max(1, round(frame.width / 180)) + 1
    expanded = matte.filter(ImageFilter.MaxFilter(kernel)).resize(frame.size, Image.Resampling.BILINEAR)
    confidence = (np.asarray(expanded) < 7).astype(np.float32)
    if not confidence.any():
        raise ValueError("No visible template background available around this subject")
    rgb = np.asarray(frame, dtype=np.float32)
    levels = []
    pixels, weights = rgb * confidence[:, :, None], confidence
    while min(weights.shape) > 1:
        size = (max(1, (weights.shape[1] + 1) // 2), max(1, (weights.shape[0] + 1) // 2))
        levels.append((pixels, weights))
        weights = np.asarray(Image.fromarray(weights).resize(size, Image.Resampling.BOX))
        pixels = np.stack([np.asarray(Image.fromarray(plane).resize(size, Image.Resampling.BOX))
                           for plane in pixels.transpose(2, 0, 1)], axis=2)
    current = np.broadcast_to(rgb[confidence > 0].mean(axis=0), pixels.shape).copy()
    for samples, cover in reversed(levels):
        size = (cover.shape[1], cover.shape[0])
        current = np.stack([np.asarray(Image.fromarray(plane).resize(size, Image.Resampling.BILINEAR))
                            for plane in current.transpose(2, 0, 1)], axis=2)
        weight = cover[:, :, None]
        # Samples are premultiplied by the local coverage.
        current = samples + current * (1 - weight)
    return current


def repair_region(image, box):
    """Reconstruct lettering in an explicitly selected strip from adjacent material."""
    left, top, right, bottom = box
    if not (0 <= left < right <= image.width and 0 <= top < bottom <= image.height):
        raise ValueError("A repair rectangle lies outside the template")
    data = np.asarray(image).copy()
    margin = 12
    padded = (max(0, left - margin), max(0, top - margin),
              min(image.width, right + margin), min(image.height, bottom + margin))
    area = image.crop(padded)
    pixels = np.asarray(area, dtype=np.float32).copy()
    x0, x1 = left - padded[0], right - padded[0]
    y0, y1 = top - padded[1], bottom - padded[1]
    luma = np.asarray(area.convert("L"), dtype=np.float32)
    # Strong dark glyphs with a light border commonly cross a fabric or skin
    # edge. Keep visible pixels between and around the letters as fill sources.
    dark = pixels.max(axis=2) < 90
    dark_fraction = dark[y0:y1, x0:x1].mean()
    if np.median(luma) > 85 and 0.015 < dark_fraction < 0.55:
        seed = dark | ((pixels[:, :, 0] > 140) & (pixels[:, :, 1] > 80)
                       & (pixels[:, :, 2] < pixels[:, :, 1] * 0.45))
        mask = np.asarray(Image.fromarray((seed * 255).astype("uint8"))
                          .filter(ImageFilter.MaxFilter(19))) > 0
    else:
        # Faint lettering on flat scenery is lighter than its immediate area.
        local = np.asarray(area.convert("L").filter(ImageFilter.MinFilter(11)), dtype=float)
        seed = luma - local > 4
        mask = np.asarray(Image.fromarray((seed * 255).astype("uint8"))
                          .filter(ImageFilter.MaxFilter(5))) > 0
    hidden = np.zeros(mask.shape, dtype=bool)
    hidden[y0:y1, x0:x1] = mask[y0:y1, x0:x1]
    valid = ~hidden
    while not valid.all():
        # Propagate colours inward from actual nearby material on all sides.
        # No rolling/wrapping at the picture boundary.
        weights = np.pad(valid.astype(np.float32), 1)
        colors = np.pad(pixels * valid[:, :, None], ((1, 1), (1, 1), (0, 0)))
        mass = np.zeros(valid.shape, dtype=np.float32)
        summed = np.zeros_like(pixels)
        h, w = valid.shape
        for dy, dx in ((0, 0), (0, 1), (0, 2), (1, 0), (1, 2), (2, 0), (2, 1), (2, 2)):
            mass += weights[dy:dy+h, dx:dx+w]
            summed += colors[dy:dy+h, dx:dx+w]
        frontier = ~valid & (mass > 0)
        if not frontier.any():
            raise ValueError("Repair rectangle covers the available reference texture")
        pixels[frontier] = summed[frontier] / mass[frontier, None]
        valid[frontier] = True
    # Relax the propagated colours while fixing the surrounding real texture.
    # This removes the facets produced by equal-distance fill fronts.
    for radius in (9, 9, 5, 3, 2):
        reconstruction = Image.fromarray(np.rint(pixels).astype("uint8"))
        blurred = np.asarray(reconstruction.filter(ImageFilter.GaussianBlur(radius)))
        pixels[hidden] = blurred[hidden]
    data[padded[1]:padded[3], padded[0]:padded[2]] = np.rint(pixels).astype("uint8")
    return Image.fromarray(data)


def compose(portrait, template, source_matte, target_matte, source_face, target_face):
    alignment = inverse_alignment(source_face, target_face)

    def aligned(image):
        return image.transform(template.size, Image.Transform.AFFINE, alignment, Image.Resampling.BICUBIC)

    subject = aligned(portrait)
    source_alpha = mask_float(aligned(source_matte.resize(portrait.size, Image.Resampling.BILINEAR)))
    template_alpha = mask_float(target_matte.resize(template.size, Image.Resampling.BILINEAR))
    x, y, width, height = target_face["box"]
    rows, cols = np.ogrid[:template.height, :template.width]
    chin = y + height
    source_pixels = np.asarray(subject, dtype=np.float32)
    base = np.asarray(template, dtype=np.float32)
    # Below the jaw, allow visible neck and side hair to meet the existing outfit.
    # Clothes and uncovered scenery retain the template pixels.
    below_chin = rows - chin
    shoulder_boundary = smooth((0.26 * height - below_chin) / (0.20 * height))
    in_neck = smooth((width * 0.35 - abs(cols - (x + width / 2))) / (width * 0.12))
    source_alpha *= shoulder_boundary
    source_alpha *= 1 - smooth((below_chin - 0.01 * height) / (0.18 * height)) * (1 - in_neck)
    small = (max(1, template.width // 4), max(1, template.height // 4))
    # Include stray old hair and segmentation fringes in the replacement area.
    silhouette = Image.fromarray((255 * template_alpha).astype("uint8")).resize(small)
    kernel = 2 * max(1, round(template.width / 144)) + 1
    silhouette = silhouette.filter(ImageFilter.MaxFilter(kernel)).filter(ImageFilter.GaussianBlur(1.5))
    silhouette = mask_float(silhouette.resize(template.size, Image.Resampling.BILINEAR))
    old_head = silhouette * smooth((0.06 * height - below_chin) / (0.16 * height))
    # The source portrait may be narrower than the old hairstyle. Remove the old
    # silhouette from the exposed scene using only visible template background.
    dark_hair = smooth((100 - base.max(axis=2)) / 35) * smooth((base[:, :, 0] - base[:, :, 2] + 5) / 20)
    side = smooth((abs(cols - (x + width / 2)) - width * 0.33) / (width * 0.12))
    trailing_hair = dark_hair * side * smooth((0.39 * height - below_chin) / (0.09 * height))
    old_head = np.maximum(old_head, silhouette * trailing_hair)
    scene = extend_background(template, template_alpha)
    plate = base + old_head[:, :, None] * (scene - base)
    left = max(0, int(x + width * 0.29))
    top = max(0, int(y + height * 0.21))
    right = min(template.width, int(x + width * 0.71))
    bottom = min(template.height, int(y + height * 0.76))
    if left >= right or top >= bottom:
        raise ValueError("The face is clipped outside the panel")
    core = np.s_[top:bottom, left:right]
    if np.quantile(source_alpha[core], 0.01) < 0.90:
        raise ValueError("The aligned portrait does not cover the target face")
    source_alpha[core] = 1
    result = np.rint(plate + source_alpha[:, :, None] * (source_pixels - plate)).clip(0, 255).astype("uint8")
    if not np.array_equal(result[core], source_pixels[core]):
        raise RuntimeError("Protected face pixels changed")
    return Image.fromarray(result), (left, top, right, bottom)


def read_rgb(path):
    with Image.open(path) as image:
        return ImageOps.exif_transpose(image).convert("RGB")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--portrait", required=True, type=Path)
    parser.add_argument("--template-frame", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path, help="New candidate PNG, never overwrites a previous version")
    parser.add_argument("--panel", nargs=4, type=int, metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"),
                        help="Single-person panel rectangle in template pixels; all other panels stay intact")
    parser.add_argument("--foreground-mask", type=Path,
                        help="Optional full-frame grayscale PNG: white retains original foreground occluders, black uses the composite")
    parser.add_argument("--repair-rect", nargs=4, type=int, action="append", default=[],
                        metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"),
                        help="Optional short strip containing source text, in full-frame pixels; inspect the repaired texture")
    args = parser.parse_args()
    if args.output.suffix.lower() != ".png" or args.output.exists():
        parser.error("--output must be a new PNG")
    if os.environ.get("OPENNOVA_PACKAGED") == "1":
        binary_dir = os.environ.get("OPENNOVA_BIN_DIR")
        executable = Path(binary_dir, "opennova-portrait-geometry") if binary_dir else None
        if not executable or not os.access(executable, os.X_OK):
            parser.error("The packaged portrait geometry helper is unavailable")
        geometry_command = [str(executable)]
    else:
        swift = shutil.which("swift")
        if not swift:
            parser.error("Local development requires macOS Vision and Swift")
        geometry_command = [swift, str(Path(__file__).with_name("portrait_geometry.swift"))]
    portrait, template = read_rgb(args.portrait), read_rgb(args.template_frame)
    panel = tuple(args.panel or (0, 0, template.width, template.height))
    if not (0 <= panel[0] < panel[2] <= template.width and 0 <= panel[1] < panel[3] <= template.height):
        parser.error("--panel lies outside the template")
    for region in args.repair_rect:
        template = repair_region(template, region)
    crop = template.crop(panel)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    # Stage on the destination filesystem. Linking publishes a complete file and
    # rejects an existing name even if another invocation raced us.
    with tempfile.TemporaryDirectory(dir=args.output.parent) as scratch:
        directory = Path(scratch)
        source, target = directory / "portrait.png", directory / "template.png"
        matte1, matte2 = directory / "portrait-matte.png", directory / "template-matte.png"
        portrait.save(source)
        crop.save(target)
        analysis = subprocess.run([*geometry_command,
                                   str(source), str(matte1), str(target), str(matte2)],
                                  capture_output=True, text=True)
        if analysis.returncode:
            parser.exit(1, analysis.stderr)
        geometries = json.loads(analysis.stdout)
        with Image.open(matte1) as source_matte, Image.open(matte2) as target_matte:
            composite, bounds = compose(portrait, crop, source_matte, target_matte, *geometries)
        if args.foreground_mask:
            with Image.open(args.foreground_mask) as mask_file:
                if mask_file.size != template.size or mask_file.mode != "L":
                    parser.error("--foreground-mask must match the full template dimensions and use grayscale L mode")
                occluders = mask_file.crop(panel)
            if occluders.crop(bounds).getbbox():
                parser.error("Foreground mask covers the protected face. Use another framing or an unobstructed panel.")
            composite = Image.composite(crop, composite, occluders)
        template.paste(composite, panel[:2])
        staged = directory / "candidate.png"
        template.save(staged)
        os.link(staged, args.output)
    left, top, right, bottom = bounds
    print(json.dumps({"output": str(args.output), "dimensions": template.size,
                      "protected_face_rect": [left + panel[0], top + panel[1], right + panel[0], bottom + panel[1]],
                      "protected_face_exact_pixels": (right - left) * (bottom - top),
                      "review_items": ["pose", "template_headwear_and_foreground_occlusion",
                                       "hair_and_collar_edges", "template_text"],
                      "status": "candidate_for_visual_review"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
