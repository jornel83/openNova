"""Exercise the guarded edit entrypoint with an in-memory model and no GPU."""
import hashlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, Mock, patch

from PIL import Image

PROFILE = Path(__file__).resolve().parents[1] / "providers" / "spark_profile"


def module(name):
    spec = importlib.util.spec_from_file_location(name, PROFILE / (name + ".py"))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class SeriesProfileTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.requests = []
        self.loads = 0
        self.fail = None
        self.canvas = (32, 32)
        test = self

        class Generator:
            def generate(self, sampling_params_kwargs, external_trace_header):
                args = sampling_params_kwargs
                test.requests.append(args)
                if test.fail == args["seed"]:
                    raise RuntimeError("simulated stop")
                Image.new("L", test.canvas, args["seed"] % 256).save(test.root / args["output_file_name"])
                return object()

        def main():
            test.loads += 1
            Generator().generate(sampling_params_kwargs={"prompt": "keep", "seed": 42})

        self.generator = Generator
        self.original = Generator.generate
        fake = {
            "fa4_2k_probe": SimpleNamespace(cache_root=None, file_digest=digest, install_cache_trace=None,
                image_audit=lambda: None, IMAGE_AUDIT_ENV="H3_IMAGE_FA4_AUDIT", read_json=None,
                write_json=lambda path, data: path.write_text(json.dumps(data))),
            "sglang.cli.main": SimpleNamespace(main=main),
            "sglang.multimodal_gen.runtime.entrypoints.diffusion_generator": SimpleNamespace(DiffGenerator=Generator),
            "h3_image_psi_confirm": SimpleNamespace(PressureGuard=None, parse_psi=None),
            "run_window_2k_dit_fa4": SimpleNamespace(IMAGE=None, P2=None, PROBE=None, ROOT=None,
                available_memory=None, command=None, gpu_processes=None, memory=None, p2_state=None),
        }
        self.enterContext(patch.dict(sys.modules, fake))
        self.enterContext(patch.dict(os.environ, CUDA_LAUNCH_BLOCKING="1"))
        os.environ.pop("H3_ONCE_SEED", None)
        self.enterContext(patch.object(sys, "argv", ["edit_probe.py", "series", "--"]))
        self.enterContext(redirect_stdout(io.StringIO()))
        self.probe = module("edit_probe")
        self.stage = module("portrait_stage")
        self.probe.Path = lambda folder: self.root if folder == "/run-output" else Path(folder)

    def run_count(self, count):
        os.environ["H3_ONCE_COUNT"] = str(count)
        self.probe.run_series()

    def offline_profile(self):
        """Stub only the pinned Spark installation, host admission and CPU/GPU work."""
        (self.root / "runs").mkdir()
        boot = self.root / "boot"
        boot.write_text("boot")
        host = sys.modules["run_window_2k_dit_fa4"]
        host.ROOT, host.LOCKS = self.root, ()
        host.command = host.gpu_processes = lambda *_: ""
        host.available_memory, host.p2_state = lambda: 110, lambda: None
        imports = dict(run_window_2k_custom=Mock(), run_window_2k_edit=Mock(), portrait_stage=self.stage)
        with patch.dict(sys.modules, imports), patch.object(sys, "path", sys.path.copy()), \
                patch.object(Path, "read_bytes", return_value=b"stub"), \
                patch.object(hashlib, "sha256", return_value=SimpleNamespace(hexdigest=lambda: ANY)):
            profile = module("generate")
        profile.Path = lambda _: boot
        profile.socket = SimpleNamespace(gethostname=lambda: "spark-469e")
        return profile

    def test_one_session_unique_seeds_and_verified_outputs(self):
        for count in (1, 2, 3, 4):
            with self.subTest(count=count):
                self.root = self.root / str(count)
                self.root.mkdir()
                self.requests.clear()
                before = self.loads
                self.run_count(count)
                self.assertEqual(self.loads - before, 1)
                self.assertIs(self.generator.generate, self.original)
                self.assertEqual([r["seed"] for r in self.requests], list(range(42, 42+count)))
                self.assertEqual(len({r["request_id"] for r in self.requests}), count)
                self.assertEqual({r["prompt"] for r in self.requests}, {"keep"})
                for i in range(count):
                    path = self.stage.series_output(self.root, i, (32, 32))
                    self.assertEqual(path.name, self.requests[i]["output_file_name"])
                    self.assertFalse(path.with_suffix(".part").exists())

    def test_failure_keeps_finished_slots_without_relaunching(self):
        self.fail = 44
        with self.assertRaisesRegex(RuntimeError, "simulated stop"):
            self.run_count(4)
        self.assertEqual(self.loads, 1)
        self.assertIs(self.generator.generate, self.original)
        self.assertTrue(self.stage.series_output(self.root, 1, (32, 32)))
        self.assertIsNone(self.stage.series_output(self.root, 2, (32, 32)))
        self.assertEqual(len(self.requests), 3)

    def test_seeded_edits_keep_native_square_warmup_and_check_each_output(self):
        profile = self.offline_profile()
        base, ref = self.root / "base.png", self.root / "ref.png"
        Image.new("RGB", (32, 32)).save(ref)

        def geometry(run_id, out, prompt, reference, deadline, **kwargs):
            path = out / "geometry.json"
            path.write_text(json.dumps({"reference_sha256": digest(base)}))
            return path

        def stage(mode, run_id, out, prompt, *, cache, **kwargs):
            if mode == "warm":
                obj = cache / "kernel"
                obj.write_bytes(b"core")
                proof = dict(geometry=json.loads(kwargs["geometry"].read_text()),
                             objects={"kernel": dict(bytes=4, sha256=digest(obj))})
                (out / "fa4-warm.json").write_text(json.dumps(proof))
                return
            (out / "container.log").write_text("FA4_CACHE phase=image event=disk-hit object=kernel")
            self.assertEqual(kwargs["canvas"], self.canvas)
            with patch.object(self, "root", out), patch.dict(os.environ, H3_ONCE_SEED=str(kwargs["seed"])):
                self.run_count(kwargs["count"])
            if run_id.startswith("tamper"):
                (out / "smoke.json").unlink()
            return 0

        profile.square_edit.prepare_geometry.side_effect = geometry
        profile.square_edit.edit_runner.run.side_effect = stage
        profile.prepare_geometry = geometry
        self.stage.run = stage
        for square, multi, count, seed in [(True, False, 1, 1), (False, True, 2, 101),
                                          (False, False, 3, 211), (True, True, 4, 2_147_483_644)]:
            with self.subTest(square=square, multi=multi, count=count):
                self.requests.clear()
                profile.square_edit.reset_mock()
                self.canvas = (2048, 2048) if square else (864, 1536)
                Image.new("RGB", (1024, 1024) if square else (720, 1280)).save(base)
                images = []
                result = profile.run(str(count), "keep", [base, ref] if multi else base, lambda: None,
                                     count=count, seed=seed, on_image=lambda i, f: images.append((i, f)))
                native = square and not multi
                self.assertEqual(profile.square_edit.prepare_geometry.called, native)
                self.assertEqual(profile.square_edit.edit_runner.run.called, native)
                if native:
                    self.assertEqual(profile.square_edit.edit_runner.run.call_args.args[0], "warm")
                self.assertEqual([r["seed"] for r in self.requests], list(range(seed, seed + count)))
                if count == 1:
                    self.assertEqual(result.name, "smoke.png")
                else:
                    self.assertIsNone(result)
                    self.assertEqual([i for i, _ in images], list(range(count)))
        with self.assertRaisesRegex(RuntimeError, "missing edit receipt"):
            profile.run("tamper", "keep", base, lambda: None, seed=42)
        self.assertFalse((self.root / "runs/tamper/passed").exists())

    def test_invalid_seeds_fail_before_inference(self):
        profile = self.offline_profile()
        for seed in (None, True, False, 0, -1, 1.0, "1", 2_147_483_645):
            with self.subTest(seed=seed), self.assertRaisesRegex(ValueError, "seed"):
                profile.run("invalid", "keep", self.root / "base.png", lambda: None, seed=seed)
        with self.assertRaisesRegex(ValueError, "seed"):
            profile.run("invalid", "keep", None, lambda: None, seed=123)
        self.assertFalse((self.root / "runs/invalid").exists())
        for seed in ("", "bad", "-1", "0", "2147483645"):
            with self.subTest(seed=seed), patch.dict(os.environ, H3_ONCE_SEED=seed), self.assertRaises(ValueError):
                self.run_count(1)
        self.assertEqual(self.loads, 0)

    def test_unfinished_changed_or_misnumbered_files_cannot_publish(self):
        self.run_count(2)
        path = self.root / "smoke.png"
        with self.assertRaisesRegex(RuntimeError, "geometry"):
            self.stage.series_output(self.root, 0, (32, 33))
        marker = path.with_suffix(".json")
        original = marker.read_text()
        for seed in (43, 42.0, "42"):
            marker.write_text(json.dumps(dict(json.loads(original), seed=seed)))
            with self.assertRaisesRegex(RuntimeError, "receipt"):
                self.stage.series_output(self.root, 0, (32, 32))
        marker.write_text(original)
        path.write_bytes(b"x" * path.stat().st_size)
        with self.assertRaisesRegex(RuntimeError, "digest"):
            self.stage.series_output(self.root, 0, (32, 32))
        marker.unlink()
        self.assertIsNone(self.stage.series_output(self.root, 0, (32, 32)))

    def test_rejects_unprotected_or_invalid_count(self):
        for count in (-1, 0, 5):
            with self.assertRaises(ValueError):
                self.run_count(count)
        os.environ.pop("CUDA_LAUNCH_BLOCKING")
        for count in (1, 2):
            with self.assertRaises(ValueError):
                self.run_count(count)
        self.assertEqual(self.loads, 0)

    def test_reference_order_is_explicit_and_only_the_requested_files_are_mounted(self):
        files = [self.root / f"source-{i}.png" for i in reversed(range(16))]
        for file in files:
            file.touch()
        (self.root / "unrelated.png").touch()
        mounts, paths = self.stage.reference_mounts(files)
        self.assertEqual(paths, [f"/references/{i:02d}.png" for i in range(1, 17)])
        self.assertEqual(mounts[1::2], [f"{src}:{dst}:ro" for src, dst in zip(files, paths)])
        self.assertEqual(self.stage.reference_mounts(files[0]),
                         (["-v", f"{files[0]}:/reference.png:ro"], ["/reference.png"]))
        for invalid in ([], files[:1], files + files[:1]):
            with self.assertRaises(ValueError):
                self.stage.reference_mounts(invalid)
        files[1].unlink()
        files[1].symlink_to(files[0])
        with self.assertRaises(RuntimeError):
            self.stage.reference_mounts(files)

    def image_command(self, **options):
        args = []

        def command(*argv, **kwargs):
            if argv[:2] == ("docker", "create"):
                args.extend(argv)
                raise RuntimeError("captured offline")
            return ""

        with patch.object(self.stage.socket, "gethostname", return_value="spark-469e"), \
                patch.object(Path, "read_text", return_value="boot"), \
                patch.multiple(self.stage, command=command, p2_state=lambda: None,
                               memory=lambda: (110, 0), gpu_processes=lambda: ""):
            with self.assertRaisesRegex(RuntimeError, "captured offline"):
                self.stage.run("image", "offline", self.root, "换图 2 的服装", admission=("boot", None),
                               deadline=0, cache=self.root, on_image=lambda *_: None, **options)
        return args

    def test_single_input_with_explicit_seed_needs_a_guarded_receipt_even_for_one_output(self):
        source = self.root / "source.png"
        source.touch()
        for canvas in ((2048, 2048), (864, 1536)):
            legacy = self.image_command(reference=source, canvas=canvas)
            self.assertNotIn("series", legacy)
            self.assertEqual(legacy[legacy.index("--seed")+1], "42")
            args = self.image_command(reference=source, canvas=canvas, seed=7831)
            self.assertIn("series", args)
            self.assertIn("CUDA_LAUNCH_BLOCKING=1", args)
            self.assertIn("H3_ONCE_COUNT=1", args)
            self.assertIn("H3_ONCE_SEED=7831", args)
            self.assertEqual(args[args.index("--seed")+1], "7831")
            self.assertEqual("--pipeline-config-path" in args, canvas == (864, 1536))

    def test_two_inputs_single_square_and_portrait_series_use_the_same_guarded_path(self):
        refs = [self.root / name for name in ("base.png", "dress.png")]
        for file in refs:
            file.touch()
        pipeline = self.root / "pipeline.json"
        for canvas, edge, count in [((2048, 2048), 768, 1), ((864, 1536), 576, 4)]:
            self.assertEqual(self.probe.edit_layout(*canvas, 2)[1], edge)
            args = self.image_command(reference=refs, canvas=canvas, pipeline_path=pipeline, count=count, seed=157)
            self.assertIn("CUDA_LAUNCH_BLOCKING=1", args)
            self.assertIn(f"H3_ONCE_COUNT={count}", args)
            self.assertIn("H3_ONCE_SEED=157", args)
            self.assertEqual(args[args.index("--seed")+1], "157")
            self.assertIn(f"{pipeline}:/portrait_pipeline.json:ro", args)
            self.assertEqual(args[args.index("--image-path")+1:args.index("--pipeline-config-path")],
                             ["/references/01.png", "/references/02.png"])
            self.assertEqual(int(args[args.index("--width")+1]), canvas[0])
            self.assertEqual(int(args[args.index("--height")+1]), canvas[1])
        for invalid in ((1024, 1024, 2), (864, 1536, 17), (2048, 2048, 0)):
            with self.assertRaises(ValueError):
                self.probe.edit_layout(*invalid)
