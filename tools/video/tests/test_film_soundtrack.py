import hashlib
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools.video import tool


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg and ffprobe required")
class FilmSoundtrackTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.ffmpeg("-f", "lavfi", "-i", "color=blue:s=32x32:r=24:d=1", "-f", "lavfi", "-i",
                    "sine=frequency=880:duration=1", "-c:v", "libx264", "-c:a", "aac", "clip.mp4")

    def ffmpeg(self, *args):
        return subprocess.check_output(["ffmpeg", "-loglevel", "error", "-nostdin", *args], cwd=self.base)

    def config(self, track):
        return {"clips": [{"path": "clip.mp4", "duration": 1}],
                "width": 32, "height": 32, "fps": 24, "output": "final.mp4", "soundtrack": track}

    def stream_hash(self, name):
        packets = self.ffmpeg("-i", name, "-map", "0:a:0", "-c", "copy", "-f", "adts", "pipe:1")
        return hashlib.sha256(packets).hexdigest()

    def test_matching_aac_is_copied_instead_of_clip_audio(self):
        self.ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", "music.m4a")
        plan = tool.plan_edit(self.config("music.m4a"), self.base)
        self.assertTrue(plan["soundtrack"]["copy"])
        tool.edit_video(plan)
        self.assertEqual(self.stream_hash("final.mp4"), self.stream_hash("music.m4a"))
        self.assertNotEqual(self.stream_hash("final.mp4"), self.stream_hash("clip.mp4"))

    def test_long_pcm_trimmed_and_short_input_rejected(self):
        for duration in (2, 0.4):
            self.ffmpeg("-f", "lavfi", "-i", f"sine=frequency=330:duration={duration}", f"score-{duration}.wav")
        plan = tool.plan_edit(self.config("score-2.wav"), self.base)
        self.assertFalse(plan["soundtrack"]["copy"])
        tool.edit_video(plan)
        info = tool.soundtrack_info(self.base / "final.mp4")
        self.assertEqual(info["codec"], "aac")
        self.assertAlmostEqual(info["duration"], 1, places=2)
        with self.assertRaisesRegex(tool.VideoError, "shorter than timeline"):
            tool.plan_edit({**self.config("score-0.4.wav"), "output": "short.mp4"}, self.base)

    def test_no_audio_and_conflicting_mute_are_rejected(self):
        self.ffmpeg("-i", "clip.mp4", "-an", "-c:v", "copy", "silent.mp4")
        with self.assertRaisesRegex(tool.VideoError, "No audio stream"):
            tool.plan_edit(self.config("silent.mp4"), self.base)
        with self.assertRaisesRegex(tool.VideoError, "unmuted"):
            tool.plan_edit({**self.config("clip.mp4"), "mute": True}, self.base)
