"""Check protected pixels and versioned output without a person, GPU or paid service."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

try:
    import numpy as np
    from PIL import Image, ImageChops
except ImportError:
    np = None


SCRIPT = Path(__file__).resolve().parents[3] / "skills/aesthetic-video-workflow/scripts/compose_first_frame.py"


@unittest.skipIf(np is None, "local first-frame tests require the packaged Pillow and NumPy dependencies")
class FirstFrameTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.environment = dict(os.environ, OPENNOVA_PACKAGED="1", OPENNOVA_BIN_DIR=directory.name,
                                OPENNOVA_PORTRAIT_PYTHON=sys.executable)
        self.environment["PATH"] = str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"]
        helper = self.directory / "opennova-portrait-geometry"
        helper.write_text(f"#!/usr/bin/env {Path(sys.executable).name}\n" + """
import json, sys
from PIL import Image, ImageDraw
for path in [sys.argv[2], sys.argv[4]]:
    mask = Image.new('L', (80, 80))
    ImageDraw.Draw(mask).ellipse((12, 4, 69, 75), fill=255)
    mask.save(path)
print(json.dumps([{'eyes': [[29, 32], [50, 32]], 'box': [15, 18, 50, 49]}] * 2))
""")
        helper.chmod(0o755)
        self.portrait = Image.fromarray(np.random.default_rng(11).integers(0, 255, (80, 80, 3), dtype="uint8"))
        self.portrait.save(self.directory / "portrait.png")
        self.template = Image.new("RGB", (80, 120), (10, 50, 90))
        self.template.save(self.directory / "template.png")
        self.output = self.directory / "candidate.png"

    def run_cli(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), "--portrait", str(self.directory / "portrait.png"),
                               "--template-frame", str(self.directory / "template.png"), "--panel", "0", "0", "80", "80",
                               "--output", str(self.output), *args], env=self.environment, capture_output=True, text=True)

    def test_protected_face_lower_panel_and_foreground(self):
        mask = Image.new("L", self.template.size)
        mask.paste(255, (27, 16, 54, 21))
        path = self.directory / "foreground.png"
        mask.save(path)
        result = self.run_cli("--foreground-mask", str(path))
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads(result.stdout)
        with Image.open(self.output) as frame:
            core = receipt["protected_face_rect"]
            self.assertIsNone(ImageChops.difference(self.portrait.crop(core), frame.crop(core)).getbbox())
            for region in [(0, 80, 80, 120), (27, 16, 54, 21)]:
                self.assertIsNone(ImageChops.difference(self.template.crop(region), frame.crop(region)).getbbox())
        prior = self.output.read_bytes()
        self.assertNotEqual(self.run_cli().returncode, 0)
        self.assertEqual(self.output.read_bytes(), prior)

    def test_refuses_to_overlay_old_face(self):
        mask = Image.new("L", self.template.size, 255)
        path = self.directory / "foreground.png"
        mask.save(path)
        result = self.run_cli("--foreground-mask", str(path))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("covers the protected face", result.stderr)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
