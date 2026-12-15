"""Offline routing tests use only synthetic media and local image receipts."""
from pathlib import Path
import json
import shutil
import subprocess
import sys
import tempfile
import unittest

try:
    from PIL import Image
    import numpy
except ImportError:
    Image = None

SCRIPTS = Path(__file__).resolve().parents[3] / "skills/aesthetic-video-workflow/scripts"
if Image:
    sys.path.insert(0, str(SCRIPTS))
    try:
        import plan_storyboard as planner
    finally:
        sys.path.pop(0)


@unittest.skipUnless(Image and shutil.which("ffmpeg") and shutil.which("ffprobe"), "Requires packaged media tools")
class AdaptiveStoryboardTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.names = ["inputs/t.mp4", "inputs/b.png", "inputs/a.png"]
        (self.root / "inputs").mkdir()
        for name, color in zip(self.names[1:], ("red", "blue")):
            Image.new("RGB", (90, 160), color).save(self.root / name)
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                        "color=gray:s=160x90:r=10:d=10,drawbox=w=iw:h=ih:c=yellow:t=fill:enable='between(t,1,1.9)'",
                        "-c:v", "libx264", str(self.root / self.names[0])], check=True)
        self.first = dict(id="Z", type="portrait", portrait="after", label="后状态", endFrame=10, motion="轻眨眼")
        self.second = dict(self.first, id="B", portrait="before", label="前状态", endFrame=20)
        self.repeat = dict(self.first, id="C", endFrame=30)
        self.ending = dict(id="D", type="compare", label="对照", first="B", second="C", layout="side", endFrame=100)

    def read(self, version, filename):
        return json.loads((self.root / "analysis" / version / filename).read_text())

    def test_scan_and_reuse_later_motion_with_longer_comparison(self):
        report = planner.prepare(self.root, self.names)
        self.assertEqual(report["totalFrames"], 100)
        self.assertIn(10, report["candidateCuts"])
        self.assertTrue(all((self.root / p).is_file() for p in report["sheets"]))
        observations = [self.first, self.second, self.repeat, self.ending]
        draft = planner.prepare(self.root, self.names, observations)
        self.assertEqual(draft["generateShots"], ["Z", "B"])
        self.assertEqual(draft["reuse"], {"C": "Z"})
        self.assertFalse((self.root / "analysis/recast-storyboard.json").exists())
        board = self.read(draft["version"], "storyboard.json")
        self.assertEqual([s.get("duration") for s in board["shots"]], [7, 7, None, None])
        self.assertEqual({s.get("model") for s in board["shots"]}, {None, "minimax-h3-veda"})
        timeline = self.read(draft["version"], "timeline.json")
        self.assertEqual(timeline["audio"], "mute")
        self.assertEqual(timeline["segments"][2]["source"], {"shotId": "Z"})
        self.assertEqual(timeline["segments"][3]["right"], {"shotId": "Z"})
        self.assertEqual(timeline["segments"][3]["leftWidth"], 80)
        with Image.open(self.root / draft["previews"][-1]["path"]) as im:
            self.assertEqual(im.size, (160, 90))
            self.assertEqual(im.getpixel((40, 45)), (255, 0, 0))
            self.assertEqual(im.getpixel((120, 45)), (0, 0, 255))
        self.assertEqual(draft, planner.prepare(self.root, self.names, observations))
        (self.root / draft["previews"][0]["path"]).write_bytes(b"changed")
        with self.assertRaises(ValueError):
            planner.prepare(self.root, self.names, observations)

    def test_reuse_requires_view_state_role_and_motion(self):
        rows = [self.first, dict(self.second, portrait="after"), dict(self.repeat, portrait="before"),
                dict(self.repeat, id="D", endFrame=40, motion="微笑"),
                dict(self.repeat, id="E", endFrame=50, independent=True),
                dict(self.repeat, id="F", endFrame=60, type="wardrobe"),
                dict(self.repeat, id="G", endFrame=70, type="state"),
                dict(self.repeat, id="H", endFrame=100, type="state")]
        plan = planner.prepare(self.root, self.names, rows)
        self.assertEqual(plan["reuse"], {"H": "G"})
        self.assertEqual([(r["shotId"], r["purpose"], r["portrait"]) for r in plan["shots"]],
                         [("F", "wardrobe", "after"), ("G", "state", "after")])
        self.assertEqual(plan["stage"], "needs_images")
        with self.assertRaises(ValueError):
            planner.prepare(self.root, self.names, rows, [dict(r, portrait="before") for r in plan["shots"]])

    def test_static_split_and_source_require_no_generation(self):
        rows = [dict(id="O", label="操作", type="operation", endFrame=30),
                dict(self.ending, layout="stack", first="after", second="before", transitionFrames=3)]
        result = planner.prepare(self.root, self.names, rows)
        self.assertEqual((result["generateShots"], result["images"]), ([], []))
        timeline = self.read(result["version"], "timeline.json")
        self.assertEqual(timeline["segments"][0]["source"]["path"], "inputs/t.mp4")
        self.assertEqual(timeline["segments"][-1]["topHeight"], 44)

    def test_unobserved_actions_and_small_local_changes_cannot_be_reused(self):
        target = dict(width=720, height=1280, fps=30)
        first = dict(id="A", type="state", portrait="before", label="造型", endFrame=30)
        last = dict(first, id="B", endFrame=60)
        base = Image.new("RGB", (720,1280), "gray")
        base.save(self.root / "a.png")
        base.paste("white", (320,457,382,529))
        base.save(self.root / "b.png")
        def requests(change, extra):
            frames = {14:self.root/"a.png", 44:self.root/("b.png" if change else "a.png")}
            rows = planner.classify([dict(first,**extra),dict(last,**extra)],target,60)
            return len(planner.plan(rows,frames,target["fps"]))
        self.assertEqual(requests(False,{}), 2)
        self.assertEqual(requests(False,{"motion":"轻眨眼"}), 1)
        self.assertEqual(requests(True,{"motion":"轻眨眼"}), 2)
        self.assertEqual(requests(True,{"still":True}), 2)
        self.assertEqual(requests(False,{"still":True}), 1)

    def test_validate_whole_plan_before_image_generation(self):
        for invalid in [dict(self.ending, first="Z", second="after"), dict(self.ending, first="future"),
                        dict(self.ending, endFrame=99), dict(self.ending, divider=3),
                        dict(self.ending, layout="unknown"), dict(self.ending, frameIndex=1),
                        dict(self.ending, id="z"), dict(self.ending, id="../path"), dict(self.ending, caption="{bad}"),
                        dict(self.ending, model="seedance"), dict(self.ending, portrait="before")]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                planner.classify([self.first, self.second, self.repeat, invalid], {"fps": 10, "width":160, "height":90}, 100)

    def test_reviewed_template_requires_all_frames_and_sound(self):
        from unittest.mock import patch
        import template_scan
        source = self.root / self.names[0]
        reference = SCRIPTS.parent / "assets/fixed06/frames.phash"
        signs = numpy.frombuffer(reference.read_bytes(), dtype=numpy.uint8).reshape((405,19)).copy()
        target = dict(width=720, height=1280, fps=30, duration=13.5)
        with patch.object(template_scan, "probe", return_value=(target, 405, True)), \
                patch.object(template_scan, "frame_signatures", return_value=signs):
            self.assertTrue(template_scan.match_reviewed(source, reference))
            signs[85, 2] ^= 1
            self.assertTrue(template_scan.match_reviewed(source, reference))
            signs[85, 2] ^= 254
            self.assertFalse(template_scan.match_reviewed(source, reference))
        for count, sound in ((405, False), (404, True)):
            with patch.object(template_scan, "probe", return_value=(target, count, sound)):
                self.assertFalse(template_scan.match_reviewed(source, reference))

    def test_square_edited_still_is_fitted_to_actual_landscape_template(self):
        shots = [dict(id="P", label="状态", type="state", portrait="before", endFrame=100, still=True)]
        request = planner.prepare(self.root, self.names, shots)["shots"][0]
        file = self.root / "analysis/recast-images/P/image.png"
        file.parent.mkdir(parents=True)
        Image.new("RGB", (256,256), "yellow").save(file)
        receipt = dict(request, path=str(file.relative_to(self.root)), sha256=planner.digest(file), motionPrompt="静止")
        draft = planner.prepare(self.root, self.names, shots, [receipt])
        self.assertEqual(draft["generateShots"], [])
        with Image.open(self.root / draft["previews"][0]["path"]) as image:
            self.assertEqual(image.size, (160,90))
            self.assertEqual(image.getpixel((0, 0)), (255,255,0))
