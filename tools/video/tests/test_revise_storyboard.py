"""Single-frame retries stage a reviewable edition without publishing or starting video."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

try:
    from PIL import Image
    import numpy
except ImportError:
    Image = None

SCRIPTS = Path(__file__).resolve().parents[3] / "skills/aesthetic-video-workflow/scripts"
if Image:
    sys.path.insert(0, str(SCRIPTS))
    try:
        import revise_storyboard as revision
        from revise_storyboard import fixed, planner
    finally:
        sys.path.pop(0)


@unittest.skipUnless(Image and shutil.which("ffmpeg") and shutil.which("ffprobe"), "Requires packaged media tools")
class RevisionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.names = ["inputs/template.mp4", "inputs/前.png", "inputs/后.png"]
        self.canonical = self.root / fixed.MANIFEST
        self.analysis = self.canonical.parent
        self.analysis.mkdir()
        (self.root / "inputs").mkdir()
        for file, color in zip(self.names[1:], ["red", "blue"]):
            Image.new("RGB", (128, 192), color).save(self.root / file)
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                        "color=gray:s=160x90:r=10:d=6", "-c:v", "libx264", str(self.root / self.names[0])],
                       check=True)

    def image(self, spec, color="orange", size=(864, 1536)):
        path = self.analysis / "recast-images" / (spec["shotId"] + color) / "image.png"
        path.parent.mkdir(parents=True, exist_ok=True)
        Image.new("RGB", size, color).save(path)
        return dict(spec, label="替换标签", motionPrompt="替换动作", path=str(path.relative_to(self.root)),
                    sha256=fixed.digest(path))

    def original_fixed(self):
        folder = self.analysis / "fixed06-1234567890abcdee"
        previews = folder / "previews"
        previews.mkdir(parents=True)
        for name, *_ in fixed.SHOTS:
            Image.new("RGB", (864, 1536), "green").save(previews / f"{name}.png")
        labels = {name: dict(label=name + " 原标签", motionPrompt=name + " 原动作") for name in fixed.IMAGE_FRAMES}
        board, timeline = fixed.documents(folder.name, self.names[0], previews, labels, fixed.digest(self.root / self.names[0]))
        fixed.write_json(folder / "storyboard.json", board)
        fixed.write_json(folder / "timeline.json", timeline)
        fixed.write_json(folder / "checksums.json", fixed.edition_hashes(folder))
        self.publish_fixture(folder)
        return folder

    def publish_fixture(self, folder):
        shutil.copyfile(folder / "storyboard.json", self.canonical)
        self.previous = folder
        self.base = fixed.digest(self.canonical)

    def revise(self, image):
        result = revision.revise(self.root, self.names, self.previous.name, self.base, image)
        self.assertEqual(result["stage"], "review")
        self.assertEqual(fixed.digest(self.canonical), self.base)
        self.assertFalse((self.root / "exports").exists())
        return self.analysis / result["version"]

    @staticmethod
    def template(template, scratch, indices):
        frame = Image.new("RGB", (720, 1280), "gray")
        for boxes in fixed.CAPTION_LINES.values():
            for left, top, right, bottom in boxes:
                frame.paste("black", (left + 12, top + 12, right - 12, bottom - 12))
        frame.save(scratch / "source-01.png")

    def test_fixed_repeated_edits_keep_other_pixels_labels_actions_and_captions(self):
        original = self.original_fixed()
        prior = fixed.edition_hashes(original)
        with patch.object(fixed, "extract_frames", side_effect=self.template):
            image = self.image(dict(shotId="S04", **fixed.IMAGE_FRAMES["S04"]))
            first = self.revise(image)
            self.assertEqual(self.revise(image), first)
            first_board = revision.read_document(first, "storyboard.json")
            self.assertEqual(first_board["shots"][3]["prompt"], image["motionPrompt"])
            self.assertEqual(fixed.edition_hashes(original), prior)
            self.assertEqual(fixed.edition_hashes(first), revision.read_document(first, "checksums.json"))
            self.assertEqual([n for n, v in fixed.edition_hashes(first).items() if n.endswith(".png") and v != prior.get(n)],
                             ["previews/S04.png", "frames/S04.png", "overlays/S04.png"])
            self.assertEqual(fixed.digest(first / "frames/S04.png"), image["sha256"])
            with Image.open(first / "overlays/S04.png") as layer:
                self.assertEqual(layer.getpixel((0, 0))[3], 0)
                self.assertEqual(layer.getpixel((292, 1070)), (0, 0, 0, 255))
            with Image.open(first / "previews/S04.png") as im:
                self.assertEqual(im.getpixel((110, 60)), (255, 165, 0))
                self.assertEqual(im.getpixel((350, 1290)), (0, 0, 0))
            self.publish_fixture(first)
            second = self.revise(self.image(dict(shotId="S05", **fixed.IMAGE_FRAMES["S05"])))
            self.assertEqual(fixed.digest(second / "previews/S04.png"), fixed.digest(first / "previews/S04.png"))
            self.publish_fixture(second)
            newest = self.image(dict(shotId="S04", **fixed.IMAGE_FRAMES["S04"]), "yellow")
            newest["motionPrompt"] = "正视前方，额头轻薄的白色纱布随呼吸保持贴合。"
            third = self.revise(newest)
            self.assertNotEqual(fixed.digest(third / "previews/S04.png"), fixed.digest(first / "previews/S04.png"))
            board = revision.read_document(third, "storyboard.json")
            shot = board["shots"][3]
            self.assertEqual((shot["label"], shot["prompt"]), ("S04 原标签", newest["motionPrompt"]))
            self.assertEqual(board["shots"][4]["prompt"], "替换动作")
            for i in (0, 1, 2, 5, 6):
                self.assertEqual(first_board["shots"][i].get("prompt"), board["shots"][i].get("prompt"))
            original_segments = revision.read_document(original, "timeline.json")["segments"]
            original_segments[-1]["source"]["path"] = f"analysis/{third.name}/previews/S07.png"
            for i in (3,4):
                name = original_segments[i]["shot"]
                original_segments[i]["overlay"] = dict(path=f"analysis/{third.name}/overlays/{name}.png",
                                                        sha256=fixed.digest(third / f"overlays/{name}.png"))
            self.assertEqual(revision.read_document(third, "timeline.json")["segments"], original_segments)
            self.assertEqual(shot["firstFrame"], revision.read_document(third, "timeline.json")["firstFrames"]["S04"])
            self.assertEqual(fixed.digest(self.root / shot["firstFrame"]["path"]), shot["firstFrame"]["sha256"])
            self.assertEqual(shot["outputDir"], f"exports/{third.name}/shots/S04")

    def test_invalid_input_does_not_publish_or_stage(self):
        original = self.original_fixed()
        image = self.image(dict(shotId="S02", **fixed.IMAGE_FRAMES["S02"]))
        link = self.analysis / "recast-images/link"
        link.symlink_to((self.root / image["path"]).parent)
        for change in [{"shotId": "S03"}, {"portrait": "after"}, {"purpose": "state"}, {"frameIndex": 195},
                       {"sha256": "0" * 64}, {"path": "../inputs/a.png"}, {"path": "analysis/recast-images/link/image.png"},
                       {"size": "256x256"}, {"model": "other"}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.revise(dict(image, **change))
        (original / "storyboard.json").write_bytes(self.canonical.read_bytes() + b" ")
        with self.assertRaises(ValueError):
            self.revise(image)
        shutil.copyfile(self.canonical, original / "storyboard.json")
        (original / "previews/S01.png").write_bytes(b"changed")
        with self.assertRaises(ValueError):
            self.revise(image)
        self.assertEqual(fixed.digest(self.canonical), self.base)
        self.assertEqual(list(self.analysis.glob("fixed06-*")), [original])

    def test_fixed_cli_honors_canonical_and_template_hash(self):
        original = self.original_fixed()
        image = self.image(dict(shotId="S02", **fixed.IMAGE_FRAMES["S02"]))
        cmd = [sys.executable, "-B", str(SCRIPTS / "revise_storyboard.py"), "--project", str(self.root),
               "--template", self.names[0], "--before", self.names[1], "--after", self.names[2],
               "--base-version", original.name, "--base-sha256", self.base, "--image-json", json.dumps(image)]
        output = json.loads(subprocess.check_output(cmd))
        self.assertEqual(output, {"stage": "review", "version": self.revise(image).name})
        (self.root / self.names[0]).write_bytes(b"changed")
        with self.assertRaises(ValueError):
            self.revise(image)

    def adaptive(self, still, motion=None):
        first = dict(id="A", label="状态", type="state", portrait="before", endFrame=10, still=still, caption="字幕")
        if motion:
            first["motion"] = motion
        shots = [first, dict(first, id="B", endFrame=20, type="wardrobe", portrait="after"),
                 dict(first, id="C", endFrame=30),
                 dict(id="D", label="对照", type="compare", first="B", second="C", layout="side", endFrame=50),
                 dict(id="E", label="原片", type="operation", endFrame=60)]
        specs = planner.prepare(self.root, self.names, shots)["shots"]
        images = [dict(self.image(spec, "green" if spec["shotId"] == "A" else "blue"),
                       motionPrompt=spec["shotId"] + " 原动作") for spec in specs]
        result = planner.prepare(self.root, self.names, shots, images)
        self.publish_fixture(self.analysis / result["version"])
        return self.image(specs[0], "orange", (2048, 2048) if still else (864, 1536))

    def check_adaptive(self, still):
        image = self.adaptive(still, None if still else "眨眼一次")
        with self.assertRaises(ValueError):
            self.revise(dict(image, shotId="C", frameIndex=24))
        folder = self.revise(image)
        timeline = revision.read_document(folder, "timeline.json")
        board = revision.read_document(folder, "storyboard.json")
        prompts = {s["id"]: s["prompt"] for s in board["shots"] if "prompt" in s}
        self.assertEqual(prompts, {} if still else {"A": "眨眼一次", "B": "眨眼一次"})
        self.assertEqual(revision.read_document(folder, "plan.json"), revision.read_document(self.previous, "plan.json"))
        self.assertEqual(self.revise(image), folder)
        self.assertEqual(timeline["segments"][0]["caption"], "字幕")
        self.assertEqual(timeline["segments"][2]["source"], timeline["segments"][3]["right"])
        self.assertEqual(fixed.digest(folder / "previews/A.png"), fixed.digest(folder / "previews/C.png"))
        for name in ["B", "E"]:
            self.assertEqual(fixed.digest(folder / f"previews/{name}.png"), fixed.digest(self.previous / f"previews/{name}.png"))
        with Image.open(folder / "previews/D.png") as comparison:
            self.assertEqual(comparison.getpixel((40, 45)), (0, 0, 255))
            self.assertEqual(comparison.getpixel((120, 45)), (255, 165, 0))
        self.publish_fixture(folder)
        self.assertNotEqual(self.revise(image), folder)
        (self.root / self.names[2]).write_bytes(b"changed")
        with self.assertRaises(ValueError):
            self.revise(image)

    def test_adaptive_dynamic(self):
        self.check_adaptive(False)

    def test_distinct_inferred_actions_stay_separate_after_an_edit(self):
        image = self.adaptive(False)
        folder = self.revise(image)
        board = revision.read_document(folder, "storyboard.json")
        self.assertEqual({s["id"]: s["prompt"] for s in board["shots"] if "prompt" in s},
                         {"A": image["motionPrompt"], "B": "B 原动作", "C": "C 原动作"})
        for name in ("B","C","D","E"):
            self.assertEqual(fixed.digest(folder / f"previews/{name}.png"), fixed.digest(self.previous / f"previews/{name}.png"))

    def test_adaptive_still(self):
        self.check_adaptive(True)

    def test_adaptive_preserves_explicit_motion_and_reuse_through_frame_change(self):
        motion = "先向左转头，再正视镜头。"
        image = self.adaptive(False, motion=motion)
        folder = self.revise(image)
        board = revision.read_document(folder, "storyboard.json")
        self.assertEqual(board["shots"][0]["prompt"], motion)
        self.assertEqual(board["shots"][2]["kind"], "local")
        self.assertNotIn("prompt", board["shots"][2])
        self.assertEqual(fixed.digest(folder / "previews/A.png"), fixed.digest(folder / "previews/C.png"))
        self.assertEqual(revision.read_document(folder, "timeline.json")["segments"],
                         revision.read_document(self.previous, "timeline.json")["segments"])

    def test_split_revision_preserves_template_and_next_edit_preserves_entire_split(self):
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "color=gray:s=90x160:r=10:d=2", "-c:v", "libx264", str(self.root / self.names[0])],
                       check=True)
        shots = [dict(id="A", label="分屏", type="state", portrait="before", endFrame=10, templateBelow=80),
                 dict(id="B", label="肖像", type="wardrobe", portrait="after", endFrame=20)]
        specs = planner.prepare(self.root, self.names, shots)["shots"]
        result = planner.prepare(self.root, self.names, shots, [self.image(spec, "green") for spec in specs])
        self.publish_fixture(self.analysis / result["version"])
        first = self.revise(dict(self.image(specs[0], "blue"), motionPrompt="上栏人物眨眼一次。"))
        with Image.open(first / "previews/A.png") as image, Image.open(self.previous / "previews/A.png") as prior:
            self.assertEqual(image.getpixel((45, 40)), (0, 0, 255))
            self.assertEqual(image.crop((0, 80, 90, 160)).tobytes(), prior.crop((0, 80, 90, 160)).tobytes())
        self.publish_fixture(first)
        second = self.revise(self.image(specs[1], "yellow"))
        self.assertEqual(fixed.digest(second / "previews/A.png"), fixed.digest(first / "previews/A.png"))
        self.assertEqual(revision.read_document(second, "storyboard.json")["shots"][0]["prompt"], "上栏人物眨眼一次。")
        edit = revision.read_document(second, "timeline.json")
        self.assertEqual(edit["firstFrames"]["A"]["sha256"], fixed.digest(first / "frames/A.png"))
        self.assertEqual(edit["firstFrames"]["A"]["sha256"], fixed.digest(second / "frames/A.png"))
        with Image.open(first / "frames/A.png") as clean:
            self.assertEqual(clean.getpixel((45,40)), (0,0,255))
            self.assertEqual(clean.getpixel((45,110)), (0,0,0))
        self.assertEqual(revision.read_document(second, "storyboard.json")["previews"][0]["sha256"],
                         fixed.digest(first / "previews/A.png"))
        self.assertEqual(edit["segments"][0]["bottom"]["path"], self.names[0])


if __name__ == "__main__":
    unittest.main()
