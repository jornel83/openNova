"""Exercise the bundled HappyWan command boundary using temporary projects and fake HTTP."""
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools.video import happywan, tool


class HappyWanCliTest(unittest.TestCase):
    key = 'mock-bailian-secret'
    workspace = 'ws-1234567890abcdef'
    job = '502a00b1-19d9-4839-a82f-000000000001'
    signed_url = 'https://result.oss-cn-beijing.aliyuncs.com/movie.mp4?Signature=private'

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.output = self.root / 'result'
        self.config = {'model': 'happywan-prime', 'prompt': '镜头缓慢向左平移。'}
        self.start = {'config': self.config, 'output_dir': str(self.output), 'timeout_seconds': 0}
        self.resume = {'task_id': self.job, 'output_dir': str(self.output), 'timeout_seconds': 0}
        self.enterContext(patch.dict('os.environ', {'ARK_API_KEY': '', 'DASHSCOPE_API_KEY': self.key}))
        self.enterContext(patch.object(tool, 'credential', side_effect=AssertionError('Ark credential requested')))
        self.enterContext(patch.object(tool, 'request_json', side_effect=AssertionError('Ark request')))
        self.enterContext(patch.object(tool.spark_h3, 'host', side_effect=AssertionError('Spark request')))
        self.http = self.enterContext(patch.object(happywan, '_open', side_effect=AssertionError('unexpected network')))

    def cli(self, action, ok=True, **args):
        data = json.dumps({'action': action, **args})
        with patch.object(sys, 'argv', ['tool.py', '--request', '-']), \
                patch.object(sys, 'stdin', io.StringIO(data)), patch.object(sys, 'stdout', io.StringIO()) as output:
            code = tool.main()
        raw = output.getvalue()
        self.assertNotIn(self.key, raw)
        self.assertNotIn(self.signed_url, raw)
        response = json.loads(raw)
        self.assertEqual((code == 0, response['ok']), (ok, ok), raw)
        return response['result'] if ok else response

    @staticmethod
    def response(data):
        body = data if isinstance(data, bytes) else json.dumps(data).encode()
        response = io.BytesIO(body)
        response.headers = {'Content-Length': str(len(body))}
        response.status = 200
        return response

    def workspace_response(self):
        return self.response({'output': {'quotas': [{'model': self.config['model'], 'workspace_id': self.workspace}]}})

    def task_response(self, state, **fields):
        return self.response({'output': {'task_id': self.job, 'task_status': state, **fields},
                              'usage': {'duration': 2, 'debug': self.key}})

    def test_offline_modes_and_relative_path_identity(self):
        folder = self.root / 'inputs'
        folder.mkdir()
        for name in ('open.png', 'close.jpg', 'sound.wav', 'shot.mov'):
            (folder / name).write_bytes(b'fixture')
        path = folder / 'scene.json'
        cases = [('text', {}), ('first_frame', {'first_frame_path': 'open.png'}),
                 ('last_frame', {'last_frame_path': 'close.jpg'}),
                 ('first_last_frame', {'first_frame_path': 'open.png', 'last_frame_path': 'close.jpg'}),
                 ('reference', {'reference_images': ['open.png'], 'reference_audios': ['sound.wav'],
                                'reference_videos': ['shot.mov']}),
                 ('edit', {'reference_videos': ['shot.mov'], 'reference_task_type': 'edit'}),
                 ('extend', {'reference_videos': ['shot.mov'], 'reference_task_type': 'extend'})]
        with patch.object(happywan, '_probe', return_value=2), \
                patch.object(happywan, 'credential', side_effect=AssertionError('offline only')):
            for mode, fields in cases:
                with self.subTest(mode=mode):
                    path.write_text(json.dumps({**self.config, **fields}))
                    valid = self.cli('validate', config_path=str(path))
                    self.assertEqual(valid['generation_mode'], mode)
                    self.assertEqual(valid['audio_reference_count'], int(mode == 'reference'))
                    self.assertEqual(valid['settings']['duration'], -1 if mode == 'edit' else 5)
                    self.assertNotIn('config', valid)
            for field, name in [('last_frame_path', 'close.jpg'), ('reference_audios', 'sound.wav')]:
                path.write_text(json.dumps({**self.config, field: [name] if field == 'reference_audios' else name}))
                request = {'config_path': 'inputs/scene.json'}
                config, first = tool.generate_input(request, self.root)
                expected = str(folder / name)
                self.assertEqual(config[field], [expected] if field == 'reference_audios' else expected)
                (folder / name).write_bytes(b'revised')
                self.assertNotEqual(tool.generate_input(request, self.root)[1], first)
        self.http.assert_not_called()

    def test_preflight_errors_leave_no_task_and_never_dispatch(self):
        with patch.dict('os.environ', {'DASHSCOPE_API_KEY': ''}):
            error = self.cli('generate', ok=False, **self.start)
            self.assertTrue(error['before_submit'])
            self.assertIn('DASHSCOPE_API_KEY', error['error'])
            error = self.cli('submit', ok=False, config=self.config, output_dir=str(self.output))
            self.assertTrue(error['before_submit'])
        for fields in ({'resolution': '4K', 'model': 'happywan'}, {'reference_task_type': 'edit'},
                       {'last_frame_path': 'missing.jpg'}, {'reference_audios': ['missing.wav']},
                       {'duration': 0}, {'return_last_frame': True}, {'api_key': self.key}):
            error = self.cli('generate', ok=False, **{**self.start, 'config': {**self.config, **fields}})
            self.assertTrue(error['before_submit'])
            error = self.cli('submit', ok=False, config={**self.config, **fields}, output_dir=str(self.output))
            self.assertTrue(error['before_submit'])
        self.cli('validate', ok=False, config={'model': 'HappyWan', 'prompt': 'test'})
        self.http.assert_not_called()
        self.http.side_effect = [self.response({'output': {'quotas': []}})]
        self.assertTrue(self.cli('generate', ok=False, **self.start)['before_submit'])
        for filename in ('task.json', 'generate.json'):
            self.assertFalse((self.output / filename).exists())

    def test_ambiguous_post_and_lost_receipt_never_submit_twice(self):
        self.http.side_effect = [self.workspace_response(), TimeoutError(self.key + self.signed_url)]
        self.assertNotIn('before_submit', self.cli('generate', ok=False, **self.start))
        state = self.output / 'task.json'
        self.assertEqual(json.loads(state.read_text())['status'], 'submission_not_confirmed')
        self.assertNotIn(self.key, state.read_text())
        self.assertNotIn(self.signed_url, state.read_text())
        self.cli('generate', ok=False, **self.start)
        self.cli('submit', ok=False, config=self.config, output_dir=str(self.output))
        state.unlink()
        self.cli('generate', ok=False, **self.start)
        self.assertEqual([call.args[0].get_method() for call in self.http.call_args_list], ['GET', 'POST'])

    def test_submit_status_wait_download_and_pinned_workspace(self):
        body = b'fake MP4'
        self.http.side_effect = [self.workspace_response(), self.task_response('PENDING'),
                                 self.task_response('RUNNING'), self.task_response('RUNNING'),
                                 self.task_response('SUCCEEDED', video_url=self.signed_url),
                                 self.task_response('SUCCEEDED', video_url=self.signed_url), self.response(body)]
        args = {'output_dir': str(self.output)}
        submitted = self.cli('submit', config=self.config, **args)
        self.assertEqual(submitted['task_id'], self.job)
        self.cli('submit', ok=False, config=self.config, **args)
        self.cli('status', ok=False, task_id='some-other-task', **args)
        self.assertEqual(self.cli('status', **args)['status'], 'running')
        self.assertTrue(self.cli('wait', timeout_seconds=0, **args)['timed_out'])
        with patch.object(tool, 'probe_video', return_value={'duration': 2}):
            result = self.cli('download', **args)
        self.assertEqual(Path(result['path']).read_bytes(), body)
        self.assertEqual(result['usage'], {'duration': 2})
        state = json.loads((self.output / 'task.json').read_text())
        self.assertEqual((state['provider'], state['model'], state['workspace_id'], state['id']),
                         ('bailian', self.config['model'], self.workspace, self.job))
        self.assertEqual(state['usage'], {'duration': 2})
        calls = [call.args[0] for call in self.http.call_args_list]
        self.assertEqual(sum(req.get_method() == 'POST' for req in calls), 1)
        self.assertTrue(all(req.full_url.endswith('/tasks/' + self.job) and req.host.startswith(self.workspace + '.')
                            for req in calls[2:-1]))
        self.assertIsNone(calls[-1].get_header('Authorization'))
        for path in self.output.glob('*.json'):
            self.assertNotIn(self.key, path.read_text())
            self.assertNotIn(self.signed_url, path.read_text())

    def test_generation_terminal_failure_and_corrupt_receipt_never_cross_providers(self):
        self.http.side_effect = [self.workspace_response(), self.task_response('PENDING'),
                                 self.task_response('FAILED', code='InvalidParameter', message=self.key)]
        result = self.cli('generate', **self.start)
        self.assertEqual(result['status'], 'failed')
        self.assertIn('InvalidParameter', result['error'])
        path = self.output / 'task.json'
        state = json.loads(path.read_text())
        for key in ('model', 'provider', 'workspace_id'):
            path.write_text(json.dumps({k: v for k, v in state.items() if k != key}))
            self.assertEqual(self.cli('generate', ok=False, **self.resume)['resume_code'], 'video_receipt_invalid')
        path.unlink()
        self.assertEqual(self.cli('status', ok=False, task_id=self.job, output_dir=str(self.output))['resume_code'],
                         'video_receipt_invalid')
        self.assertEqual(self.http.call_count, 3)

    def test_default_timeout_for_submission_and_resume(self):
        self.http.side_effect = [self.workspace_response(), self.task_response('PENDING'),
                                 self.task_response('RUNNING'), self.task_response('RUNNING'),
                                 self.task_response('RUNNING'), self.task_response('RUNNING')]
        for args in ({'config': self.config}, {'task_id': self.job}):
            with patch.object(tool.time, 'monotonic', side_effect=[0, 3597, 3600]), \
                    patch.object(tool.time, 'sleep') as sleep:
                result = self.cli('generate', output_dir=str(self.output), **args)
                sleep.assert_called_once_with(3)
                self.assertTrue(result['timed_out'])

    def test_mismatched_remote_receipt_stops_automatic_polling(self):
        self.http.side_effect = [self.workspace_response(), self.task_response('PENDING'),
                                 self.task_response('RUNNING', task_id='other-task')]
        failed = self.cli('generate', ok=False, **self.start)
        self.assertEqual(failed['resume_code'], 'happywan_invalid_response')
        self.assertEqual(json.loads((self.output / 'task.json').read_text())['id'], self.job)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_generate_recovers_poll_and_download_then_replays_offline(self):
        source = self.root / 'source.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x240:r=24',
                        '-t', '2', '-c:v', 'libx264', str(source)], check=True)
        def done():
            return self.task_response('SUCCEEDED', video_url=self.signed_url)
        self.http.side_effect = [self.workspace_response(), self.task_response('PENDING'), TimeoutError(),
                                 done(), done(), TimeoutError(), done(), done(), self.response(source.read_bytes())]
        self.assertEqual(self.cli('generate', **self.start)['phase'], 'polling')
        self.assertEqual(self.cli('generate', **self.resume)['phase'], 'downloading')
        result = self.cli('generate', **self.resume)
        self.assertEqual((result['status'], result['task_id'], result['metadata']['duration']),
                         ('succeeded', self.job, 2))
        self.assertEqual(result['sha256'], tool.digest_file(source))
        self.assertEqual(result['usage'], {'duration': 2})
        with patch.dict('os.environ', {'DASHSCOPE_API_KEY': ''}):
            self.assertEqual(self.cli('generate', **self.start), result)
            self.assertEqual(self.cli('generate', **self.resume), result)
        self.assertEqual(sum(call.args[0].get_method() == 'POST' for call in self.http.call_args_list), 1)


if __name__ == '__main__':
    unittest.main()
