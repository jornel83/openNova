"""File and publication contracts for the mixed local and Spark storyboard."""
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

try:
    from PIL import Image, ImageChops
except ImportError:
    Image = None


SCRIPT = Path(__file__).resolve().parents[3] / "skills/aesthetic-video-workflow/scripts/prepare_fixed_storyboard.py"
spec = importlib.util.spec_from_file_location("fixed_recast", SCRIPT)
recipe = importlib.util.module_from_spec(spec)
sys.path.insert(0, str(SCRIPT.parent))
try:
    spec.loader.exec_module(recipe)
finally:
    sys.path.pop(0)


@unittest.skipIf(Image is None, "storyboard image validation requires Pillow")
class FixedRecastStoryboardTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.names = ["inputs/ref.mp4", "inputs/前状态.png", "inputs/后状态.png"]
        (self.root / "inputs").mkdir()
        for i, name in enumerate(self.names):
            (self.root / name).write_bytes(bytes([i]))

    def images(self):
        directory = self.root / "analysis/generated"
        directory.mkdir(parents=True, exist_ok=True)
        result = []
        for shot, settings in recipe.IMAGE_FRAMES.items():
            path = directory / (shot + ".png")
            if not path.exists():
                Image.new("RGB", (864, 1536), (20, 100, settings["frameIndex"] % 256)).save(path)
            result.append({"shotId": shot, **settings, "path": str(path.relative_to(self.root)),
                           "sha256": recipe.digest(path), "label": shot + " 当前镜头", "motionPrompt": shot + " 当前动作"})
        return result

    def prepare(self):
        return recipe.prepare(self.root, self.names, self.images())

    @staticmethod
    def render(root, uploads, scratch, output, images):
        for shot, *_ in recipe.SHOTS:
            target = output / (shot + ".png")
            if shot in images:
                shutil.copyfile(root / images[shot]["path"], target)
            else:
                target.write_bytes(shot.encode() + uploads[1].read_bytes())

    def test_unrecognized_template_has_no_side_effects(self):
        self.assertEqual(recipe.prepare(self.root, self.names), {"stage": "unsupported_template"})
        self.assertFalse((self.root / "analysis").exists())

    def test_discovery_waits_for_current_shot_inputs_before_publication(self):
        with patch.object(recipe, "TEMPLATE_SHA", recipe.digest(self.root / self.names[0])):
            self.assertEqual(recipe.prepare(self.root, self.names), {
                "stage": "needs_images", "shots": [
                    {"shotId": "S02", "frameIndex": 73, "portrait": "before", "purpose": "wardrobe"},
                    {"shotId": "S04", "frameIndex": 195, "portrait": "before", "purpose": "state"},
                    {"shotId": "S05", "frameIndex": 275, "portrait": "before", "purpose": "state"},
                    {"shotId": "S06", "frameIndex": 315, "portrait": "after", "purpose": "wardrobe"},
                ]})
        self.assertFalse((self.root / "analysis").exists())

    def test_uploads_and_outputs_stay_in_project(self):
        with self.assertRaises(ValueError):
            recipe.prepare(self.root, ["../other.mp4", *self.names[1:]])
        with tempfile.TemporaryDirectory() as somewhere:
            (self.root / "analysis").symlink_to(somewhere)
            with self.assertRaises(ValueError):
                recipe.extract_image_frame(self.root, self.names, 0, "analysis/shot")
            self.assertEqual(list(Path(somewhere).iterdir()), [])

    @unittest.skipUnless(shutil.which("ffmpeg"), "frame extraction requires ffmpeg")
    def test_extracts_zero_based_frame_and_single_aligned_reference_for_any_template(self):
        for i, color in enumerate(["red", "blue"]):
            Image.new("RGB", (64, 96), color).save(self.root / f"{i}.png")
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(self.root / "%d.png"),
                        "-c:v", "mpeg4", str(self.root / self.names[0])], check=True)
        portrait = Image.new("RGB", (160, 128), "red")
        portrait.paste("green", (44, 0, 116, 128))
        portrait.save(self.root / self.names[1])
        Image.new("RGB", (160, 128), "yellow").save(self.root / self.names[2])
        first = recipe.extract_image_frame(self.root, self.names, 0, "analysis/frame-0")
        second = recipe.extract_image_frame(self.root, self.names, 1, "analysis/frame-1")
        self.assertEqual(first["reference"]["sha256"], second["reference"]["sha256"])
        self.assertEqual(second, recipe.extract_image_frame(self.root, self.names, 1, "analysis/frame-1"))
        for receipt in (first, second):
            self.assertEqual(receipt["stage"], "extracted")
            for field in ("reference", "templateFrame"):
                self.assertEqual(recipe.digest(self.root / receipt[field]["path"]), receipt[field]["sha256"])
            with Image.open(self.root / receipt["reference"]["path"]) as image:
                self.assertEqual(image.size, (720, 1280))
                # The outer reference and its centre both survive on a neutral canvas.
                self.assertEqual(image.getpixel((60, 60)), (128, 128, 128))
                self.assertEqual(image.getpixel((60, 640)), (255, 0, 0))
                self.assertEqual(image.getpixel((360, 640)), (0, 128, 0))
                self.assertEqual(image.getpixel((680, 640)), (255, 0, 0))
        with Image.open(self.root / second["templateFrame"]["path"]) as image:
            self.assertGreater(image.getpixel((32, 48))[2], 235)
        after = recipe.extract_image_frame(self.root, self.names, 1, "analysis/post", "after")
        self.assertEqual(after["reference"]["path"], "analysis/post/after.png")
        self.assertEqual(after["portrait"], "after")
        self.assertFalse((self.root / "analysis/post/before.png").exists())
        self.assertNotEqual(after["reference"]["sha256"], second["reference"]["sha256"])
        self.assertEqual(after["templateFrame"]["sha256"], second["templateFrame"]["sha256"])
        with Image.open(self.root / after["reference"]["path"]) as image:
            self.assertEqual(image.size, (720, 1280))
            self.assertEqual(image.getpixel((60, 640)), (255, 255, 0))
        with self.assertRaises(ValueError):
            recipe.extract_image_frame(self.root, self.names, 1, "analysis/bad", "template")
        for index, path in [(1, "analysis/frame-0"), (-1, "analysis/bad"), (2, "analysis/bad"), (1, "inputs/test")]:
            with self.subTest(index=index, path=path), self.assertRaises(ValueError):
                recipe.extract_image_frame(self.root, self.names, index, path)
        self.assertEqual(recipe.digest(self.root / first["templateFrame"]["path"]), first["templateFrame"]["sha256"])
        self.assertFalse((self.root / recipe.MANIFEST).exists())

    def test_invalid_generated_frame_never_publishes(self):
        first, *middle, last = self.images()
        invalid = [[first, *middle], [first, *middle, first],
                   [dict(first, portrait="after"), *middle, last],
                   [dict(first, purpose="state"), *middle, last],
                   [first, *middle, {k: v for k, v in last.items() if k != "portrait"}]]
        for edit in ({"frameIndex": 320}, {"portrait": "before"}, {"purpose": "state"}, {"label": " "},
                     {"motionPrompt": ""}, {"sha256": "0" * 64}, {"path": self.names[1]},
                     {"path": "../outside.png"}, {"path": first["path"], "sha256": first["sha256"]}):
            invalid.append([first, *middle, dict(last, **edit)])
        with patch.object(recipe, "TEMPLATE_SHA", recipe.digest(self.root / self.names[0])):
            for items in invalid:
                with self.subTest(items=items), self.assertRaises(ValueError):
                    recipe.prepare(self.root, self.names, items)
            Image.new("RGB", (720, 1280)).save(self.root / last["path"])
            with self.assertRaisesRegex(ValueError, "864×1536"):
                self.prepare()
        self.assertFalse((self.root / recipe.MANIFEST).exists())

    def test_only_caption_pixels_are_transferred_to_the_native_spark_frame(self):
        for item in self.images():
            shot = item["shotId"]
            if shot == "S02":
                continue
            frame = self.root / "template.png"
            dest = self.root / "preview.png"
            template = Image.new("RGB", (720, 1280), "white" if shot == "S06" else (190, 140, 110))
            left, top, right, bottom = recipe.CAPTION_LINES[shot][0]
            template.paste("white", (left + 8, top + 6, left + 45, bottom - 6))
            template.paste("black", (left + 16, top + 12, left + 36, bottom - 12))
            if shot == "S06":
                # Bright knit and skin inside the text box must not displace generated pixels.
                template.paste((212, 174, 143), (left + 52, top + 5, right - 4, bottom - 4))
            template.save(frame)
            original = self.root / item["path"]
            recipe.apply_template_caption(shot, frame, original, dest)
            with Image.open(dest) as preview, Image.open(original) as image:
                self.assertEqual(preview.size, (864, 1536))
                x0, y0, x1, y1 = ImageChops.difference(preview, image).getbbox()
                self.assertGreater(x0, left * 1.2)
                self.assertGreater(y0, top * 1.2)
                self.assertLess(x1, right * 1.2)
                self.assertLess(y1, bottom * 1.2)
                if shot == "S06":
                    self.assertLess(x1, (left + 52) * 1.2)
                self.assertEqual(preview.getpixel((round((left + 23) * 1.2), round((top + 22) * 1.2))), (0, 0, 0))
            self.assertEqual(recipe.digest(original), item["sha256"])

    def test_wardrobe_and_state_images_bypass_local_portrait_composition(self):
        images = recipe.validated_images(self.root, self.images())
        uploads = recipe.project_uploads(self.root, self.names)
        scratch = self.root / "analysis"
        output = scratch / "previews"
        output.mkdir()
        for i in range(1, 8):
            Image.new("RGB", (720, 1280), (185, 148, 109)).save(scratch / f"source-{i:02d}.png")
        def compose_fixture(cmd, **kw):
            shutil.copyfile(cmd[cmd.index("--template-frame") + 1], cmd[cmd.index("--output") + 1])
        with patch.object(recipe, "extract_frames"), patch.object(recipe.subprocess, "run", side_effect=compose_fixture) as compose:
            recipe.make_previews(self.root, uploads, scratch, output, images)
        self.assertEqual(compose.call_count, 3)
        for call in compose.call_args_list:
            self.assertIn("--panel", call.args[0])
        self.assertEqual(recipe.digest(output / "S02.png"), images["S02"]["sha256"])
        with Image.open(scratch / "frames/S01.png") as clean, Image.open(output / "S01.png") as preview:
            self.assertEqual(clean.getpixel((200, 410)), preview.getpixel((200, 410)))
            self.assertEqual(clean.getpixel((200, 910)), (0, 0, 0))
            self.assertNotEqual(clean.getpixel((200, 910)), preview.getpixel((200, 910)))
        board, edit = recipe.documents("edition", self.names[0], output, images)
        self.assertEqual([s["shot"] for s in edit["segments"] if "overlay" in s], ["S04","S05","S06"])
        for preview, shot in zip(board["previews"], board["shots"]):
            if shot["id"] in ("S01","S04","S05","S06"):
                self.assertNotEqual(shot["firstFrame"]["path"], preview["path"])
                self.assertEqual(preview["sha256"], recipe.digest(output / (shot["id"] + ".png")))
                self.assertEqual(shot["firstFrame"], edit["firstFrames"][shot["id"]])
        for shot in ("S04", "S05", "S06"):
            with Image.open(scratch / "overlays" / (shot + ".png")) as layer:
                self.assertEqual((layer.mode,layer.size), ("RGBA", (720,1280)))
            self.assertEqual(recipe.digest(scratch / "frames" / (shot + ".png")), images[shot]["sha256"])
            with Image.open(output / (shot + ".png")) as preview, Image.open(self.root / images[shot]["path"]) as source:
                self.assertIsNone(ImageChops.difference(preview, source).getbbox())

    def test_fixed_sources_and_originals_are_bound_to_one_edition(self):
        with patch.object(recipe, "TEMPLATE_SHA", recipe.digest(self.root / self.names[0])), \
                patch.object(recipe, "make_previews", side_effect=self.render) as render:
            receipt = self.prepare()
            current = self.root / receipt["manifestPath"]
            first = current.read_bytes()
            board = json.loads(first)
            timeline = json.loads((self.root / board["timelinePath"]).read_text())
            dynamic = [s["id"] for s in board["shots"] if s["kind"] == "generate"]
            self.assertEqual(dynamic, ["S01", "S02", "S04", "S05", "S06"])
            self.assertEqual(list(timeline["firstFrames"]), dynamic)
            for item in self.images():
                shot = next(s for s in board["shots"] if s["id"] == item["shotId"])
                self.assertEqual(shot["label"], item["label"])
                self.assertEqual(shot["prompt"], item["motionPrompt"])
                self.assertEqual(shot["model"], "minimax-h3-veda")
                self.assertEqual(shot["firstFrame"], timeline["firstFrames"][shot["id"]])
                self.assertEqual(recipe.digest(self.root / shot["firstFrame"]["path"]), item["sha256"])
            self.assertEqual(timeline["audio"]["path"], self.names[0])
            self.assertEqual(timeline["segments"][0]["bottom"]["path"], self.names[0])
            self.assertEqual(timeline["segments"][2]["source"]["path"], self.names[0])
            self.assertEqual(timeline["segments"][-1]["source"]["path"], board["previews"][-1]["path"])
            self.assertEqual(timeline["segments"][-1]["outFrame"], 405)
            self.assertFalse((self.root / "exports").exists())
            self.assertEqual(self.prepare(), receipt)
            self.assertEqual(render.call_count, 1)
            (self.root / self.names[1]).write_bytes(b"replacement portrait")
            second = self.prepare()
            self.assertNotEqual(second["version"], receipt["version"])
            self.assertEqual([f.read_bytes() for f in (self.root / "analysis/.recast-history").iterdir()], [first])
            self.assertTrue((self.root / board["timelinePath"]).is_file())

    def test_shot_directives_participate_in_edition_identity(self):
        with patch.object(recipe, "TEMPLATE_SHA", recipe.digest(self.root / self.names[0])), \
                patch.object(recipe, "make_previews", side_effect=self.render):
            images = self.images()
            initial = recipe.prepare(self.root, self.names, images)
            self.assertEqual(initial, recipe.prepare(self.root, self.names, images[::-1]))
            images[-1]["motionPrompt"] = "按模板轻抬下巴"
            updated = recipe.prepare(self.root, self.names, images)
            self.assertNotEqual(initial["version"], updated["version"])

    def test_damaged_local_preview_cannot_reappear_as_the_approved_template(self):
        with patch.object(recipe, "TEMPLATE_SHA", recipe.digest(self.root / self.names[0])), \
                patch.object(recipe, "make_previews", side_effect=self.render):
            result = self.prepare()
            (self.root / "analysis" / result["version"] / "previews/S03.png").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "分镜文件发生变化"):
                self.prepare()

    def test_partial_render_never_exposes_a_new_board(self):
        (self.root / "analysis").mkdir()
        current = self.root / recipe.MANIFEST
        current.write_bytes(b'{"previous": true}')
        with patch.object(recipe, "TEMPLATE_SHA", recipe.digest(self.root / self.names[0])), \
                patch.object(recipe, "make_previews", side_effect=ValueError("unreadable face")):
            with self.assertRaises(ValueError):
                self.prepare()
        self.assertEqual(current.read_bytes(), b'{"previous": true}')
        self.assertEqual(list(current.parent.glob("fixed06-*")), [])


if __name__ == "__main__":
    unittest.main()
