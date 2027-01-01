"""Native H3 contract. All model, GPU, Docker and deployed-code dependencies are fakes."""
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace as Obj
import unittest
from unittest.mock import Mock, patch

from PIL import Image, ImageOps, PngImagePlugin

import test_spark_series_profile as series
from deploy.spark import probe_h3_character as character

H3 = "sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3"
CANVASES = {
    (1536, 2048): (768, 1024), (2048, 2048): (1024, 1024), (2048, 1536): (1024, 768),
    (1152, 2048): (576, 1024), (2048, 1152): (1024, 576),
    (1024, 1024): (1024, 1024), (960, 1280): (768, 1024), (1280, 960): (1024, 768),
    (864, 1536): (720, 1280), (1536, 864): (1024, 576),
}


def packed(**args):
    h, w = args["latent_h"], args["latent_w"]
    rows = h * w // 4 + sum(r["latent_h"] * r["latent_w"] // 4 for r in args["ref_blocks"])
    return dict(cu_seqlens=Obj(tolist=lambda: [0, args["text_len"] + rows, args["seq_len"]]),
                img_pos=Obj(numel=lambda: rows), stream_layout={"target_shape": (1, h // 2, w // 2)})


class NativeProfile(unittest.TestCase):
    def setUp(self):
        self.fake = series.SeriesProfileTest()
        self.addCleanup(self.fake.doCleanups)
        self.fake.setUp()
        self.root, self.probe, self.stage = self.fake.root, self.fake.probe, self.fake.stage
        self.profile = self.fake.offline_profile()
        sys.modules["edit_probe"] = self.probe
        self.probe.read_json = lambda p: json.loads(Path(p).read_text())
        self.probe.Path = Path
        self.probe.edit_presentation = self.presentation
        self.base = self.root / "base.png"
        self.aux = self.root / "style.png"
        Image.new("RGB", (450, 600)).save(self.aux)
        (self.root / "model_index.json").write_text('{"tokenizer":["","fake"]}')
        (self.root / "transformer").mkdir()
        config = dict(num_attention_heads=56, attention_head_dim=128, patch_size=[1, 2, 2])
        (self.root / "transformer/config.json").write_text(json.dumps(config))
        self.noise = Obj(minimax_h3_image_reference_grid=lambda w, h: (h // 16, w // 16))
        self.canvas_rule = Mock(side_effect=lambda w, h, a: (w, h))
        self.pack = Mock(side_effect=packed)
        self.active = None
        self.events = []
        self.bad = None

        def bound(image, *, min_short_edge, max_short_edge):
            if min(image.size) <= max_short_edge:
                return image
            return image.resize(tuple(side * max_short_edge // min(image.size) for side in image.size))

        tokenizer = lambda *a, **kw: {"input_ids": [1, 2, 3]}
        sys.modules.update({
            H3: Obj(image_noise=self.noise),
            H3 + ".image_noise": self.noise,
            H3 + ".image_canvas": Obj(minimax_h3_image_generation_canvas=self.canvas_rule),
            H3 + ".reference_encoding": Obj(minimax_h3_bound_image_reference=bound),
            H3 + ".packed_sequence": Obj(minimax_h3_packed_sequence_ref2va_blocks=self.pack),
            "transformers": Obj(AutoTokenizer=Obj(from_pretrained=lambda *a, **kw: tokenizer)),
            "sglang.multimodal_gen.configs.pipeline_configs.minimax_h3_image":
                Obj(MiniMaxH3ImagePipelineConfig=lambda: self.active),
        })

    @staticmethod
    def presentation(args, model, tokenizer, prompt, images):
        grids = [[1, im.height // 16, im.width // 16] for im in images]
        tokens = [h * w // 4 for _, h, w in grids]
        return grids, tokens, 2048, sum(tokens) + 3

    def cpu(self, run_id, out, prompt, reference, deadline, *, canvas, native, pipeline_path, reference_mode=False):
        settings = json.loads(pipeline_path.read_text())
        w, h = canvas
        self.active = Obj(load_from_json=lambda path: None, min_generation_area=settings["min_generation_area"],
                          edit_reference_short_edge_bounds=lambda c: tuple(
                              settings[f"edit_reference_{c}_{key}_short_edge"] for key in ("min", "max")))
        self.assertTrue(native)
        refs = reference if isinstance(reference, list) else ([] if reference is None else [reference])
        params = dict(prompt=prompt, width=w, height=h, min_generation_area=w*h)
        args = Obj(native=native, reference_mode=reference_mode, model_root=self.root,
                   sampling=out / "sampling.json", reference=refs,
                   output=out / "fa4-geometry.json")
        args.sampling.write_text(json.dumps(params))
        self.probe.geometry(args)
        return args.output

    def gpu(self, mode, run_id, out, prompt, *, cache, **kwargs):
        if mode == "warm":
            spec = json.loads(kwargs["geometry"].read_text())
            self.probe.validate_geometry(spec)
            obj = cache / "kernel"
            obj.write_bytes(b"core")
            proof = dict(geometry=spec, objects={"kernel": dict(bytes=4, sha256=series.digest(obj))})
            (out / "fa4-warm.json").write_text(json.dumps(proof))
            return
        w, h = kwargs["canvas"]
        self.fake.canvas = (w, h)
        warmed = json.loads((out / "fa4-warm.json").read_text())["geometry"]
        self.assertEqual((warmed["width"], warmed["height"]), (w, h))
        self.assertEqual(warmed["target_rows"], w*h//1024)
        (out / "container.log").write_text("FA4_CACHE phase=image event=disk-hit object=kernel")
        seen = set()

        def noise(batch, plan, server_args, *, reference_grids):
            if plan.seed not in seen:
                target = [h//16, w//16]
                if self.bad == "swapped_tensor":
                    target.reverse()
                for grid in [target, *reference_grids]:
                    tensor = Obj(shape=(1, 24, 1, *grid))
                    self.noise.minimax_h3_patchify_video_latent(tensor, patch_size=[1, 2, 2])
                seen.add(plan.seed)
            return Obj(reference_grids=reference_grids, target_rows=Obj(shape=(w*h//1024, 96)))

        self.noise.minimax_h3_image_noise = noise
        self.noise.minimax_h3_patchify_video_latent = Mock()
        orig = self.fake.generator.generate

        def draw(generator, sampling_params_kwargs, external_trace_header):
            shape = dict(width=w, height=h, output_width=None, output_height=None, video_latent_h=h//16,
                         video_latent_w=w//16, video_latent_t=1, audio_latent_t=0)
            if self.bad == "resize":
                shape.update(output_width=w, output_height=h)
            if self.bad == "swap":
                shape.update(width=h, height=w)
            plan = Obj(shape=shape, seed=sampling_params_kwargs["seed"])
            grids = warmed["vae_reference_grids"]
            if self.bad != "absent":
                for _ in range(2):  # the edit path reuses the cached draw
                    self.noise.minimax_h3_image_noise(None, plan, None, reference_grids=grids)
            return orig(generator, sampling_params_kwargs, external_trace_header)

        def read_json(path):
            return json.loads((out / Path(path).name).read_text())

        if kwargs.get("reference_mode") and self.bad != "mode":
            refs = kwargs["reference"]
            paths = [str(p) for p in refs] if isinstance(refs, list) else [str(refs)]
            if self.bad == "reordered":
                paths.reverse()
            inputs = {"H3_REFERENCE_INPUTS": json.dumps(paths)}
        else:
            inputs = {}
        with patch.object(self.fake, "root", out), patch.object(self.fake.generator, "generate", draw), \
                patch.object(self.probe, "Path", lambda p: out if p == "/run-output" else Path(p)), \
                patch.object(self.probe, "read_json", read_json), \
                patch.dict(os.environ, inputs, H3_NATIVE_SIZE=f"{w}x{h}", H3_ONCE_SEED=str(kwargs.get("seed", 42))):
            self.fake.run_count(kwargs["count"])
        if self.bad == "tamper":
            path = out / "sampling-42.json"
            path.write_text(json.dumps(dict(read_json(path), latent=[1, 1])))
        if self.bad == "identity":
            path, marker = out / "sampling-42.json", out / "smoke.json"
            proof = read_json(path)
            proof.pop("references_sha256")
            path.write_text(json.dumps(proof))
            marker.write_text(json.dumps(dict(read_json(marker), sampling=proof)))
        return 0

    def native(self, name, canvas, n, count=1):
        self.profile.prepare_geometry = self.cpu
        self.stage.run = self.gpu
        Image.new("RGB", CANVASES[canvas]).save(self.base)
        reference = [None, self.base, [self.base, self.aux]][n]
        self.events.clear()
        return self.profile.run(name, "keep", reference, lambda: None, size="%dx%d" % canvas,
                                count=count, on_sampling=self.events.append,
                                on_image=lambda i, path: self.events.append(i))

    def test_native_pipeline_all_30_combinations_including_portrait_create(self):
        for canvas in CANVASES:
            for n in (0, 1, 2):
                with self.subTest(canvas=canvas, n=n):
                    size = "%dx%d" % canvas
                    path = self.native(size + "-" + str(n), canvas, n)
                    with Image.open(path) as output:
                        self.assertEqual(output.size, canvas)
                    self.assertEqual(self.events, [size])
                    self.assertTrue((path.parent.parent / "passed").is_file())
                    proof = json.loads((path.parent / "sampling-42.json").read_text())
                    self.assertEqual((proof["width"], proof["height"]), canvas)
                    self.assertEqual(proof["latent"], [canvas[1]//16, canvas[0]//16])
                    self.assertEqual(proof["rows"], canvas[0]*canvas[1]//1024)
                    self.assertEqual(len(proof["references"]), n)
                    if n:
                        w, h = CANVASES[canvas]
                        if canvas == (864, 1536):
                            w, h = 576, 1024
                        elif w == h:
                            w, h = 768, 768
                        self.assertEqual(proof["references"][0], [h//16, w//16])
                    else:
                        self.assertFalse((path.parent.parent / "refs").exists())
                    inputs = self.pack.call_args.kwargs
                    self.assertEqual(len(inputs["ref_blocks"]), n)
                    self.assertEqual((inputs["latent_h"], inputs["latent_w"]), (canvas[1]//16, canvas[0]//16))
        self.assertEqual(self.fake.loads, 30)
        self.profile.square.prepare_geometry.assert_not_called()
        self.profile.square_edit.prepare_geometry.assert_not_called()

    def test_each_candidate_needs_its_own_evidence_before_publication(self):
        self.assertIsNone(self.native("series", (1536, 2048), 2, count=3))
        self.assertEqual(self.events, ["1536x2048", 0, "1536x2048", 1, "1536x2048", 2])
        self.assertEqual(self.fake.loads, 1)

    def test_missing_changed_or_resized_draw_never_publishes(self):
        for self.bad in ("resize", "swap", "swapped_tensor", "absent", "tamper"):
            with self.subTest(self.bad), self.assertRaises((RuntimeError, FileNotFoundError)):
                self.native(self.bad, (960, 1280), 1)
            self.assertFalse(self.events)
            self.assertFalse((self.root / "runs" / self.bad / "passed").exists())

    def test_rejects_wrong_encoder_grid_and_nearest_ratio_before_gpu(self):
        self.probe.edit_presentation = lambda *args: ([[1, 64, 48]], [768], 800, 790)
        with self.assertRaisesRegex(ValueError, "encoder"):
            self.native("transpose", (2048, 1536), 1)
        self.canvas_rule.side_effect = lambda w, h, area: (2048, 2048)
        with self.assertRaisesRegex(ValueError, "area"):
            self.native("wrong", (1536, 2048), 0)
        self.assertEqual(self.fake.loads, 0)

    def independent(self, name, refs, *, canvas=(960, 1280), seed=42, count=1):
        self.profile.prepare_geometry, self.stage.run = self.cpu, self.gpu
        self.events.clear()
        return self.profile.run(name, "same character", refs, lambda: None, reference_mode=True,
                                size="%dx%d" % canvas, count=count, seed=seed, on_sampling=self.events.append,
                                on_image=lambda i, path: self.events.append(i))

    def test_independent_single_and_four_references_preserve_order_on_every_native_canvas(self):
        dims = [(544, 768), (256, 256), (1344, 576), (384, 512)]
        refs = [self.root / f"ref-{i}.png" for i in range(4)]
        for i, ref in enumerate(refs):
            Image.new("RGB", dims[i], (i, 255, 0)).save(ref)
        for canvas in CANVASES:
            for n in (1, 4):
                with self.subTest(canvas=canvas, n=n):
                    size = "%dx%d" % canvas
                    p = self.independent(f"{size}-{n}", refs[0] if n == 1 else refs, canvas=canvas, seed=718)
                    root = p.parent.parent
                    self.assertEqual(self.events, [size])
                    self.assertTrue((root / "passed").is_file())
                    with Image.open(p) as out:
                        self.assertEqual(out.size, canvas)
                    for i, ref in enumerate(refs[:n], 1):
                        self.assertEqual((root / f"refs/{i:02d}.png").read_bytes(), ref.read_bytes())
                    settings = json.loads((root / "pipeline.json").read_text())
                    for encoder in ("qwen", "vae"):
                        self.assertEqual(settings[f"edit_reference_{encoder}_max_short_edge"], 576)
                    spec = json.loads((root / "geometry/fa4-geometry.json").read_text())
                    self.assertIs(spec["reference_mode"], True)
                    self.assertEqual(spec["reference_sizes"], [list(d) for d in dims[:n]])
                    proof = json.loads((p.parent / "sampling-718.json").read_text())
                    self.assertEqual(proof["references_sha256"], [series.digest(ref) for ref in refs[:n]])
                    self.assertEqual(proof["references"], [[h//16, w//16] for w, h in dims[:n]])
                    self.assertEqual(proof["latent"], [canvas[1]//16, canvas[0]//16])
        self.assertEqual(self.fake.loads, 20)

    def test_independent_same_ratio_and_seeded_candidates(self):
        Image.new("RGB", (384, 512)).save(self.base)
        self.assertIsNone(self.independent("same", self.base, count=4, seed=101))
        self.assertEqual(self.events, [e for i in range(4) for e in ("960x1280", i)])
        self.assertEqual([req["seed"] for req in self.fake.requests], [101, 102, 103, 104])
        self.assertEqual(self.fake.loads, 1)

    def test_independent_invalid_inputs_are_never_resized_or_inferred(self):
        Image.new("RGB", (512, 512)).save(self.base)
        for i, refs in enumerate((None, [], [self.base], [self.base]*5)):
            with self.subTest(count=i), self.assertRaises(ValueError):
                self.independent(f"count-{i}", refs)
        for mode in (True, "reference", 1):
            with self.assertRaises(ValueError):
                self.profile.run("invalid", "keep", self.base, lambda: None, reference_mode=mode)
        with self.assertRaises(ValueError):
            self.profile.run("invalid", "keep", self.base, lambda: None, reference_mode=1,
                             size="960x1280", on_sampling=self.events.append)
        exif = Image.Exif()
        exif[274] = 6
        cases = [
            ("RGBA", (512, 512), {}), ("RGB", (512, 512), {"transparency": (0, 0, 0)}),
            ("RGB", (512, 512), {"exif": exif}), ("P", (512, 512), {}),
            ("RGB", (512, 512), {"save_all": True, "append_images": [Image.new("RGB", (512, 512), "white")]}),
            ("RGB", (567, 800), {}), ("RGB", (224, 256), {}), ("RGB", (576, 1376), {}),
            ("RGB", (608, 608), {}), ("RGB", (768, 1024), {}),
        ]
        for i, (mode, dims, options) in enumerate(cases):
            Image.new(mode, dims).save(self.aux, **options)
            for n, refs in enumerate((self.aux, [self.base, self.aux]), 1):
                with self.subTest(i=i, n=n), self.assertRaises(ValueError):
                    self.independent(f"invalid-{i}-{n}", refs)
        with self.assertRaisesRegex(ValueError, "base"):
            self.profile.run("standard", "keep", self.base, lambda: None, size="960x1280",
                             on_sampling=self.events.append)
        self.assertEqual(self.fake.loads, 0)
        self.assertFalse(self.events)

    def test_independent_text_orientation_rejected_at_staging_and_cpu_before_sampling(self):
        plain = Image.new("RGB", (544, 768), "white")
        plain.save(self.base)
        for orientation in (6, 2):  # Rotation swaps axes. A mirror can evade a size-only check.
            exif = Image.Exif()
            exif[274] = orientation
            raw = exif.tobytes()
            profile = PngImagePlugin.PngInfo()
            profile.add_text("Raw profile type exif", f"\nexif\n{len(raw):8}\n{raw.hex()}\n", zip=True)
            xmp = PngImagePlugin.PngInfo()
            xmp.add_itxt("XML:com.adobe.xmp", f'<rdf:Description tiff:Orientation="{orientation}"/>')
            for name, metadata in (("raw", profile), ("xmp", xmp)):
                plain.save(self.aux, pnginfo=metadata)
                for slot, refs in enumerate((self.aux, [self.base, self.aux])):
                    label = f"{name}-{orientation}-{slot}"
                    with self.subTest(label=label):
                        with self.assertRaisesRegex(ValueError, "EXIF or XMP"):
                            self.independent(label, refs)
                        # Exercise the CPU reader directly even if staging refused the image.
                        out = self.root / "runs" / label
                        with self.assertRaisesRegex(ValueError, "EXIF or XMP"):
                            self.cpu(label, out / "geometry", "test", refs, None, canvas=(960, 1280),
                                     native=True, reference_mode=True, pipeline_path=out / "pipeline.json")
                        self.assertFalse((out / "geometry/fa4-geometry.json").exists())
        self.assertEqual(self.fake.loads, 0)
        self.assertFalse(self.events)

    def test_independent_grid_uses_untransposed_pixels_with_benign_text(self):
        info = PngImagePlugin.PngInfo()
        info.add_text("Comment", "No EXIF. Keep these pixels.", zip=True)
        plain = Image.new("RGB", (544, 768), "white")
        plain.putpixel((0, 0), (255, 0, 0))
        plain.save(self.base, pnginfo=info)
        with patch.object(ImageOps, "exif_transpose", side_effect=AssertionError("unexpected reorientation")):
            result = self.independent("upright", self.base)
        root = result.parent.parent
        self.assertEqual((root / "refs/01.png").read_bytes(), self.base.read_bytes())
        geometry = json.loads((root / "geometry/fa4-geometry.json").read_text())
        self.assertEqual(geometry["reference_sizes"], [[544, 768]])
        self.assertEqual(geometry["qwen_image_grid_thw"], [[1, 48, 34]])
        self.assertEqual(geometry["vae_reference_grids"], [[48, 34]])
        proof = json.loads((result.parent / "sampling-42.json").read_text())
        self.assertEqual(proof["references"], [[48, 34]])
        self.assertEqual(proof["references_sha256"], [series.digest(self.base)])
        self.assertEqual(self.events, ["960x1280"])

    def test_independent_encoder_and_sampling_proofs_cannot_drift(self):
        Image.new("RGB", (512, 512), "red").save(self.base)
        Image.new("RGB", (512, 512), "blue").save(self.aux)
        for self.bad in ("mode", "reordered", "identity", "resize", "swapped_tensor", "tamper"):
            with self.subTest(self.bad), self.assertRaises(RuntimeError):
                self.independent(self.bad, [self.base, self.aux])
            self.assertFalse(self.events)
            self.assertFalse((self.root / "runs" / self.bad / "passed").exists())
        self.bad = None
        with patch.object(sys.modules[H3 + ".reference_encoding"], "minimax_h3_bound_image_reference",
                          return_value=Image.new("RGB", (384, 384))), self.assertRaisesRegex(ValueError, "resize"):
            self.independent("unexpected_scale", self.base)
        with patch.object(self.probe, "edit_presentation", return_value=([[1, 24, 24]], [144], 150, 147)), \
                self.assertRaisesRegex(ValueError, "encoder"):
            self.independent("wrong_grid", self.base)
        self.assertFalse(self.events)

    def test_exact_auxiliary_grid_preserves_corners_and_rejects_impossible_sizes(self):
        for dims in ((767, 768), (769, 769), (512, 1600), (768, 1793)):
            with self.assertRaises(ValueError):
                self.profile.auxiliary_grid(dims, 768)
        for dims in ((450, 600), (640, 360), (130, 130), (768, 1792), (32, 32), (768, 1024)):
            w, h = self.profile.auxiliary_grid(dims, 576)
            self.assertEqual(w*dims[1], h*dims[0])
            self.assertEqual((w % 32, h % 32), (0, 0))
            self.assertLessEqual(min(w, h), 576)
        Image.new("RGB", (768, 1024)).save(self.base)
        im = Image.new("RGB", (450, 600), "black")
        colors = ["red", "green", "blue", "white"]
        for (x, y), color in zip(((0, 0), (430, 0), (0, 580), (430, 580)), colors):
            im.paste(color, (x, y, x + 20, y + 20))
        im.save(self.aux)
        refs, _ = self.profile.stage_native(self.root, (1536, 2048), [self.base, self.aux])
        with Image.open(refs[1]) as scaled:
            self.assertEqual(scaled.size, (768, 1024))
            for x, y in ((0, 0), (-1, 0), (0, -1), (-1, -1)):
                self.assertEqual(scaled.getpixel((x, y)), im.getpixel((x, y)))

    def test_character_probe_cli_defaults_offline_and_requires_exact_opt_in_on_spark(self):
        argv = ["probe_h3_character.py", "--profile", str(series.PROFILE)]
        runner = Mock()
        sys.modules["generate"] = runner
        self.enterContext(patch.object(character.os, "umask"))
        self.enterContext(patch.object(sys, "stderr", Mock()))
        with patch.object(sys, "argv", argv):
            character.main()
        for host, option, probe_id in (
            ("spark-469e", "--run", "a"*32),
            ("spark-469e", "--run-once", "../other"),
            ("offline", "--run-once", "a"*32),
        ):
            with self.subTest(host=host, option=option), patch.object(sys, "argv", argv + [option, probe_id]), \
                    patch.object(character.socket, "gethostname", return_value=host), self.assertRaises(SystemExit):
                character.main()
        runner.run.assert_not_called()

    def test_character_probe_rejects_opaque_off_grid_alpha_and_changed_profile(self):
        for mode, size, options in (
            ("RGB", (567, 800), {}), ("RGBA", (567, 800), {}),
            ("RGBA", (512, 512), {}), ("RGB", (512, 512), {"transparency": (0, 0, 0)}),
        ):
            with self.subTest(mode=mode, size=size):
                Image.new(mode, size).save(self.base, **options)
                with self.assertRaises(ValueError):
                    character.checked_reference(self.base)
        with self.assertRaisesRegex(ValueError, "no exact reference grid"):
            self.profile.auxiliary_grid((567, 800), 768)
        altered = self.root / "altered"
        character.make_profile(series.PROFILE, altered)
        (altered / "edit_probe.py").write_text("# changed")
        with self.assertRaisesRegex(ValueError, "changed profile"):
            character.make_profile(altered, self.root / "repeat")
        self.assertEqual(self.fake.loads, 0)

    def test_probe_only_square_reference_and_portrait_target_with_mock_sampling(self):
        folder = self.root / "probe"
        character.make_profile(series.PROFILE, folder)
        character.fixture(self.base)
        digest = character.checked_reference(self.base)
        canvas = (960, 1280)
        standard = self.probe
        with self.assertRaisesRegex(ValueError, "base"):
            self.profile.stage_native(self.root, canvas, self.base)
        with patch.object(series, "PROFILE", folder):
            isolated = series.module("edit_probe")
        self.assertEqual(isolated.NATIVE, standard.NATIVE)
        isolated.read_json = standard.read_json
        isolated.edit_presentation = self.presentation
        self.probe = self.fake.probe = sys.modules["edit_probe"] = isolated
        self.profile.HERE = self.stage.HERE = folder
        self.profile.prepare_geometry, self.stage.run = self.cpu, self.gpu

        def run_once():
            return self.profile.run("h3-image-probe-" + "1"*32, character.PROMPT, self.base, lambda: None,
                                    size=character.TARGET, on_sampling=self.events.append, reference_mode=True)

        output = run_once()
        self.assertEqual(series.digest(output.parent.parent / "refs/01.png"), digest)
        self.assertEqual(character.verify(output, digest, self.events), dict(
            probeOnly=True, inputSize="512x512", samplingSize="960x1280", sha256=series.digest(output)))
        with self.assertRaises(FileExistsError):
            run_once()
        self.assertEqual(self.fake.loads, 1)
        self.assertEqual(standard.native_layout(canvas, 1), ((768, 1024), 768))
        with self.assertRaises(RuntimeError):
            character.verify(output, digest, [])
        with self.assertRaises(RuntimeError):
            character.verify(output, "0"*64, self.events)
        evidence = output.parent / "sampling-42.json"
        evidence.write_text(json.dumps(dict(json.loads(evidence.read_text()), references=[[64, 48]])))
        with self.assertRaises(RuntimeError):
            character.verify(output, digest, self.events)

    def test_native_image_command_preserves_guards_and_axes(self):
        for canvas in CANVASES:
            for n in (0, 1, 2):
                self.base.touch()
                refs = [None, self.base, [self.base, self.aux]][n]
                args = self.fake.image_command(canvas=canvas, reference=refs, on_sampling=self.events.append,
                                               pipeline_path=self.root / "pipeline.json")
                self.assertEqual("--image-path" in args, bool(n))
                for key, value in (("--memory", "104g"), ("--memory-swap", "104g"), ("--network", "none"),
                                   ("--width", str(canvas[0])), ("--height", str(canvas[1]))):
                    self.assertEqual(args[args.index(key)+1], value)
                self.assertIn("H3_NATIVE_SIZE=%dx%d" % canvas, args)
                self.assertIn("CUDA_LAUNCH_BLOCKING=1", args)
                self.assertIn("--pipeline-config-path", args)
                spec = json.loads((self.root / "sampling.json").read_text())
                self.assertEqual(spec["min_generation_area"], canvas[0]*canvas[1])

    def test_resident_mounts_are_private_and_keep_container_guards(self):
        resident = Mock()
        resident.mounts.return_value = self.root / "input", self.root / "results"
        attrs = dict(canvas=(960, 1280), on_sampling=self.events.append, pipeline_path=self.root / "pipeline")
        normal = self.fake.image_command(**attrs)
        self.assertNotIn("H3_RESIDENT=1", normal)
        self.assertFalse(any("/resident/" in v for v in normal if isinstance(v, str)))
        args = self.fake.image_command(resident=resident, **attrs)
        resident.mounts.assert_called_once_with(self.root, self.root, 0)
        self.assertIn(f"{self.root}/input:/resident/in:ro", args)
        self.assertIn(f"{self.root}/results:/resident/out", args)
        self.assertIn("H3_RESIDENT=1", args)
        for key, value in (("--memory", "104g"), ("--memory-swap", "104g"), ("--network", "none"),
                           ("--restart", "no"), ("--num-inference-steps", "6")):
            self.assertEqual(args[args.index(key)+1], value)

    def test_resident_sessions_recheck_pins_and_reject_unsupported_requests_before_assembly(self):
        opts = dict(size="960x1280", resident=Mock(), on_sampling=self.events.append)
        for refs, extra in (([self.base, self.aux], {}), (self.base, {"reference_mode": True}),
                            (self.base, {"count": 2}), (None, {"size": None})):
            with self.assertRaisesRegex(ValueError, "resident"):
                self.profile.run("bad", "test", refs, lambda: None, **{**opts, **extra})
        with patch.object(self.profile, "INSTALLED", self.root), \
                patch.object(self.profile, "BASE_SHA256", {"model_index.json": "f"*64}), \
                self.assertRaisesRegex(RuntimeError, "revision changed"):
            self.profile.run("bad", "test", None, lambda: None, **opts)
        self.assertFalse(list((self.root / "runs").iterdir()))

    def test_cold_and_resident_base_images_reject_hidden_geometry_changes(self):
        size = (768, 1024)
        for orientation in (2, 3, 6):
            metadata = Image.Exif()
            metadata[274] = orientation
            Image.new("RGB", size).save(self.base, exif=metadata)
            with self.assertRaisesRegex(ValueError, "orientation"):
                self.profile.check_native_base(self.base, size)
            folder = self.root / str(orientation)
            folder.mkdir()
            with self.assertRaisesRegex(ValueError, "orientation"):
                self.profile.stage_native(folder, (960, 1280), self.base)
        Image.new("RGB", size).save(self.base)
        self.profile.check_native_base(self.base, size)
        with self.assertRaisesRegex(ValueError, "base"):
            self.profile.check_native_base(self.base, size[::-1])

    def test_peak_counter_optional_and_separate_from_current_usage(self):
        counter = self.root / "memory.peak"
        for value in (None, "max", "0", "-1", "3221225472\n"):
            if value is not None:
                counter.write_text(value)
            sample = {"memory_current": 1024}
            self.stage.sample_memory_peak(self.root, sample)
            self.assertEqual(sample["memory_current"], 1024)
            self.assertEqual(sample.get("memory_peak_bytes"), 3221225472 if value == "3221225472\n" else None)

    def test_geometry_cleanup_receipt_requires_verified_removal(self):
        model = self.root / "models/MiniMax-H3-Image"
        for item in ("tokenizer", "processor", "model_index.json", "transformer/config.json"):
            src = model / item
            src.parent.mkdir(parents=True, exist_ok=True)
            src.touch()
        self.base.touch()
        cid = "a"*64
        for failure in ("none", "wait", "stop", "rm", "ps"):
            out = self.root / failure
            out.mkdir()
            digest = self.profile.hashlib.sha256(b"p").hexdigest()
            (out / "fa4-geometry.json").write_text(json.dumps({"prompt_sha256": digest}))

            def command(*args, **options):
                if args[0] != "docker":
                    return ""
                action = args[1]
                if action == "ps":
                    self.assertEqual(args[-1], "id=" + cid)
                    return cid if failure == "ps" else ""
                if action == failure:
                    raise RuntimeError("simulated interrupt")
                return {"create": cid, "wait": "0", "inspect": "true" if failure == "stop" else "false"}.get(action, "")

            with self.subTest(failure=failure), patch.object(self.profile, "command", side_effect=command), \
                    patch.object(self.profile.subprocess, "run"):
                def prepare():
                    return self.profile.prepare_geometry("cpu", out, "p", self.base, float(10**12))
                if failure == "none":
                    self.assertEqual(prepare(), out / "fa4-geometry.json")
                else:
                    with self.assertRaises(RuntimeError):
                        prepare()
                proof = out / "cleanup.json"
                self.assertEqual((out / "cid").read_text(), cid)
                if failure in ("none", "wait"):
                    self.assertEqual(json.loads(proof.read_text()), {"cid": cid})
                else:
                    self.assertFalse(proof.exists())

    def test_cpu_command_uses_only_requested_references_and_native_pipeline(self):
        model = self.root / "models/MiniMax-H3-Image"
        for item in ("tokenizer", "processor", "model_index.json", "transformer/config.json"):
            src = model / item
            src.parent.mkdir(parents=True, exist_ok=True)
            src.touch()
        self.base.touch()
        self.profile.command = Mock(side_effect=RuntimeError("captured CPU command"))
        for n, refs in enumerate((None, self.base, [self.base, self.aux])):
            with self.assertRaisesRegex(RuntimeError, "captured CPU"):
                self.profile.prepare_geometry("cpu", self.root, "test", refs, 0, canvas=(1536, 2048),
                                              native=True, pipeline_path=self.root / "settings.json")
            args = self.profile.command.call_args.args
            self.assertIn("--native", args)
            self.assertNotIn("--reference-mode", args)
            self.assertIn("CUDA_VISIBLE_DEVICES=", args)
            self.assertIn(f"{self.root}/settings.json:/portrait_pipeline.json:ro", args)
            self.assertEqual("--reference" in args, bool(n))
            if n:
                self.assertEqual(args.index("--output") - args.index("--reference") - 1, n)
            sampling = json.loads((self.root / "sampling.json").read_text())
            self.assertEqual(sampling, dict(prompt="test", width=1536, height=2048, min_generation_area=3145728))
        for refs in (self.base, [self.base, self.aux]):
            with self.assertRaisesRegex(RuntimeError, "captured CPU"):
                self.profile.prepare_geometry("cpu", self.root, "test", refs, 0, canvas=(1536, 2048),
                                              native=True, reference_mode=True)
            args = self.profile.command.call_args.args
            self.assertIn("--reference-mode", args)
            paths = args[args.index("--reference")+1:args.index("--output")]
            image = self.fake.image_command(reference=refs, canvas=(1536, 2048), reference_mode=True,
                                             on_sampling=self.events.append, pipeline_path=self.root / "pipeline.json")
            self.assertEqual(image[image.index("--image-path")+1:image.index("--pipeline-config-path")], list(paths))
            self.assertIn(f"H3_REFERENCE_INPUTS={json.dumps(paths)}", image)
