"""Isolated H3 geometry experiment. Not part of provision.bundle() or the HTTP protocol."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import sys
import tempfile

from PIL import Image


# Only test the reviewed profile. The host runner separately checks the nine
# installed scripts and uses the original image, GPU locks, cutoff and PSI guard.
PROFILE = {
    "edit_probe.py": "9758637de4214cf8a32a2e5b09e648ef269de713765164950167b408eb0a1f14",
    "generate.py": "d3441af29c3def16102a579840e46a2313c924c6cb63b0677dd9f37cd9497877",
    "portrait_pipeline.json": "f3418c3544c2a6900d0486d7d79d213d5e915e6db21aa6cd282fdaf7ae3ea5a2",
    "portrait_stage.py": "6b304d0b1526d2f20ef02692b3fd2e97e1af9e32cbb89cf953a03e32ba95faab",
}
TARGET = "960x1280"
PROMPT = ("Use the first image as a character reference. Depict the same green robot "
          "with its gold visor and red chest badge aiming a bow in profile. "
          "Full figure, simple pixel art on a plain light blue background.")


def make_profile(source, folder):
    """Change one input pair in a private copy shared by CPU, warmup and sampling."""
    folder.mkdir(mode=0o700, exist_ok=False)
    for name, expected in PROFILE.items():
        data = (source / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError("review the changed profile before probing: " + name)
        if name == "edit_probe.py":
            original = b"(960, 1280): ((768, 1024), 768),"
            if data.count(original) != 1:
                raise ValueError("unexpected reference table")
            data = data.replace(original, b"(960, 1280): ((512, 512), 768),")
        with (folder / name).open("xb") as stream:
            stream.write(data)


def fixture(path):
    """Fixed synthetic input only. No user assets, prompt files or production jobs."""
    image = Image.new("RGB", (512, 512), "#c1e7f5")
    for color, boxes in (
        ("#17433d", [(176, 80, 336, 208), (176, 224, 336, 352),
                     (112, 224, 160, 336), (352, 224, 400, 336),
                     (176, 352, 240, 448), (272, 352, 336, 448)]),
        ("#28b878", [(192, 96, 320, 192), (192, 240, 320, 336)]),
        ("#fdc541", [(208, 128, 304, 160)]),
        ("#cb382f", [(240, 256, 272, 288)]),
    ):
        for box in boxes:
            image.paste(color, box)
    with path.open("xb") as stream:
        image.save(stream, "PNG")


def checked_reference(path):
    with Image.open(path) as image:
        if (image.format != "PNG" or image.n_frames != 1 or image.mode != "RGB"
                or "transparency" in image.info or "exif" in image.info):
            raise ValueError("probe requires a normalized opaque RGB PNG")
        if image.size != (512, 512):
            raise ValueError("probe requires the exact 512x512 reference")
        image.load()
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify(output, reference_digest, observed):
    root = output.parent.parent
    geometry = json.loads((root / "geometry/fa4-geometry.json").read_text())
    warmed = json.loads((root / "warm/fa4-warm.json").read_text())
    proof = json.loads((output.parent / "sampling-42.json").read_text())
    marker = json.loads(output.with_suffix(".json").read_text())
    if (not (root / "passed").is_file() or observed != [TARGET]
            or geometry != warmed["geometry"] or geometry["task"] != "edit"
            or geometry["native"] is not True or (geometry["width"], geometry["height"]) != (960, 1280)
            or geometry["prompt_sha256"] != hashlib.sha256(PROMPT.encode()).hexdigest()
            or checked_reference(root / "refs/01.png") != reference_digest
            or geometry["references_sha256"] != [reference_digest]
            or geometry["reference_sizes"] != [[512, 512]]
            or geometry["qwen_image_grid_thw"] != [[1, 32, 32]]
            or geometry["vae_reference_grids"] != [[32, 32]]
            or geometry["image_tokens_each"] != [256] or geometry["vae_reference_rows"] != 256
            or geometry["target_rows"] != 1200
            or proof != dict(seed=42, width=960, height=1280, latent=[80, 60], rows=1200, references=[[32, 32]])
            or marker["sampling"] != proof or marker["sha256"] != hashlib.sha256(output.read_bytes()).hexdigest()):
        raise RuntimeError("independent reference geometry not verified")
    with Image.open(output) as result:
        if result.format != "PNG" or result.size != (960, 1280) or result.n_frames != 1:
            raise RuntimeError("unexpected output")
        result.load()
    return dict(probeOnly=True, inputSize="512x512", samplingSize=observed[0], sha256=marker["sha256"])


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--profile", type=Path, required=True, help="Reviewed spark_profile directory")
    parser.add_argument("--run-once", metavar="ID", help="Authorized Spark test only. Stable 32-hex test ID")
    args = parser.parse_args()
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="h3-char-") as temp:
        folder = Path(temp).resolve()
        profile = folder / "profile"
        make_profile(args.profile, profile)
        reference = folder / "reference.png"
        fixture(reference)
        digest = checked_reference(reference)
        if args.run_once is None:
            print("Offline preflight only: synthetic 512x512 RGB -> 960x1280. No model invoked.")
            return
        if not re.fullmatch("[0-9a-f]{32}", args.run_once) or socket.gethostname() != "spark-469e":
            parser.error("expected a stable test ID and the pinned Spark host")
        sys.path.insert(0, str(profile))
        import generate

        # generate.run reserves runs/<id> with exist_ok=False before touching the GPU.
        run_id = "h3-image-probe-" + args.run_once
        print("Independent probe:", run_id, flush=True)
        observed = []
        output = generate.run(run_id, PROMPT, reference, lambda: None, size=TARGET, on_sampling=observed.append)
        print(json.dumps(verify(output, digest, observed)))


if __name__ == "__main__":
    main()
