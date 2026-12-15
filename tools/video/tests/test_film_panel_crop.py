import shutil
import subprocess
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path

from tools.video import tool


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg and ffprobe required")
class PanelCropTest(unittest.TestCase):
    def test_adjacent_one_frame_cuts_preserve_frame_count_color_and_order(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            for color in ("red", "lime", "blue", "black", "white"):
                subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                                f"color={color}:s=72x128", "-frames:v", "1", color + ".png"],
                               cwd=base, check=True)
            colors = ["red", "lime", "blue", "black", "white", "red", "blue"]
            lengths = [30, 1, 1, 1, 1, 1, 30]
            expected = [(1,0,0)]*30 + [(0,1,0), (0,0,1), (0,0,0), (1,1,1), (1,0,0)] + [(0,0,1)]*30
            for i, rate in enumerate((30, Fraction(24000,1001), Fraction(30000,1001), 60)):
                clips = [dict(path=c + ".png", duration=n/float(rate)) for c,n in zip(colors, lengths)]
                config = dict(width=72, height=128, fps=float(rate), mute=True, clips=clips, output=f"cuts{i}.mp4")
                output = tool.edit_video(tool.plan_edit(config, base))
                frames = subprocess.check_output(["ffmpeg", "-v", "error", "-i", output["path"],
                    "-vf", "scale=1:1", "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
                self.assertEqual([tuple(v>128 for v in frames[n:n+3]) for n in range(0,len(frames),3)], expected)
                with self.assertRaisesRegex(tool.VideoError, "frame count"):
                    tool.probe_video(output["path"], expected_frames=66)

    def test_transparent_overlay_survives_transitions_and_is_scoped_to_a_single_clip(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            def ff(*args):
                return subprocess.check_output(["ffmpeg", "-v", "error", "-nostdin", *args], cwd=base)
            ff("-f", "lavfi", "-i", "color=blue:s=72x128:r=8:d=1", "-c:v", "libx264", "clip.mp4")
            for filename, w in (("layer.png",72), ("bad.png",80)):
                ff("-f", "lavfi", "-i", f"color=black@0.0:s={w}x128,format=rgba,"
                   "drawbox=x=6:y=24:w=32:h=24:c=white:t=fill:replace=1", "-frames:v", "1", filename)
            basic = {"path":"clip.mp4", "duration":1}
            clip = dict(basic, overlay={"path":"layer.png"}, transitionFrames=2)
            config = dict(width=72, height=128, fps=8, output="joined.mp4", mute=True, clips=[basic,clip,basic])
            for invalid in ({"path":"bad.png"}, {"path":"layer.png", "start":1}, {"path":"clip.mp4"}):
                with self.assertRaises(tool.VideoError):
                    tool.plan_edit(dict(config, clips=[dict(basic,overlay=invalid)]), base)
            out = tool.edit_video(tool.plan_edit(config, base))
            pixels = ff("-i",out["path"],"-f","rawvideo","-pix_fmt","rgb24","-")
            self.assertEqual(len(pixels),24*72*128*3)
            def pixel(index, x):
                start = ((index * 128 + 36) * 72 + x)*3
                return pixels[start:start+3]
            for index in (0,7,16,23):
                self.assertLess(pixel(index,20)[0],10)
            for index in range(10,16):
                self.assertGreater(min(pixel(index,20)),240)
                self.assertGreater(pixel(index,60)[2],240)
                self.assertLess(pixel(index,60)[0],10)

    def test_uses_each_panels_original_position_and_lower_panel_keeps_moving(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            def ff(*args):
                return subprocess.check_output(["ffmpeg", "-v", "error", "-nostdin", *args], cwd=directory)
            for path, graph in [
                ("subject.mp4", "color=red:s=80x128:r=4:d=1,drawbox=y=64:w=iw:h=64:c=green:t=fill"),
                ("template.mp4", "color=yellow:s=80x128:r=4:d=1,drawbox=y=64:w=iw:h=64:c=blue:t=fill,drawbox=y=64:w=iw:h=64:c=white:t=fill:enable='gte(t,0.5)'"),
            ]:
                ff("-f", "lavfi", "-i", graph, "-c:v", "libx264", path)
            clip = {"path": "subject.mp4", "bottom": {"path": "template.mp4"},
                    "topHeight": 64, "topCrop": "top", "bottomCrop": "bottom", "duration": 1}
            result = tool.run({"action": "edit", "config": {"clips": [clip], "output": "joined.mp4",
                               "width": 80, "height": 128, "fps": 4, "mute": True}}, base)
            pixels = ff("-i", result["path"], "-f", "rawvideo", "-pix_fmt", "rgb24", "-")
            def pixel(frame, x, y):
                offset = (frame * 128 * 80 + y * 80 + x) * 3
                return tuple(pixels[offset:offset+3])
            for frame in (0, 3):
                self.assertGreater(pixel(frame, 4, 58)[0], 240)
                self.assertLess(pixel(frame, 4, 58)[1], 16)
            self.assertGreater(pixel(0, 4, 70)[2], 240)
            self.assertLess(pixel(0, 4, 70)[0], 16)
            self.assertGreater(min(pixel(3, 4, 70)), 240)

    def test_side_by_side_preserves_panel_order_and_blocks_incompatible_geometry(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            for name, color in (("left", "red"), ("right", "blue")):
                subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                                f"color={color}:s=36x64:r=8:d=1", "-c:v", "libx264", name + ".mp4"],
                               cwd=directory, check=True)
            clip = {"path": "left.mp4", "right": {"path": "right.mp4"}, "leftWidth": 36, "duration": 1}
            config = {"width": 72, "height": 64, "fps": 8, "mute": True, "output": "joined.mp4"}
            for extra in ({"leftWidth": 35}, {"leftWidth": 72}, {"bottom": clip["right"], "topHeight": 32},
                          {"right": {"path": "right.mp4", "start": 0.75}}):
                with self.assertRaises(tool.VideoError):
                    tool.plan_edit({**config, "clips": [{**clip, **extra}]}, base)
            result = tool.run({"action": "edit", "config": {**config, "clips": [clip]}}, base)
            pixels = subprocess.check_output(["ffmpeg", "-v", "error", "-i", result["path"],
                                              "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
            self.assertEqual(len(pixels), 8 * 72 * 64 * 3)
            for frame in (0, 7):
                start = (frame * 64 + 32) * 72 * 3
                self.assertGreater(pixels[start + 18*3], 240)
                self.assertGreater(pixels[start + 54*3+2], 240)
