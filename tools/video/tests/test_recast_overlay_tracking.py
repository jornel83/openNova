"""Offline regression tests for tracking a changing appearance in a clean take."""
from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

try:
    import numpy as np
    from PIL import Image
except ImportError:
    overlay = None
else:
    script = Path(__file__).resolve().parents[3] / "services/bot/tasks/recast-overlay.py"
    spec = importlib.util.spec_from_file_location("recast_overlay", script)
    overlay = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(overlay)


@unittest.skipUnless(overlay, "recast tracking requires NumPy and Pillow")
class RecastOverlayTrackingTests(unittest.TestCase):
    def setUp(self):
        self.face = np.array([.2, .2, .6, .6])
        # Interpolate independent textures. Nearby frames still correspond
        # strongly while the last frame shares no features with the first.
        a, b = np.random.default_rng(47).uniform(0, 255, (2, 120, 160))
        self.frames = [Image.fromarray((a*(1-t)+b*t).astype(np.uint8)).convert("RGB")
                       for t in np.linspace(0, 1, 25)]
        self.first = self.frames[0]
        self.blank = Image.new("RGB", self.first.size)

    def test_relock_on_gradual_change_uses_a_clean_copy_and_keeps_the_same_cutoff(self):
        fixed = overlay.Tracker(self.first, self.face)
        with self.assertRaisesRegex(overlay.Failure, overlay.TRACK):
            for frame in self.frames[1:]:
                fixed.update(frame)
        tracker = overlay.RecoveringTracker(self.first, self.face)
        for frame in self.frames[1:]:
            scale, offset = tracker.update(frame)
            self.assertLess(abs(scale*(80+60j)+offset-(80+60j)), 1)
            # The renderer mutates each input frame after tracking.
            frame.paste(self.blank)
        self.assertEqual(tracker.recoveries, 1)
        self.assertGreaterEqual(tracker.minimum, .36*len(tracker.src))

    def test_composes_the_new_anchor_transform_with_the_previous_motion(self):
        tracker = overlay.RecoveringTracker(self.first, self.face)
        prior = (1.01+.01j, 2+1j)
        next_motion = (.99-.02j, -1+2j)
        sequence = [prior]*6 + [overlay.Failure(overlay.TRACK), next_motion]
        with patch.object(overlay.Tracker, "update", side_effect=sequence):
            for _ in range(6):
                tracker.update(self.first)
            scale, offset = tracker.update(self.first)
        self.assertAlmostEqual(scale, next_motion[0]*prior[0])
        self.assertAlmostEqual(offset, next_motion[0]*prior[1]+next_motion[1])

    def test_reanchoring_cannot_escape_the_frame_or_reset_the_scale_limit(self):
        for prior, relative in [((1+0j, 36+0j), (1+0j, 0j)), ((1.25, -20-15j), (1.25, -20-15j))]:
            with self.subTest(prior=prior):
                tracker = overlay.RecoveringTracker(self.first, self.face)
                sequence = [prior]*6 + [overlay.Failure(overlay.TRACK), relative]
                with patch.object(overlay.Tracker, "update", side_effect=sequence):
                    for _ in range(6):
                        tracker.update(self.first)
                    with self.assertRaisesRegex(overlay.Failure, overlay.TRACK):
                        tracker.update(self.first)

    def test_too_early_or_unrelated_failures_do_not_reanchor(self):
        for successes, reason in [(5, overlay.TRACK), (8, overlay.SOURCE)]:
            with self.subTest(successes=successes, reason=reason):
                tracker = overlay.RecoveringTracker(self.first, self.face)
                for _ in range(successes):
                    tracker.update(self.first)
                with patch.object(overlay.Tracker, "update", side_effect=overlay.Failure(reason)) as update:
                    with self.assertRaisesRegex(overlay.Failure, reason):
                        tracker.update(self.first)
                    self.assertEqual(update.call_count, 1)
                self.assertEqual(tracker.recoveries, 0)

    def test_repeated_losses_require_stability_and_stop_after_two_recoveries(self):
        for rounds, gap in [(1, 1), (2, 8)]:
            with self.subTest(rounds=rounds, gap=gap):
                tracker = overlay.RecoveringTracker(self.first, self.face)
                for _ in range(rounds):
                    for _ in range(8):
                        tracker.update(self.first)
                    with patch.object(overlay.Tracker, "update",
                                      side_effect=[overlay.Failure(overlay.TRACK), (1+0j, 0j)]):
                        tracker.update(self.first)
                for _ in range(gap):
                    tracker.update(self.first)
                with patch.object(overlay.Tracker, "update", side_effect=overlay.Failure(overlay.TRACK)) as update:
                    with self.assertRaisesRegex(overlay.Failure, overlay.TRACK):
                        tracker.update(self.first)
                    self.assertEqual(update.call_count, 1)
                self.assertEqual(tracker.recoveries, rounds)

    def test_no_features_or_a_hard_cut_cannot_be_recovered(self):
        with self.assertRaisesRegex(overlay.Failure, overlay.TRACK):
            overlay.RecoveringTracker(self.blank, self.face)
        tracker = overlay.RecoveringTracker(self.first, self.face)
        for _ in range(8):
            tracker.update(self.first)
        with self.assertRaisesRegex(overlay.Failure, overlay.TRACK):
            tracker.update(self.frames[-1])

    def test_explicit_mesh_and_ambiguous_subjects_never_fall_back(self):
        for kind, error, code in [
            ("mesh", overlay.mesh.Unavailable, overlay.MESH),
            ("mesh", overlay.mesh.Lost, overlay.TRACK),
            ("mesh", overlay.mesh.Ambiguous, overlay.TRACK),
            ("arrow", overlay.mesh.Ambiguous, overlay.TRACK),
        ]:
            config = {"face": self.face.tolist(), "elements": [
                {"kind": kind, "points": [[.2, .2], [.8, .8]]}]}
            with self.subTest(kind=kind, reason=error), patch.object(overlay.mesh, "track", side_effect=error), \
                    patch.object(overlay.sp, "Popen") as start:
                with self.assertRaisesRegex(overlay.Failure, code):
                    overlay.encode(None, None, config, False, None, self.first.size, 24, 24, 1)
                start.assert_not_called()

    @unittest.skipUnless(shutil.which("ffmpeg"), "requires FFmpeg")
    def test_still_mesh_runs_once_and_fixed_overlays_never_run_inference(self):
        points = np.array([[40, 30, 0], [120, 30, 1], [40, 90, -1]])
        surface = overlay.mesh.Surface(points, np.array([[0, 1, 2]]))
        track = surface, [(points, (1+0j, 0j))]
        for kind in ["mesh", "line"]:
            config = {"face": self.face.tolist(), "elements": [
                {"kind": kind, "track": kind == "mesh", "points": [[.2, .2], [.8, .8]]}]}
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory, \
                    patch.object(overlay.mesh, "track", return_value=track) as infer:
                target = Path(directory) / "result.mp4"
                stats = overlay.encode(None, target, config, True, self.blank, self.blank.size, 4, 4, 1)
                self.assertEqual(stats["frames"], 4)
                self.assertTrue(target.is_file())
                self.assertFalse(stats["meshFallback"])
                if kind == "mesh":
                    infer.assert_called_once()
                    self.assertEqual(infer.call_args.args[-1], 1)
                    self.assertEqual(stats["trackingMode"], "face_mesh")
                    self.assertEqual(stats["landmarkCount"], 478)
                else:
                    infer.assert_not_called()
                    self.assertEqual(stats["trackingMode"], "none")
                    self.assertEqual(stats["landmarkCount"], 0)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_renderer_publishes_only_complete_takes_and_preserves_the_base(self):
        self.render(self.frames, recoverable=True)
        self.render([self.first]*8 + [self.blank]*4, recoverable=False)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_optional_dependency_failure_restarts_an_ordinary_overlay_with_optical_flow(self):
        for failure in [overlay.mesh.Unavailable, overlay.mesh.Lost]:
            with self.subTest(reason=failure), patch.object(overlay.mesh, "track", side_effect=failure):
                self.render(self.frames, recoverable=True)

    def render(self, frames, recoverable):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base, plan, output = root / "base.mp4", root / "plan.json", root / "video.mp4"
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                            "-s", "160x120", "-r", str(len(frames)), "-i", "-", "-c:v", "libx264",
                            "-crf", "0", "-pix_fmt", "yuv444p", str(base)],
                           input=b"".join(frame.tobytes() for frame in frames), check=True, timeout=15)
            original = base.read_bytes()
            plan.write_text(json.dumps({"face": self.face.tolist(), "elements": [
                {"kind": "arrow", "points": [[.2, .2], [.4, .4]], "track": True}]}))
            args = [str(script), "--source", str(base), "--plan", str(plan), "--output", str(output)]
            with patch.object(sys, "argv", args), redirect_stdout(io.StringIO()) as report:
                if recoverable:
                    overlay.main()
                    stats = json.loads(report.getvalue())
                    self.assertEqual(stats["recoveries"], 1)
                    self.assertEqual(stats["trackingMode"], "optical_flow")
                    self.assertTrue(stats["meshFallback"])
                    self.assertEqual(stats["landmarkCount"], 0)
                    self.assertEqual(stats["frames"], len(frames))
                    self.assertEqual(overlay.probe(output)[3], 1)
                else:
                    with self.assertRaisesRegex(overlay.Failure, overlay.TRACK):
                        overlay.main()
                    self.assertEqual(set(root.iterdir()), {base, plan})
            self.assertEqual(base.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
