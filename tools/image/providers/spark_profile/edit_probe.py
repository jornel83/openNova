#!/usr/bin/env python3
"""Resolve, warm and audit H3 Image FA4 shapes in the task's isolated containers."""

import argparse
from functools import partial
import hashlib
import json
import os
import sys
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

from fa4_2k_probe import cache_root, file_digest, install_cache_trace, read_json, write_json


# Upload dimensions and maximum encoder short edge. The old portrait upload
# is exactly 5/4 of the aligned encoder input. All other pairs are 32px aligned.
NATIVE = {
    (1536, 2048): ((768, 1024), 768),
    (2048, 2048): ((1024, 1024), 768),
    (2048, 1536): ((1024, 768), 768),
    (1152, 2048): ((576, 1024), 768),
    (2048, 1152): ((1024, 576), 768),
    (1024, 1024): ((1024, 1024), 768),
    (960, 1280): ((768, 1024), 768),
    (1280, 960): ((1024, 768), 768),
    (864, 1536): ((720, 1280), 576),
    (1536, 864): ((1024, 576), 768),
}


def native_layout(canvas, count, *, reference_mode=False):
    if type(reference_mode) is not bool or canvas not in NATIVE or not 0 <= count <= 16:
        raise ValueError("unexpected native canvas or input count")
    if reference_mode:
        if not 1 <= count <= 4:
            raise ValueError("expected one to four independent references")
        # All references are peers. The target is never inferred from slot 1.
        return None, 576
    return NATIVE[canvas]


def validate_independent_size(width, height):
    short, long = sorted((width, height))
    if (type(width) is not int or type(height) is not int
            or width % 32 or height % 32 or not 32 <= short <= 576
            or long > 1792 or 3 * long > 7 * short or width * height < 65536):
        raise ValueError("invalid independent reference grid")


def validate_independent_png(path, image):
    validate_independent_size(*image.size)
    # Pillow presents 16-bit truecolor PNGs as RGB too. Only admit 8-bit data.
    with path.open("rb") as stream:
        header = stream.read(29)
    if (image.format != "PNG" or image.mode != "RGB" or image.n_frames != 1
            or image.get_format_mimetype() != "image/png" or header[24:26] != b"\x08\x02"):
        raise ValueError("expected a static 8-bit RGB reference PNG")
    # Text chunks can follow IDAT. Pillow also reads orientation from raw
    # EXIF profiles and XMP, including transforms that preserve both axes.
    image.load()
    reserved = {"exif", "raw profile type exif", "raw profile type app1",
                "xmp", "xml:com.adobe.xmp", "raw profile type xmp", "transparency"}
    if any(key.strip().lower() in reserved for key in image.info) or image.getexif().get(274, 1) != 1:
        raise ValueError("reference must be opaque and normalized without EXIF or XMP")


def validate_reference_grids(spec):
    count = len(spec["references_sha256"])
    base, limit = native_layout((spec["width"], spec["height"]), count,
                                reference_mode=spec.get("reference_mode", False))
    if (spec["task"] != ("edit" if count else "create")
            or any(len(spec[key]) != count for key in (
                "reference_sizes", "vae_reference_grids", "qwen_image_grid_thw", "image_tokens_each"))):
        raise ValueError("unexpected native reference count")
    for i, (width, height) in enumerate(spec["reference_sizes"]):
        if base is None:
            validate_independent_size(width, height)
        short, long = sorted((width, height))
        grid = [height // 16, width // 16]
        if (short < 32 or short > limit or width % 32 or height % 32 or 3 * long > 7 * short
                or (base is not None and i == 0
                    and (width * base[1] != height * base[0] or short != min(limit, *base)))
                or list(spec["vae_reference_grids"][i]) != grid
                or spec["qwen_image_grid_thw"][i] != [1, *grid]
                or spec["image_tokens_each"][i] != width * height // 1024):
            raise ValueError("encoder would change the native reference geometry")


def edit_layout(width, height, count):
    if (width, height) == (864, 1536) and 1 <= count <= 16:
        return (720, 1280), 576
    if (width, height) == (2048, 2048) and 2 <= count <= 16:
        return (1024, 1024), 768
    raise ValueError("unexpected edit canvas or input count")


def geometry(args, *, sampling=None):
    from PIL import Image, ImageOps
    from transformers import AutoTokenizer

    from sglang.multimodal_gen.configs.pipeline_configs.minimax_h3_image import (
        MiniMaxH3ImagePipelineConfig,
    )
    from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.image_noise import (
        minimax_h3_image_reference_grid,
    )
    from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.image_canvas import (
        minimax_h3_image_generation_canvas,
    )
    from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.packed_sequence import (
        minimax_h3_packed_sequence_ref2va_blocks,
    )
    from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.reference_encoding import (
        minimax_h3_bound_image_reference,
    )

    if sampling is None:
        sampling = read_json(args.sampling)
    prompt = sampling["prompt"]
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("expected one nonempty edit prompt")
    references = [Path(name) for name in args.reference]
    width, height = sampling["width"], sampling["height"]
    if args.reference_mode and not args.native:
        raise ValueError("independent references require a native target")
    layout = (native_layout((width, height), len(references), reference_mode=args.reference_mode)
              if args.native else edit_layout(width, height, len(references)))
    base_size, edge = layout
    low = 32 if args.native else edge
    if (sampling["min_generation_area"] != width * height
            or minimax_h3_image_generation_canvas(width, height, width * height) != (width, height)):
        raise ValueError("unexpected native generation area")
    pipeline = MiniMaxH3ImagePipelineConfig()
    pipeline.load_from_json("/portrait_pipeline.json")
    if pipeline.min_generation_area != width * height or any(
        pipeline.edit_reference_short_edge_bounds(c) != (low, edge) for c in ("qwen", "vae")
    ):
        raise ValueError("unexpected edit pipeline configuration")

    model = Path(args.model_root)
    index = read_json(model / "model_index.json")
    tokenizer = AutoTokenizer.from_pretrained(
        model / "tokenizer", padding_side="right",
        use_fast=index["tokenizer"][1] != "Qwen2Tokenizer", local_files_only=True,
    )
    config = read_json(model / "transformer/config.json")
    heads = config["num_attention_heads"]
    head_dim = config["attention_head_dim"]
    if config["patch_size"] != [1, 2, 2] or (heads, head_dim) != (56, 128):
        raise ValueError("unexpected H3 Image transformer geometry")

    # All inputs share the same pinned bounds for both encoders, while each
    # keeps its own aspect ratio and its position in the prompt.
    images = []
    for reference in references:
        with Image.open(reference) as source:
            if source.format != "PNG" or source.n_frames != 1:
                raise ValueError("expected a nonanimated reference PNG")
            if args.reference_mode:
                validate_independent_png(reference, source)
                upright = source.copy()
            else:
                upright = ImageOps.exif_transpose(source).convert("RGB")
        if base_size is not None and not images and upright.size != base_size:
            raise ValueError("unexpected edit base size")
        bounded = minimax_h3_bound_image_reference(upright, min_short_edge=low, max_short_edge=edge)
        if args.reference_mode and bounded.size != upright.size:
            raise ValueError("unexpected independent reference resize")
        if args.native and upright.width * bounded.height != upright.height * bounded.width:
            raise ValueError("reference resize would change aspect ratio")
        images.append(bounded)
    if images:
        vision_grid, tokens, padded_tokens, text_rows = edit_presentation(
            args, model, tokenizer, prompt, images)
    else:
        # Match the pinned prompt-only presentation after Qwen alignment is removed.
        text_rows = len(tokenizer(prompt, add_special_tokens=False)["input_ids"][:4096])
        if not text_rows:
            raise ValueError("empty native token sequence")
        vision_grid, tokens, padded_tokens = [], [], None

    grids = [minimax_h3_image_reference_grid(*image.size) for image in images]
    ref_rows = sum(h * w // 4 for h, w in grids)
    target_h, target_w = height // 16, width // 16
    target_rows = target_h * target_w // 4
    used = text_rows + ref_rows + target_rows
    total = ((used + 15) // 16) * 16 + 16
    packed = minimax_h3_packed_sequence_ref2va_blocks(
        text_len=text_rows,
        latent_t=1, latent_h=target_h, latent_w=target_w, audio_t=0,
        ref_blocks=[{"kind": "image", "latent_h": h, "latent_w": w} for h, w in grids],
        seq_len=total,
    )
    bounds = packed["cu_seqlens"].tolist()
    if (bounds != [0, used, total] or packed["img_pos"].numel() != ref_rows + target_rows
            or tuple(packed["stream_layout"]["target_shape"]) != (1, target_h // 2, target_w // 2)):
        raise RuntimeError("pinned packed layout disagrees with the expected geometry")
    value = {
        "task": "edit" if images else "create", "width": width, "height": height,
        "dtype": "bfloat16", "heads": heads, "head_dim": head_dim,
        "prompt_sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
        "references_sha256": [file_digest(reference) for reference in references],
        "reference_sizes": [list(image.size) for image in images],
        "qwen_image_grid_thw": vision_grid,
        "qwen_image_tokens": sum(tokens),
        "image_tokens_each": tokens,
        "qwen_padded_tokens": padded_tokens,
        "vae_reference_grids": grids,
        "vae_reference_rows": ref_rows,
        "target_rows": target_rows,
        "variants": [
            {"name": "refiner", "bounds": [0, text_rows, text_rows]},
            {"name": "main", "bounds": bounds},
        ],
    }
    if args.native:
        value["native"] = True
        if args.reference_mode:
            value["reference_mode"] = True
        validate_reference_grids(value)
    if len(images) == 1:
        value["reference_sha256"] = value["references_sha256"][0]
    write_json(args.output, value)
    print("FA4_GEOMETRY " + json.dumps(value, sort_keys=True), flush=True)


def edit_presentation(args, model, tokenizer, prompt, images):
    from transformers import AutoProcessor
    from sglang.multimodal_gen.runtime.models.encoders.qwen3vl import Qwen3VLModel
    from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.presentation import (
        minimax_h3_image_presentation,
    )

    processor = AutoProcessor.from_pretrained(model / "processor", local_files_only=True)
    vision = processor.image_processor(images=images, return_tensors="pt")
    vision_grid = vision["image_grid_thw"]
    merge = int(processor.image_processor.merge_size)
    if vision_grid.shape != (len(images), 3) or merge <= 0:
        raise RuntimeError("unexpected Qwen image processor geometry")
    tokens = [int(row.prod().item()) // merge**2 for row in vision_grid]
    image_tokens = sum(tokens)

    # The model's multimodal RoPE helper depends only on a few config fields
    # when an image grid is supplied, so no text-encoder module is constructed.
    encoder = read_json(args.text_encoder_config)
    rope_config = SimpleNamespace(
        vision_config=SimpleNamespace(
            spatial_merge_size=encoder["vision_config"]["spatial_merge_size"],
        ),
        image_token_id=encoder["image_token_id"],
        video_token_id=encoder["video_token_id"],
        vision_start_token_id=encoder["vision_start_token_id"],
    )
    if rope_config.vision_config.spatial_merge_size != merge or image_tokens < 1:
        raise RuntimeError("Qwen processor and encoder image grids disagree")
    get_rope_index = partial(
        Qwen3VLModel.get_rope_index, SimpleNamespace(config=rope_config),
    )
    ids, tags, positions = minimax_h3_image_presentation(
        tokenizer,
        prompt=prompt,
        image_token_counts=tokens,
        get_rope_index=get_rope_index,
        image_grid_thw=vision_grid,
    )
    text_rows = tags.numel()
    if text_rows < 1 or ids.numel() % 8 or positions.shape != (3, 1, ids.numel()):
        raise RuntimeError("unexpected native Qwen presentation geometry")

    return vision_grid.tolist(), tokens, ids.numel(), text_rows


def validate_geometry(spec):
    if "reference_mode" in spec and (spec["reference_mode"] is not True or spec.get("native") is not True):
        raise ValueError("invalid independent reference mode")
    if (spec["dtype"], spec["heads"], spec["head_dim"]) != ("bfloat16", 56, 128):
        raise ValueError("unexpected warmup geometry")
    refiner, main = spec["variants"]
    text_rows = refiner["bounds"][1]
    width, height = spec["width"], spec["height"]
    count = len(spec["references_sha256"])
    grids = spec["vae_reference_grids"]
    sizes = spec["reference_sizes"]
    if spec.get("native") is True:
        validate_reference_grids(spec)
    else:
        base, edge = edit_layout(width, height, count)
        encoded = [side * edge // min(base) for side in base]
        if (spec["task"] != "edit" or sizes[0] != encoded or any(min(size) != edge for size in sizes)
                or grids[0] != [side // 16 for side in reversed(encoded)]):
            raise ValueError("unexpected legacy edit geometry")
    target_rows = (height // 16) * (width // 16) // 4
    reference_rows = sum((h // 2) * (w // 2) for h, w in grids)
    used_rows = text_rows + target_rows + reference_rows
    if (
        refiner != {"name": "refiner", "bounds": [0, text_rows, text_rows]}
        or main != {"name": "main", "bounds": [0, used_rows, ((used_rows + 15) // 16) * 16 + 16]}
        or spec["target_rows"] != target_rows
        or not all(len(values) == count for values in (grids, sizes, spec["qwen_image_grid_thw"], spec["image_tokens_each"]))
        or any(min(h, w) < 2 or (h | w) % 2 for h, w in grids)
        or sum(spec["image_tokens_each"]) != spec["qwen_image_tokens"]
        or spec["vae_reference_rows"] != reference_rows
        or text_rows <= spec["qwen_image_tokens"] or spec["qwen_image_tokens"] < count
    ):
        raise ValueError("geometry does not cover the scoped packed variants")


def warm(args):
    import torch
    from sglang.kernels.ops.attention.flash_attention import flash_attn_varlen_func

    root = cache_root()
    if any(root.iterdir()):
        raise RuntimeError("use a fresh task-owned FA4 warmup cache")
    spec = read_json(args.geometry)
    validate_geometry(spec)
    if not torch.cuda.get_device_name(0).startswith("NVIDIA GB10"):
        raise RuntimeError("this geometry is scoped to Spark's GB10")
    heads, head_dim = spec["heads"], spec["head_dim"]
    refiner, main = spec["variants"]
    observed = install_cache_trace("warm", root)
    variants = {}
    for variant in (refiner, main):
        bounds = variant["bounds"]
        fused = torch.zeros((bounds[-1], 3 * heads * head_dim), device="cuda", dtype=torch.bfloat16)
        q, k, v = (
            tensor.view(bounds[-1], heads, head_dim)
            for tensor in fused.split(heads * head_dim, dim=-1)
        )
        cu = torch.tensor(bounds, device="cuda", dtype=torch.int32)
        observed.clear()
        result = flash_attn_varlen_func(
            q, k, v, cu_seqlens_q=cu, cu_seqlens_k=cu,
            max_seqlen_q=bounds[1], max_seqlen_k=bounds[1],
            softmax_scale=head_dim**-0.5, causal=False, ver=4,
        )
        torch.cuda.synchronize()
        result = result[0] if isinstance(result, tuple) else result
        if result.shape != q.shape or result.dtype != q.dtype or not torch.isfinite(result).all().item():
            raise RuntimeError(f"invalid native FA4 output for {variant['name']}")
        if not observed:
            raise RuntimeError(f"no persistent FA4 forward key observed for {variant['name']}")
        variants[variant["name"]] = sorted(observed)
        del result, q, k, v, fused, cu

    objects = {}
    for relative in sorted(set().union(*variants.values())):
        path = root / relative
        if not path.is_file() or path.is_symlink() or not path.stat().st_size:
            raise RuntimeError(f"missing or invalid persistent FA4 object: {relative}")
        objects[relative] = {"bytes": path.stat().st_size, "sha256": file_digest(path)}
    proof = {
        "schema": 1, "geometry": spec, "variants": variants, "objects": objects,
        "device": torch.cuda.get_device_name(0),
        "compute_capability": list(torch.cuda.get_device_capability(0)),
    }
    write_json(args.output, proof)
    print("FA4_WARM_PROOF " + json.dumps(proof, sort_keys=True), flush=True)


RESIDENT_IN = Path("/resident/in")
RESIDENT_OUT = Path("/resident/out")


def resident_output(index):
    if type(index) is not int or not 0 <= index <= 3:
        raise ValueError("invalid H3 resident request index")
    return RESIDENT_OUT / str(index) if index else Path("/run-output")


def resident_spec(index):
    if index:
        spec = read_json(resident_output(index) / "fa4-geometry.json")
    else:
        spec = read_json("/fa4-warm.json")["geometry"]
    validate_geometry(spec)
    if (not spec.get("native") or spec.get("reference_mode") or len(spec["references_sha256"]) > 1
            or os.environ["H3_NATIVE_SIZE"] != f'{spec["width"]}x{spec["height"]}'):
        raise RuntimeError("unexpected resident geometry")
    return spec


def resident_reference(index):
    return RESIDENT_IN / str(index) / "reference.png" if index else Path("/reference.png")


def resident_draw(batch, seed):
    """Bind the spawned worker to this specific request, even for repeated seeds."""
    active = read_json(RESIDENT_OUT / "active.json")
    index = active["index"]
    spec = resident_spec(index)
    paths = [str(resident_reference(index))] if spec["references_sha256"] else []
    inputs = batch.image_path
    if isinstance(inputs, str):
        inputs = [inputs]
    if (batch.request_id != active["requestId"] or seed != active["seed"]
            or hashlib.sha256(batch.prompt.encode("utf-8")).hexdigest() != spec["prompt_sha256"]
            or (inputs or []) != paths or [file_digest(Path(p)) for p in paths] != spec["references_sha256"]):
        raise RuntimeError("resident sampler differs from this request")
    return spec, resident_output(index), dict(residentIndex=index, requestId=batch.request_id,
                                              references_sha256=spec["references_sha256"])


def install_resident_cache_trace():
    """Record successful checks downstream of the pinned image_audit guard."""
    from sglang.kernels.jit.cute_aot_cache import JITPersistentCache

    audited = JITPersistentCache.__contains__
    root = cache_root()
    recorded = set()

    def checked(cache, key):
        hit = audited(cache, key)
        directory = cache.cache_path
        if hit and directory.name == "fwd" and directory.is_relative_to(root):
            relative = (directory / f"{cache._key_to_hash(key)}.o").relative_to(root).as_posix()
            active = read_json(RESIDENT_OUT / "active.json")
            pair = (active["requestId"], relative)
            if pair not in recorded:
                path = resident_output(active["index"]) / "cache-hits.jsonl"
                with path.open("a") as log:
                    log.write(json.dumps(pair) + "\n")
                recorded.add(pair)
        return hit

    JITPersistentCache.__contains__ = checked


def install_sampling_audit():
    """Observe the pinned runtime's actual noise draw in its spawned worker."""
    if "H3_NATIVE_SIZE" not in os.environ:
        return
    from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3 import image_noise

    spec = read_json("/fa4-warm.json")["geometry"]
    validate_geometry(spec)
    if not spec.get("native") or os.environ["H3_NATIVE_SIZE"] != f'{spec["width"]}x{spec["height"]}':
        raise RuntimeError("sampling request differs from warmed canvas")
    # Recheck the actual read-only mounts inside the sampling container, where
    # even a swap between same-sized references must invalidate the evidence.
    inputs = os.environ.get("H3_REFERENCE_INPUTS")
    if (inputs is not None) != spec.get("reference_mode", False):
        raise RuntimeError("sampling mode differs from warmed geometry")
    identity = {}
    if inputs is not None:
        digests = [file_digest(Path(name)) for name in json.loads(inputs)]
        if digests != spec["references_sha256"]:
            raise RuntimeError("sampling references differ from warmed geometry")
        identity["references_sha256"] = digests
    original = image_noise.minimax_h3_image_noise
    patchify = image_noise.minimax_h3_patchify_video_latent
    resident = os.environ.get("H3_RESIDENT") == "1"
    if resident:
        install_resident_cache_trace()
    initial_spec, initial_identity = spec, identity

    # The flattened target has the same row count after a 90-degree swap.
    # Observe the actual [B,C,T,H,W] tensor before packing, without saving it.
    draws = []

    def record(latent, *, patch_size):
        if tuple(latent.shape[:3]) != (1, 24, 1) or tuple(patch_size) != (1, 2, 2):
            raise RuntimeError("unexpected H3 latent tensor")
        draws.append(list(latent.shape[3:]))
        return patchify(latent, patch_size=patch_size)

    def checked(batch, plan, server_args, *, reference_grids):
        spec, out, identity = initial_spec, Path("/run-output"), initial_identity
        if resident:
            spec, out, identity = resident_draw(batch, int(plan.seed))
        shape = plan.shape
        width, height = shape["width"], shape["height"]
        grid = [shape["video_latent_h"], shape["video_latent_w"]]
        if ((width, height) != (spec["width"], spec["height"])
                or shape["output_width"] is not None or shape["output_height"] is not None
                or grid != [height // 16, width // 16] or shape["video_latent_t"] != 1
                or shape["audio_latent_t"] != 0
                or [list(g) for g in reference_grids] != spec["vae_reference_grids"]):
            raise RuntimeError("runtime changed the native H3 sampling geometry")
        draws.clear()
        noise = original(batch, plan, server_args, reference_grids=reference_grids)
        rows, channels = noise.target_rows.shape
        if (rows, channels) != (spec["target_rows"], 96):
            raise RuntimeError("unexpected H3 target noise tensor")
        # Editing asks for the same cached draw twice. Never rewrite a proof.
        path = out / f"sampling-{int(plan.seed)}.json"
        if draws:
            if draws != [grid, *spec["vae_reference_grids"]]:
                raise RuntimeError("actual H3 noise grid differs from warmed geometry")
            h, w = draws[0]
            write_json(path, dict(seed=int(plan.seed), width=w*16, height=h*16, latent=draws[0],
                                  rows=rows, references=draws[1:], **identity))
        observed = sampling_size(read_json(path), int(plan.seed), spec)
        if (observed != os.environ["H3_NATIVE_SIZE"]
                or [list(g) for g in noise.reference_grids] != spec["vae_reference_grids"]):
            raise RuntimeError("inconsistent H3 target noise evidence")
        return noise

    image_noise.minimax_h3_patchify_video_latent = record
    image_noise.minimax_h3_image_noise = checked


def sampling_size(proof, seed, spec):
    """Bind each actual draw to its own seed, exact axes and CPU/FA4 reference grids."""
    width, height = proof["width"], proof["height"]
    if spec.get("reference_mode") and proof.get("references_sha256") != spec["references_sha256"]:
        raise RuntimeError("sampling receipt differs from ordered reference digests")
    if (not spec.get("native") or proof["seed"] != seed
            or (width, height) != (spec["width"], spec["height"])
            or proof["latent"] != [height // 16, width // 16]
            or proof["rows"] != width * height // 1024
            or proof["references"] != spec["vae_reference_grids"]):
        raise RuntimeError("invalid sampling receipt")
    return f"{width}x{height}"


def next_resident(index):
    """The host owns dispatch and a shorter idle deadline. Never wait indefinitely."""
    folder = RESIDENT_IN / str(index)
    ready = folder / "ready"
    # Allow the host's 240 s maximum plus sampling and dispatch latency.
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        if (RESIDENT_IN / "stop").exists():
            return None
        if ready.is_file():
            request = folder / "request.json"
            if (folder.is_symlink() or ready.is_symlink() or request.is_symlink()
                    or not request.is_file() or request.stat().st_size > 128 * 1024):
                raise ValueError("invalid resident job directory")
            data = read_json(request)
            if (not isinstance(data, dict) or set(data) != {"prompt", "seed", "referenceSha256"}
                    or type(data["seed"]) is not int or not 1 <= data["seed"] <= 2_147_483_644
                    or not isinstance(data["prompt"], str) or not data["prompt"].strip()):
                raise ValueError("invalid resident image request")
            return data
        time.sleep(0.2)
    return None


def wait_resident_stop():
    """Keep the last receipt visible until the host's running-container poll sees it."""
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline and not (RESIDENT_IN / "stop").exists():
        time.sleep(0.2)


def resident_params(index, data, defaults):
    out = resident_output(index)
    if index:
        out.mkdir(exist_ok=False)
    prompt, seed, digest = data["prompt"], data["seed"], data["referenceSha256"]
    ref = resident_reference(index)
    if ref.is_symlink() or (digest is None and ref.exists()) or (
            digest is not None and (not ref.is_file() or not 0 < ref.stat().st_size <= 20 * 1024**2
                                    or file_digest(ref) != digest)):
        raise ValueError("resident reference mismatch")
    paths = [str(ref)] if digest is not None else []
    if index:
        width, height = map(int, os.environ["H3_NATIVE_SIZE"].split("x"))
        # Recompute the packed layout for new text and images using the same
        # pinned geometry resolver, without allocating a second model.
        args = SimpleNamespace(model_root="/models/MiniMax-H3-Image",
                               text_encoder_config="/models/MiniMax-H3/text_encoder/config.json",
                               native=True, reference_mode=False, reference=paths,
                               output=str(out / "fa4-geometry.json"))
        geometry(args, sampling=dict(prompt=prompt, width=width, height=height, min_generation_area=width*height))
    spec = resident_spec(index)
    if (spec["prompt_sha256"] != hashlib.sha256(prompt.encode("utf-8")).hexdigest()
            or spec["references_sha256"] != ([digest] if paths else [])):
        raise RuntimeError("resident geometry does not match inputs")
    request_id = uuid.uuid4().hex
    marker = RESIDENT_OUT / "active.next"
    write_json(marker, dict(index=index, requestId=request_id, seed=seed))
    marker.replace(RESIDENT_OUT / "active.json")
    return dict(defaults, request_id=request_id, seed=seed, prompt=prompt, prompt_path=None,
                image_path=paths or None, output_path=str(out), output_file_name="smoke.png"), spec


def resident_loop(generator, generate, initial, seed, trace):
    """One CLI call, one exclusive generator, at most four separately admitted jobs."""
    warmed = read_json("/fa4-warm.json")
    data = dict(prompt=read_json("/run-output/sampling.json")["prompt"], seed=seed,
                referenceSha256=warmed["geometry"].get("reference_sha256"))
    for index in range(4):
        if index:
            data = next_resident(index)
            if data is None:
                return result
            del result
        params, spec = resident_params(index, data, initial)
        out = resident_output(index)
        image = out / "smoke.png"
        if image.exists() or (out / "smoke.json").exists() or (out / "cache-hits.jsonl").exists():
            raise FileExistsError("prior resident output")
        start = time.monotonic()
        result = generate(generator, sampling_params_kwargs=params, external_trace_header=trace)
        end = time.monotonic()
        if result is None or image.is_symlink() or not image.is_file():
            raise RuntimeError("missing resident image")
        evidence = read_json(out / f"sampling-{data['seed']}.json")
        if (sampling_size(evidence, data["seed"], spec) != os.environ["H3_NATIVE_SIZE"]
                or evidence.get("residentIndex") != index or evidence.get("requestId") != params["request_id"]
                or evidence.get("references_sha256") != spec["references_sha256"]):
            raise RuntimeError("unexpected resident sampling evidence")
        hits = set()
        for line in (out / "cache-hits.jsonl").read_text().splitlines():
            request_id, relative = json.loads(line)
            if request_id != params["request_id"]:
                raise RuntimeError("stale FA4 cache observation")
            hits.add(relative)
        if not hits or hits != warmed["objects"].keys():
            raise RuntimeError("missing resident FA4 cache evidence")
        receipt = dict(slot=1, seed=data["seed"], name=image.name, start=start, end=end,
                       seconds=round(end-start, 3), pid=os.getpid(), sha256=file_digest(image),
                       bytes=image.stat().st_size, sampling=evidence, residentIndex=index,
                       promptSha256=spec["prompt_sha256"], referenceSha256=data["referenceSha256"],
                       cacheHits=sorted(hits))
        pending = out / "smoke.part"
        write_json(pending, receipt)
        pending.rename(out / "smoke.json")
        print(f"RESIDENT_DONE index={index}", flush=True)
    wait_resident_stop()
    return result


def generate_series(count, seed):
    """Reuse the CLI's generator in this isolated container only."""
    from sglang.multimodal_gen.runtime.entrypoints.diffusion_generator import DiffGenerator

    generate = DiffGenerator.generate

    def series(self, sampling_params_kwargs=None, external_trace_header=None):
        if os.environ.get("H3_RESIDENT") == "1":
            if count != 1 or "H3_NATIVE_SIZE" not in os.environ or "H3_REFERENCE_INPUTS" in os.environ:
                raise ValueError("unsupported resident image request")
            return resident_loop(self, generate, sampling_params_kwargs, seed, external_trace_header)
        print(f"BATCH_BEGIN pid={os.getpid()} count={count}", flush=True)
        for index in range(count):
            # The same input and prompt keep the validated attention geometry.
            name = "smoke.png" if index == 0 else f"slot-{index+1}.png"
            path = Path("/run-output") / name
            if path.exists():
                raise FileExistsError(name)
            params = dict(sampling_params_kwargs, seed=seed + index, output_file_name=name,
                          request_id=uuid.uuid4().hex)
            start = time.monotonic()
            result = generate(self, sampling_params_kwargs=params, external_trace_header=external_trace_header)
            end = time.monotonic()
            if result is None or not path.is_file():
                raise RuntimeError("missing generated image")
            receipt = dict(slot=index+1, seed=params["seed"], name=name, start=start, end=end,
                           seconds=round(end-start, 3), pid=os.getpid(), sha256=file_digest(path),
                           bytes=path.stat().st_size)
            if "H3_NATIVE_SIZE" in os.environ:
                evidence = read_json(path.parent / f"sampling-{params['seed']}.json")
                spec = read_json("/fa4-warm.json")["geometry"]
                if sampling_size(evidence, params["seed"], spec) != os.environ["H3_NATIVE_SIZE"]:
                    raise RuntimeError("sampling size differs from request")
                receipt["sampling"] = evidence
            pending = path.with_suffix(".part")
            write_json(pending, receipt)
            pending.rename(path.with_suffix(".json"))
            print("BATCH_DONE " + json.dumps(receipt), flush=True)
            if index+1 == count:
                return result
            del result

    return DiffGenerator, generate, series


def run_series():
    from fa4_2k_probe import IMAGE_AUDIT_ENV, image_audit

    count = int(os.environ["H3_ONCE_COUNT"])
    seed = int(os.environ.get("H3_ONCE_SEED", "42"))
    if (count not in (1, 2, 3, 4) or not 1 <= seed <= 2_147_483_644
            or os.environ.get("CUDA_LAUNCH_BLOCKING") != "1"):
        raise ValueError("invalid edit series configuration")
    os.environ[IMAGE_AUDIT_ENV] = "1"
    image_audit()
    install_sampling_audit()
    from sglang.cli.main import main as sglang_main

    cls, original, series = generate_series(count, seed)
    cls.generate = series
    try:
        sys.argv = ["sglang", "generate", *sys.argv[3:]]
        sglang_main()
    finally:
        cls.generate = original


# SGLang spawns its GPU worker from the current main module.
if __name__ == "__mp_main__" and os.environ.get("H3_IMAGE_FA4_AUDIT") == "1":
    from fa4_2k_probe import image_audit
    image_audit()
    install_sampling_audit()


def main():
    if sys.argv[1:3] == ["series", "--"]:
        return run_series()
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    geometry_cli = commands.add_parser("geometry")
    geometry_cli.add_argument("--model-root", required=True)
    geometry_cli.add_argument("--text-encoder-config", default="/models/MiniMax-H3/text_encoder/config.json")
    geometry_cli.add_argument("--sampling", required=True)
    geometry_cli.add_argument("--reference", nargs="+", default=[])
    geometry_cli.add_argument("--native", action="store_true")
    geometry_cli.add_argument("--reference-mode", action="store_true")
    geometry_cli.add_argument("--output", required=True)
    warm_cli = commands.add_parser("warm")
    warm_cli.add_argument("--geometry", required=True)
    warm_cli.add_argument("--output", required=True)
    args = parser.parse_args()
    (geometry if args.mode == "geometry" else warm)(args)


if __name__ == "__main__":
    main()
