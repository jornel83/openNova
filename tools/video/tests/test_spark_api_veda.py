"""Offline Veda client tests with synthetic HTTPS replies and temporary media."""
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

from tools import spark_api
from tools.video import spark_h3, spark_veda, tool


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Reply(BytesIO):
    def __init__(self, value, status=200, headers=None):
        super().__init__(value if isinstance(value, bytes) else json.dumps(value).encode())
        self.status = status
        self.getheader = (headers or {}).get


class VedaApiTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.output = self.root / 'out'
        self.state = self.output / 'task.json'
        self.auth = dict(endpoint='https://gpu.example.ts.net:9443', instanceId='1' * 32,
                         userId='test', token='a' * 64)
        self.capabilities = dict(instanceId=self.auth['instanceId'], userId='test', version=1,
                                 models=[spark_veda.MODEL], vedaMemoryGiB=64)
        self.config = dict(model=spark_veda.MODEL, prompt='风吹过树梢 ', seed=0, duration=4)
        self.frame = b'\xff\xd8\xff' + b'x' * (spark_api.PART_BYTES + 42)
        (self.root / 'input.jpg').write_bytes(self.frame)
        self.part = b''
        self.requests, self.jobs, self.ranges = [], [], []
        self.missing = self.lose_put = self.lose_part = self.lose_download = self.bad_prefix = False
        self.enterContext(patch.dict(os.environ, OPENNOVA_SPARK_API_FD='3', OPENNOVA_SPARK_API_ONLY='1',
                                     OPENNOVA_SPARK_BRIDGE='1', OPENNOVA_VEDA_MEMORY_GIB='80'))
        self.enterContext(patch.object(spark_h3, 'host', side_effect=AssertionError('SSH fallback')))
        self.enterContext(patch.object(tool, 'credential', side_effect=AssertionError('Ark fallback')))
        self.enterContext(patch.object(tool.happywan, 'credential', side_effect=AssertionError('Bailian fallback')))
        self.fd = self.enterContext(patch.object(spark_api.Client, 'from_fd',
                                                 side_effect=lambda: spark_api.Client(self.auth)))
        self.enterContext(patch.object(spark_api.http.client, 'HTTPSConnection', side_effect=self.connect))

    def connect(self, host, port, timeout):
        self.assertEqual((host, port), ('gpu.example.ts.net', getattr(self, 'port', 9443)))
        def request(method, path, body, headers):
            self.assertEqual(headers['Authorization'], 'Bearer ' + self.auth['token'])
            self.requests.append((method, path))
            self.response = self.dispatch(method, path, body, headers)
        return SimpleNamespace(request=request, getresponse=lambda: self.response, close=lambda: None)

    def dispatch(self, method, path, body, headers):
        if path == '/v1/capabilities':
            return Reply(self.capabilities)
        if path.startswith('/v1/uploads/'):
            self.assertEqual(path.split('/')[3], digest(self.frame))
            if method == 'GET':
                if not self.part:
                    return Reply({}, 404)
                return Reply(dict(offset=len(self.part), complete=self.part == self.frame,
                                  prefix='0' * 64 if self.bad_prefix else digest(self.part)))
            self.assertEqual(self.saved()['error_code'], 'spark_upload_interrupted')
            self.assertEqual(headers['X-Part-Sha256'], digest(body))
            self.assertEqual(int(headers['X-Total-Bytes']), len(self.frame))
            self.assertEqual(int(path.split('/')[-1]), len(self.part) // spark_api.PART_BYTES)
            self.part += body
            if self.lose_part:
                self.lose_part = False
                raise ConnectionResetError
            return Reply(dict(offset=len(self.part), complete=self.part == self.frame))
        if method == 'PUT':
            task_id = self.saved()['id']
            self.assertEqual(path, '/v1/jobs/' + task_id)
            self.assertEqual(self.saved()['error_code'], 'spark_submit_unconfirmed')
            self.assertEqual(self.journal()['task_id'], task_id)
            job = json.loads(body)
            self.jobs.append(job)
            refs = [digest(self.frame)] if self.part else []
            extra = {'ratio': '16:9'} if self.config.get('ratio') == '16:9' else {}
            self.assertEqual(job, dict(model=spark_veda.MODEL, prompt=self.config['prompt'],
                                       seconds=4, seed=0, references=refs, **extra))
            self.remote = dict(id=task_id, status='queued', memory_limit_gib=64, seconds=4, seed=0,
                               promptSha256=digest(job['prompt'].encode()), **extra)
            if refs:
                self.remote['first_frame_sha256'] = refs[0]
            if self.lose_put:
                self.lose_put = False
                raise ConnectionResetError
            return Reply(self.remote, 202)
        base = '/v1/jobs/' + self.saved()['id']
        if path == base:
            return Reply({}, 404) if self.missing else Reply(self.remote)
        self.assertEqual(path, base + '/outputs/0')
        start = int(headers.get('Range', 'bytes=0-')[6:-1])
        self.ranges.append(start)
        size = len(self.video)
        values = {'Content-Length': str(size - start)}
        if start:
            values['Content-Range'] = f'bytes {start}-{size-1}/{size}'
        data = self.video[start:]
        if self.lose_download:
            self.lose_download = False
            data = data[:512]
        return Reply(data, 206 if start else 200, values)

    def saved(self):
        return json.loads(self.state.read_text())

    def journal(self):
        return json.loads((self.output / 'generate.json').read_text())

    def call(self, *, follow=False):
        ref = dict(task_id=self.saved()['id']) if follow else dict(config=self.config)
        return tool.run(dict(action='generate', output_dir='out', timeout_seconds=0, **ref), self.root)

    def resume(self):
        with patch.dict(os.environ, OPENNOVA_VEDA_RESUME_UPLOAD=self.saved()['id'],
                        OPENNOVA_VEDA_RESUME_FRAME_SHA256=digest(self.frame),
                        OPENNOVA_VEDA_RESUME_CONFIG_SHA256=digest((self.output / 'config.json').read_bytes())):
            return self.call(follow=True)

    def complete(self, video):
        self.video = video
        self.remote.update(status='completed', sha256=digest(video), bytes=len(video),
                           request_id=str(uuid.UUID(self.remote['id'][5:])), image_id='sha256:' + '1' * 64,
                           inference_time_s=10.25, memory_peak_bytes=100,
                           veda_runs=[dict(evaluations=4, calls={'sparse': 200}, backends=['triton-int8'], failed=False)])

    def interrupt(self):
        self.config['first_frame_path'] = 'input.jpg'
        self.lose_part = True
        first = self.call()
        self.assertEqual(first['error_code'], 'spark_upload_interrupted')
        self.assertEqual(first['phase'], 'uploading')
        self.assertEqual(len(self.part), spark_api.PART_BYTES)
        self.assertEqual(self.journal()['task_id'], self.saved()['id'])
        return first['task_id']

    def use_gateway(self):
        self.port = 8443
        self.auth.update(endpoint='https://gpu.example.ts.net:8443', userId='guest_' + '4' * 32)
        self.capabilities.update(userId=self.auth['userId'], role='guest')

    def test_funnel_uses_guest_identity_for_upload_resume_and_original_video(self):
        self.use_gateway()
        task = self.interrupt()
        self.assertEqual(self.resume()['status'], 'submitted')
        self.assertEqual(self.saved()['sparkApi'], spark_api.Client(self.auth).binding)
        self.assertEqual(self.saved()['id'], task)
        self.assertEqual(self.call(follow=True)['status'], 'queued')
        self.assertEqual(len(self.jobs), 1)

    def test_funnel_video_limit_is_a_definite_refusal(self):
        self.use_gateway()
        dispatch = self.dispatch
        self.dispatch = lambda method, *args: (Reply({'error': 'quota_video_daily'}, 429) if method == 'PUT'
                                               else dispatch(method, *args))
        self.assertEqual(self.call()['error_code'], 'spark_api_quota_video_daily')
        self.assertTrue(self.saved()['not_accepted'])

    def test_guest_without_video_permission_stops_before_frame_upload(self):
        self.use_gateway()
        self.capabilities['models'] = ['minimax-h3-image', 'ace-music-v1-flash']
        self.config['first_frame_path'] = 'input.jpg'
        self.assertEqual(self.call()['error_code'], 'spark_api_video_not_granted')
        self.assertTrue(self.saved()['not_accepted'])
        self.assertEqual(self.requests, [('GET', '/v1/capabilities')])

    def test_private_guest_requires_authenticated_guest_role(self):
        self.auth['userId'] = 'guest_' + '2' * 32
        self.capabilities['userId'] = self.auth['userId']
        self.assertEqual(self.call()['error_code'], 'spark_api_identity_changed')
        self.assertEqual(self.requests, [('GET', '/v1/capabilities')])

    def test_revoked_video_grant_after_upload_stops_submission(self):
        self.config['first_frame_path'] = 'input.jpg'
        upload = spark_api.Client.upload

        def revoke(*args, **kwargs):
            upload(*args, **kwargs)
            self.capabilities['models'] = ['minimax-h3-image']

        with patch.object(spark_api.Client, 'upload', revoke):
            self.assertEqual(self.call()['error_code'], 'spark_api_video_not_granted')
        self.assertFalse(self.jobs)

    def test_restore_original_video_grant_only_queries_matching_job(self):
        self.use_gateway()
        self.assertEqual(self.call()['status'], 'queued')
        original = self.saved()['id']
        self.capabilities['models'] = []
        self.assertEqual(self.call(follow=True)['error_code'], 'spark_api_video_not_granted')
        self.capabilities['models'] = [spark_veda.MODEL]
        self.assertEqual(self.call(follow=True)['status'], 'queued')
        self.assertEqual(self.saved()['id'], original)
        self.assertEqual(len(self.jobs), 1)

    def test_landscape_without_capability_stops_before_first_upload(self):
        self.config.update(ratio='16:9', first_frame_path='input.jpg')
        failed = self.call()
        self.assertEqual(failed['error_code'], 'spark_api_landscape_unsupported')
        self.assertTrue(self.saved()['not_accepted'])
        self.assertEqual(self.requests, [('GET', '/v1/capabilities')])

    def test_landscape_resume_binds_ratio_and_rejects_portrait_receipt(self):
        self.capabilities['vedaRatios'] = ['9:16', '16:9']
        self.config['ratio'] = '16:9'
        original = self.interrupt()
        saved = self.saved()
        self.assertEqual(saved['ratio'], '16:9')
        self.state.write_text(json.dumps(dict(saved, ratio='9:16')))
        with self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.assertFalse(self.jobs)
        self.state.write_text(json.dumps(saved))
        self.assertEqual(self.resume()['status'], 'submitted')
        self.assertEqual(self.saved()['id'], original)
        self.assertEqual(self.jobs[0]['ratio'], '16:9')
        # Existing receipts remain readable if a service stops advertising new landscape jobs.
        del self.capabilities['vedaRatios']
        del self.remote['ratio']
        self.assertEqual(self.call(follow=True)['error_code'], 'spark_api_invalid_response')
        self.remote['ratio'] = '16:9'
        self.assertEqual(self.call(follow=True)['status'], 'queued')
        self.assertEqual(len(self.jobs), 1)

    def test_landscape_rejects_wrong_video_dimensions_even_with_correct_hash(self):
        self.capabilities['vedaRatios'] = ['9:16', '16:9']
        self.config['ratio'] = '16:9'
        self.assertEqual(self.call()['status'], 'queued')
        self.complete(b'test')
        with patch.object(tool, 'probe_video', return_value=dict(width=576, height=1024, duration=4, fps=24)):
            with self.assertRaisesRegex(tool.VideoRecoveryError, 'Unexpected Veda'):
                self.call(follow=True)
        self.assertFalse((self.output / 'video.mp4').exists())
        self.assertEqual(len(self.jobs), 1)

    def test_partial_upload_waits_for_explicit_resume_and_survives_lost_put(self):
        task_id = self.interrupt()
        calls = len(self.requests)
        self.assertEqual(self.call(follow=True)['phase'], 'uploading')
        self.assertEqual(self.call()['error_code'], 'spark_upload_interrupted')
        self.assertEqual(len(self.requests), calls)
        self.assertNotIn('host', self.saved())
        self.assertEqual(self.saved()['sparkApi'], spark_api.Client(self.auth).binding)
        self.lose_put = True
        resumed = self.resume()
        self.assertEqual(resumed['error_code'], 'spark_submit_unconfirmed')
        self.assertEqual(resumed['phase'], 'polling')
        self.assertEqual(self.part, self.frame)
        with self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.missing = True
        self.assertEqual(self.call(follow=True)['error_code'], 'spark_submit_unconfirmed')
        self.missing = False
        self.assertEqual(self.call(follow=True)['status'], 'queued')
        self.assertEqual(self.saved()['id'], task_id)
        self.assertEqual(self.saved()['first_frame_sha256'], digest(self.frame))
        self.assertEqual(len(self.jobs), 1)
        self.assertEqual(sum(m == 'PUT' for m, _ in self.requests), 3)

    def test_verify_and_stage_cannot_submit(self):
        task_id = self.interrupt()
        expected = dict(frame_sha256=digest(self.frame),
                        config_sha256=digest((self.output / 'config.json').read_bytes()))
        saved = self.state.read_bytes()
        calls = len(self.requests)
        with patch.dict(os.environ):
            del os.environ['OPENNOVA_SPARK_API_FD']
            self.assertEqual(tool.verify_veda_upload(self.output, task_id, **expected)['status'], 'verified')
        self.assertEqual(calls, len(self.requests))
        self.assertEqual(tool.stage_veda_upload(self.output, task_id, **expected)['status'], 'staged')
        self.assertEqual(self.state.read_bytes(), saved)
        self.assertEqual(self.part, self.frame)
        self.assertFalse(self.jobs)
        self.assertEqual(self.resume()['status'], 'submitted')
        self.assertEqual(len(self.jobs), 1)

    def test_conflicting_prefix_and_edited_local_frame_do_not_dispatch(self):
        self.interrupt()
        self.bad_prefix = True
        with self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.bad_prefix = False
        calls = len(self.requests)
        (self.root / 'input.jpg').write_bytes(self.frame + b'!')
        with self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.assertEqual(calls, len(self.requests))
        self.assertFalse(self.jobs)

    def test_bound_identity_fails_closed_without_ssh_or_cloud(self):
        self.assertEqual(self.call()['status'], 'queued')
        self.assertEqual(self.fd.call_count, 1)
        self.assertEqual(self.saved()['memory_limit_gib'], 64)
        original, calls = self.state.read_bytes(), len(self.requests)
        with patch.dict(os.environ):
            del os.environ['OPENNOVA_SPARK_API_FD']
            with self.assertRaisesRegex(tool.SparkError, 'spark_api_disconnected'):
                self.call(follow=True)
            self.state.write_text(json.dumps(dict(provider=spark_veda.MODEL, id=self.saved()['id'], host='fake')))
            with self.assertRaisesRegex(tool.SparkError, 'spark_api_invalid_job'):
                self.call(follow=True)
            self.state.write_bytes(original)
        for key, value in (('endpoint', 'https://other.example.ts.net:9443'), ('instanceId', '9' * 32), ('userId', 'new')):
            with patch.dict(self.auth, {key: value}), self.assertRaisesRegex(tool.SparkError, 'spark_api_identity_changed'):
                self.call(follow=True)
        self.assertEqual(len(self.requests), calls)
        self.capabilities['userId'] = 'bad'
        self.assertEqual(self.call(follow=True)['error_code'], 'spark_api_identity_changed')
        self.assertEqual(self.state.read_bytes(), original)
        self.assertEqual(len(self.jobs), 1)

    def test_forbidden_overrides_and_memory_contract(self):
        for key in ('host', 'token', 'endpoint', 'memory_limit_gib', 'workflow', 'transport', 'references'):
            with self.subTest(key=key), patch.dict(self.config, {key: 'bad'}), self.assertRaises(tool.VideoPreflightError):
                self.call()
        with patch.dict(self.config, model=spark_h3.MODEL), self.assertRaises(tool.VideoPreflightError):
            self.call()
        self.assertFalse(self.requests)
        self.capabilities['vedaMemoryGiB'] = 80
        failed = self.call()
        self.assertEqual(failed['error_code'], 'spark_upload_memory_changed')
        self.assertTrue(self.saved()['not_accepted'])
        self.assertFalse(self.jobs)

    def test_admission_quota_is_not_an_unconfirmed_dispatch(self):
        dispatch = self.dispatch
        self.dispatch = lambda method, *args: (Reply({'error': 'queue_full'}, 429) if method == 'PUT'
                                                 else dispatch(method, *args))
        result = self.call()
        self.assertEqual(result['error_code'], 'spark_api_queue_full')
        self.assertEqual(result['status'], 'failed')
        self.assertIs(self.saved()['not_accepted'], True)
        self.assertEqual(sum(m == 'PUT' for m, _ in self.requests), 1)

    def test_lost_text_put_and_manual_review_never_resubmit(self):
        self.lose_put = True
        first = self.call()
        self.assertEqual(first['error_code'], 'spark_submit_unconfirmed')
        self.missing = True
        self.assertEqual(self.call()['error_code'], 'spark_submit_unconfirmed')
        self.missing = False
        self.remote.update(status='in_progress', phase='manual_check')
        self.assertEqual(self.call(follow=True)['error_code'], 'spark_submit_unconfirmed')
        self.remote.update(status='cancelled', phase='cancelled')
        self.assertEqual(self.call(follow=True)['status'], 'cancelled')
        self.assertEqual(len(self.jobs), 1)

    def test_crash_after_dispatch_recovers_by_id_without_upload_permission(self):
        self.interrupt()
        send = spark_api.Client.submit
        def crash(*args):
            send(*args)
            raise SystemExit
        with patch.object(spark_api.Client, 'submit', crash), self.assertRaises(SystemExit):
            self.resume()
        self.assertEqual(self.saved()['error_code'], 'spark_submit_unconfirmed')
        with self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.remote['status'] = 'in_progress'
        self.assertEqual(self.call(follow=True)['status'], 'running')
        self.assertEqual(len(self.jobs), 1)

    def test_instance_changed_during_upload_never_dispatches(self):
        self.config['first_frame_path'] = 'input.jpg'
        upload = spark_api.Client.upload
        def change(*args, **kwargs):
            upload(*args, **kwargs)
            self.capabilities['instanceId'] = '9' * 32
        with patch.object(spark_api.Client, 'upload', change):
            self.assertEqual(self.call()['error_code'], 'spark_api_identity_changed')
        self.assertFalse(self.jobs)

    def test_missing_fd_before_submit_leaves_no_false_receipt(self):
        del os.environ['OPENNOVA_SPARK_API_FD']
        with self.assertRaisesRegex(tool.SparkError, 'spark_api_disconnected'):
            self.call()
        self.assertFalse(self.state.exists())
        self.assertFalse((self.output / 'generate.json').exists())
        self.assertFalse(self.requests)

    def test_oom_evidence_and_private_error_redaction(self):
        self.call()
        self.remote.update(status='failed', error=self.auth['token'], error_code='spark_veda_oom', exit_code=137,
                           oom_killed=True, oom_source='docker_events', memory_peak_bytes=63 * 1024**3)
        result = self.call(follow=True)
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['error_code'], 'spark_veda_oom')
        self.assertEqual(result['oom_source'], 'docker_events')
        self.assertEqual(result['memory_peak_bytes'], 63 * 1024**3)
        self.assertNotIn(self.auth['token'], json.dumps(result) + self.state.read_text())
        self.assertNotIn(self.auth['endpoint'], json.dumps(result))
        self.assertEqual(len(self.jobs), 1)

    def test_wrong_receipt_or_digest_cannot_publish(self):
        self.call()
        self.complete(b'not an mp4')
        for key, value in (('seed', 1), ('id', 'other'), ('promptSha256', 'bad'), ('request_id', 'bad'),
                           ('bytes', 513 * 1024**2), ('first_frame_sha256', digest(self.frame))):
            with self.subTest(key=key), patch.dict(self.remote, {key: value}):
                self.assertEqual(self.call(follow=True)['error_code'], 'spark_api_invalid_response')
        self.assertFalse(self.ranges)
        self.remote['sha256'] = digest(b'wrong')
        self.assertEqual(self.call(follow=True)['error_code'], 'spark_api_invalid_response')
        self.assertFalse((self.output / 'video.mp4').exists())
        self.assertFalse(list(self.output.glob('*.part')))
        self.assertEqual(len(self.jobs), 1)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_download_uses_range_and_crops_107_frames_to_96_once(self):
        self.check_delivery(576, 1024)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_landscape_range_download_trim_and_replay(self):
        self.capabilities['vedaRatios'] = ['9:16', '16:9']
        self.config['ratio'] = '16:9'
        self.check_delivery(1024, 576)

    def check_delivery(self, width, height):
        self.call()
        source = self.root / 'fixture.mp4'
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', f'color=s={width}x{height}:r=24',
                        '-frames:v', '107', '-c:v', 'libx264', '-preset', 'ultrafast', str(source)], check=True)
        self.complete(source.read_bytes())
        self.lose_download = True
        self.assertEqual(self.call(follow=True)['phase'], 'downloading')
        self.assertFalse((self.output / 'video.mp4').exists())
        self.assertEqual(self.saved()['veda_runs'][0]['calls']['sparse'], 200)
        delivered = self.call(follow=True)
        self.assertEqual(self.ranges, [0, 512])
        self.assertEqual(delivered['status'], 'succeeded')
        self.assertEqual(delivered['metadata']['duration'], 4)
        metadata = tool.probe_video(Path(delivered['path']), expected_frames=96)
        self.assertEqual((metadata['width'], metadata['height'], metadata['fps']), (width, height, 24))
        calls = len(self.requests)
        self.assertEqual(self.call(), delivered)
        with patch.dict(os.environ):
            del os.environ['OPENNOVA_SPARK_API_FD']
            self.assertEqual(self.call(follow=True), delivered)
        self.assertEqual(calls, len(self.requests))
        raw = tool.run(dict(action='download', output_dir='out', filename='raw.mp4'), self.root)
        self.assertEqual(Path(raw['path']).read_bytes(), self.video)
        self.assertNotIn('sparkApi', raw['task'])
        self.assertEqual(len(self.jobs), 1)

    def test_standalone_isolated_cli_rejects_invalid_fd(self):
        request = dict(action='generate', config=self.config, output_dir='out')
        proc = subprocess.run([sys.executable, '-I', '-B', tool.__file__, '--request', '-'], cwd=self.root,
                              input=json.dumps(request), capture_output=True, text=True,
                              env=dict(os.environ, OPENNOVA_SPARK_API_FD='4'))
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(json.loads(proc.stdout)['error_code'], 'spark_api_unavailable')
        self.assertFalse(self.state.exists())


if __name__ == '__main__':
    unittest.main()
