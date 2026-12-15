"""Local timeline export regressions: source cuts, retained captions and optional badge."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools.video import aesthetic_edit, tool


class AestheticEditTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sources = {name: name + ('.png' if name == 'card' else '.mp4')
                        for name in aesthetic_edit.SOURCES}
        for name in self.sources.values():
            (self.root / name).touch()
        self.config = {'aesthetic_timeline': self.sources, 'output': 'export.mp4'}

    def test_dry_run_and_subtitles_cover_old_and_new_configs(self):
        with patch.object(tool, 'probe_video', return_value={'duration': 14, 'has_audio': True}):
            plan = tool.invoke('video_edit', {'config': self.config, 'dry_run': True}, self.root)['plan']
            tagged = tool.plan_edit({**self.config, 'show_ai_badge': True}, self.root)
            self.assertFalse(plan['show_ai_badge'])
            self.assertEqual(plan['duration'], 13.5)
            self.assertEqual(plan['aesthetic_timeline']['source_in_frames'], dict.fromkeys(aesthetic_edit.LENGTHS, 0))
            clean = aesthetic_edit.subtitles(plan)
            self.assertEqual(sum(line.startswith('Dialogue:') for line in clean.splitlines()), 24)
            self.assertNotIn('AI 角色演示', clean)
            self.assertNotIn('m 32 35 l 188 35', clean)
            self.assertIn('恢复示意 · 贴布', clean)
            badge = aesthetic_edit.subtitles(tagged).removeprefix(clean)
            self.assertEqual(len(badge.splitlines()), 2)
            self.assertIn('AI 角色演示', badge)
            self.assertIn('m 32 35 l 188 35', badge)

    def test_invalid_edit_stops_before_export(self):
        with patch.object(tool, 'probe_video', return_value={'duration': 14, 'has_audio': False}):
            for config in [{**self.config, 'show_ai_badge': 'false'},
                           {**self.config, 'clips': [{'path': 'before.mp4'}]},
                           {**self.config, 'fps': 24},
                           {**self.config, 'aesthetic_timeline': {**self.sources, 'source_in_frames': {'wrap': 450}}},
                           {**self.config, 'aesthetic_timeline': {**self.sources, 'source_in_frames': {'before': True}}}]:
                with self.subTest(config=config), self.assertRaises(tool.VideoError):
                    tool.run({'action': 'edit', 'config': config}, self.root)
            self.assertFalse((self.root / 'export.mp4').exists())

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_real_portrait_export_changes_only_the_badge_setting(self):
        source = self.root / 'template.mp4'
        card = self.root / 'card.png'
        subprocess.run(['ffmpeg','-v','error','-y','-f','lavfi','-i','color=gray:s=72x128:r=30',
                        '-t','13.5','-c:v','libx264',str(source)],check=True)
        subprocess.run(['ffmpeg','-v','error','-y','-i',str(source),'-frames:v','1',str(card)],check=True)
        self.config['aesthetic_timeline'] = {name: (card if name == 'card' else source).name
                                           for name in aesthetic_edit.SOURCES}
        def crop_hash(path, region):
            return hashlib.sha256(subprocess.check_output(['ffmpeg','-v','error','-ss','2','-i',path,
                                  '-frames:v','1','-vf','crop='+region,'-f','rawvideo','-pix_fmt','gray','-'])).digest()
        outputs = []
        for extra in [{},{'show_ai_badge': True, 'output': 'marked.mp4'}]:
            result = tool.run({'action':'edit','config':{**self.config, **extra}},self.root)
            self.assertEqual(result['metadata']['duration'], 13.5)
            self.assertTrue(result['metadata']['has_audio'])
            outputs.append(result['path'])
        self.assertNotEqual(crop_hash(outputs[0], '160:50:30:34'), crop_hash(outputs[1], '160:50:30:34'))
        self.assertEqual(crop_hash(outputs[0], '160:50:300:700'), crop_hash(outputs[1], '160:50:300:700'))

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_edit_clips_render_seven_muted_shots_with_a_split_opener_and_static_end_card(self):
        def generate(graph, name, arguments):
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', graph,
                            *arguments, str(self.root / name)], check=True)

        generate('color=yellow:s=72x128', 'person.png', ['-frames:v', '1'])
        generate('color=blue:s=72x128,drawbox=y=64:w=iw:h=64:color=magenta:t=fill',
                 'compare.png', ['-frames:v', '1'])
        generate('color=green:s=72x128:r=30,drawbox=y=64:w=iw:h=64:color=red:t=fill',
                 'template.mp4', ['-f', 'lavfi', '-i', 'sine=f=440', '-t', '6', '-c:v', 'libx264'])
        cuts = [0, 51, 122, 179, 234, 285, 357, 405]
        clips = [{'path': name, 'duration': (cuts[i + 1] - cuts[i]) / 30}
                 for i, name in enumerate(['person.png', 'person.png', 'template.mp4', 'person.png',
                                           'template.mp4', 'person.png', 'compare.png'])]
        clips[0].update(bottom={'path': 'template.mp4'}, topHeight=74, bottomCrop='bottom')
        clips[4]['transitionFrames'] = 4
        clips[5]['transitionFrames'] = 5
        result = tool.run({'action': 'edit', 'config': {'clips': clips, 'output': 'seven.mp4',
                           'width': 72, 'height': 128, 'fps': 30, 'mute': True}}, self.root)
        self.assertEqual(result['metadata']['duration'], 13.5)
        self.assertFalse(result['metadata']['has_audio'])
        streams = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-of', 'json',
            '-show_entries', 'stream=codec_type,nb_frames,r_frame_rate', result['path']]))['streams']
        self.assertEqual(streams, [{'codec_type': 'video', 'r_frame_rate': '30/1', 'nb_frames': '405'}])
        frames = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', result['path'], '-vf',
            "select='eq(n,10)+eq(n,380)'", '-fps_mode', 'vfr', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
        self.assertEqual(len(frames), 2 * 72 * 128 * 3)
        for frame, y, expected in [(0, 36, (255, 255, 0)), (0, 101, (255, 0, 0)),
                                   (1, 36, (0, 0, 255)), (1, 101, (255, 0, 255))]:
            pos = ((frame * 128 + y) * 72 + 36) * 3
            self.assertTrue(all(abs(channel - expected[i]) < 12 for i, channel in enumerate(frames[pos:pos + 3])))
