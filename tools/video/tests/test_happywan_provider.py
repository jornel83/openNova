import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from tools.video import happywan as wan


OPEN = wan._open
KEY = 'mock-dashscope-key'
WS = 'ws-' + 'a' * 16
BASE = f'https://{WS}.cn-beijing.maas.aliyuncs.com/api/v1'
OSS = 'https://dashscope-file-test.oss-cn-beijing.aliyuncs.com'
SIGNED = 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/test.mp4?Signature=private'
POLICY = {'upload_host': OSS, 'upload_dir': 'dashscope-instant/mock/2026-01-01/test',
          'oss_access_key_id': 'temporary-id', 'signature': 'temporary-signature', 'policy': 'temporary-policy',
          'x_oss_object_acl': 'private', 'x_oss_forbid_overwrite': 'true'}


def response(data, status=200):
    body = data if isinstance(data, bytes) else json.dumps(data).encode()
    result = io.BytesIO(body)
    result.status = status
    result.headers = {'Content-Length': str(len(body))}
    return result


def task(state, **extra):
    return {'request_id': 'request-1', 'output': {'task_id': 'job-1', 'task_status': state, **extra}}


class HappyWanProviderTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for name in ('start.jpg', 'end.png', 'person.webp', 'dance.mp4', 'music.wav'):
            (self.root / name).write_bytes(('content-' + name).encode())
        network = patch.object(wan, '_open', side_effect=AssertionError('Unexpected network access'))
        self.http = network.start()
        self.addCleanup(network.stop)

    def prepare(self, **fields):
        config = {'model': 'happywan', 'prompt': '向前走', **fields}
        with patch.object(wan, '_probe', side_effect=lambda path, kind: 0 if kind == 'image' else 5):
            return wan.prepare(config, self.root)

    def test_offline_modes_and_reference_constraints(self):
        for mode, fields in [
                ('text', {}), ('first_frame', {'first_frame_path': 'start.jpg'}),
                ('last_frame', {'last_frame_path': 'end.png'}),
                ('first_last_frame', {'first_frame_path': 'start.jpg', 'last_frame_path': 'end.png'}),
                ('reference', {'reference_audios': ['music.wav']}),
                ('reference', {'reference_images': ['start.jpg'] * 50, 'reference_videos': ['dance.mp4'] * 9,
                               'reference_audios': ['music.wav'] * 9}),
                ('extend', {'reference_task_type': 'extend', 'reference_videos': ['dance.mp4']})]:
            with self.subTest(mode=mode):
                prepared = self.prepare(**fields)
                self.assertEqual(prepared['generation_mode'], mode)
                self.assertFalse(prepared['settings']['watermark'])
                self.assertEqual(prepared['settings']['duration'], 5)
        self.assertEqual(self.prepare(model='happywan-prime', resolution='4k', dynamic_range='hdr', ratio='DCI',
                                      duration=45)['settings']['resolution'], '4K')
        self.http.assert_not_called()

    def test_invalid_configs_stop_before_any_upload(self):
        for change in [
                {'model': 'happywan-prime-us'}, {'api_key': KEY}, {'seed': 5}, {'prompt': ''},
                {'prompt': 'x' * 25001}, {'prompt': SIGNED}, {'prompt': 'data:audio/wav;base64,c2VjcmV0'},
                {'duration': 46}, {'duration': True}, {'duration': 1}, {'watermark': 1}, {'generate_audio': 'yes'},
                {'resolution': '4K'}, {'ratio': 'DCI'}, {'dynamic_range': 'hdr'}, {'reference_task_type': 'edit'},
                {'reference_task_type': 'edit', 'reference_videos': ['dance.mp4'], 'duration': 3},
                {'reference_task_type': 'extend', 'reference_videos': ['dance.mp4'], 'ratio': '1:1'},
                {'reference_task_type': 'extend', 'reference_videos': ['dance.mp4'], 'reference_audios': ['music.wav']},
                {'first_frame_path': 'start.jpg', 'reference_images': ['start.jpg']},
                {'last_frame_path': 'end.png', 'reference_task_type': 'reference'},
                {'reference_audios': 'music.wav'}, {'reference_images': ['start.jpg'] * 51},
                {'reference_audios': ['music.wav'] * 10}, {'reference_videos': ['dance.mp4'] * 10},
                {'reference_videos': [SIGNED]}, {'first_frame_path': 'music.wav'}, {'last_frame_path': 'missing.jpg'}]:
            with self.subTest(fields=tuple(change)), self.assertRaises(ValueError):
                self.prepare(**change)
        self.http.assert_not_called()

    def test_ffprobe_restricts_protocol_and_checks_streams(self):
        video = {'codec_type': 'video', 'codec_name': 'h264', 'width': 720, 'height': 1280,
                 'avg_frame_rate': '30000/1001', 'duration': '5.25'}
        with patch.object(wan.subprocess, 'run') as probe:
            probe.return_value.stdout = json.dumps({'streams': [video]})
            self.assertEqual(wan._probe(self.root / 'dance.mp4', 'video'), 5.25)
            command = probe.call_args.args[0]
            self.assertEqual(command[command.index('-protocol_whitelist') + 1], 'file')
            for change in ({'width': 239}, {'height': 4097}, {'avg_frame_rate': '23/1'},
                           {'duration': '45.5'}, {'codec_name': 'vp9'}):
                probe.return_value.stdout = json.dumps({'streams': [{**video, **change}]})
                with self.subTest(change=change), self.assertRaises(ValueError):
                    wan._probe(self.root / 'dance.mp4', 'video')

    def test_credential_and_workspace_match_only_requested_model(self):
        with patch.dict('os.environ', {'DASHSCOPE_API_KEY': KEY}, clear=True):
            self.assertEqual(wan.credential(), KEY)
        with patch.dict('os.environ', {'ARK_API_KEY': KEY}, clear=True), self.assertRaises(wan.HappyWanError):
            wan.credential()
        self.http.side_effect = [response({'output': {'quotas': [
            {'model': 'happywan', 'workspace_id': 'llm-' + '1' * 16}, {'model': 'happywan-prime', 'workspace_id': WS}]}})]
        self.assertEqual(wan.workspace(KEY, 'happywan-prime'), WS)
        request = self.http.call_args.args[0]
        self.assertEqual(request.full_url, 'https://dashscope.aliyuncs.com/api/v1/models/limits?model=happywan-prime')
        self.assertEqual(request.get_header('Authorization'), 'Bearer ' + KEY)
        for quotas in ([], [{'model': 'happywan', 'workspace_id': 'ws-invalid.evil'}],
                       [{'model': 'happywan', 'workspace_id': v} for v in (WS, 'llm-' + '2' * 16)]):
            self.http.side_effect = [response({'output': {'quotas': quotas}})]
            with self.assertRaises(wan.HappyWanError) as caught:
                wan.workspace(KEY, 'happywan')
            self.assertTrue(caught.exception.before_dispatch)
        self.http.reset_mock()
        for ws, job in ((WS + '.invalid/', 'job'), ('user@' + WS, 'job'), (WS, '../jobs')):
            with self.assertRaises(wan.HappyWanError):
                wan.status(KEY, ws, job)
        self.http.assert_not_called()

    def test_edit_uses_private_oss_uploads_and_one_paid_post(self):
        prepared = self.prepare(model='happywan-prime', prompt='将视频1的单人替换为图1的人物，配音频1。',
                                reference_task_type='edit', reference_images=['person.webp'],
                                reference_videos=['dance.mp4'], reference_audios=['music.wav'], generate_audio=False)
        uploads, posts = [], []

        def service(request, timeout):
            if request.full_url == OSS:
                self.assertIsNone(request.get_header('Authorization'))
                raw = b''.join(request.data)
                self.assertEqual(len(raw), int(request.get_header('Content-length')))
                self.assertNotIn(KEY.encode(), raw)
                for field in ('OSSAccessKeyId', 'Signature', 'policy', 'x-oss-object-acl',
                              'x-oss-forbid-overwrite', 'key', 'success_action_status'):
                    self.assertLess(raw.index(f'name="{field}"'.encode()), raw.index(b'name="file"'))
                uploads.append(raw)
                return response(b'')
            self.assertEqual(request.get_header('Authorization'), 'Bearer ' + KEY)
            if request.get_method() == 'GET':
                self.assertEqual(request.full_url,
                                 'https://dashscope.aliyuncs.com/api/v1/uploads?action=getPolicy&model=happywan-prime')
                return response({'data': POLICY})
            self.assertEqual(request.full_url, BASE + '/services/aigc/video-generation/video-synthesis')
            for name in ('X-dashscope-async', 'X-dashscope-ossresourceresolve'):
                self.assertEqual(request.get_header(name), 'enable')
            posts.append(json.loads(request.data))
            return response(task('PENDING', message=KEY, video_url=SIGNED))

        self.http.side_effect = service
        receipt = wan.submit(KEY, WS, prepared)
        self.assertEqual((len(uploads), len(posts)), (3, 1))
        post = posts[0]
        self.assertEqual(post['model'], 'happywan-prime')
        self.assertEqual(post['parameters'], {'duration': -1, 'ratio': 'adaptive', 'dynamic_range': 'sdr',
                                               'reference_task_type': 'edit', 'resolution': '720P', 'audio': False,
                                               'watermark': False})
        media = post['input']['media']
        self.assertEqual([m['type'] for m in media], ['reference_video', 'reference_image', 'reference_audio'])
        for item, upload in zip(media, uploads):
            self.assertTrue(item['url'].startswith('oss://dashscope-instant/'))
            self.assertIn(item['url'][6:].encode(), upload)
        self.assertEqual(receipt['id'], 'job-1')
        self.assertEqual(receipt['workspace_id'], WS)
        for secret in (KEY, SIGNED, 'oss://', 'temporary-policy', 'temporary-signature', 'temporary-id'):
            self.assertNotIn(secret, json.dumps([receipt, prepared]))

    def test_bad_storage_host_and_upload_failure_prevent_generation(self):
        prepared = self.prepare(first_frame_path='start.jpg')
        for host in (OSS + '.evil', OSS.replace('https:', 'http:'), OSS + '@example.org'):
            self.http.side_effect = [response({'data': {**POLICY, 'upload_host': host}})]
            with self.assertRaises(wan.HappyWanError) as caught:
                wan.submit(KEY, WS, prepared)
            self.assertTrue(caught.exception.before_dispatch)
        self.http.side_effect = [response({'data': POLICY}), TimeoutError(SIGNED)]
        with self.assertRaises(wan.HappyWanError) as caught:
            wan.submit(KEY, WS, prepared)
        self.assertTrue(caught.exception.before_dispatch)
        self.assertNotIn(SIGNED, str(caught.exception))

    def test_real_opener_rejects_redirect_before_forwarding_authorization(self):
        reply = response({'message': KEY}, status=302)
        reply.headers['location'] = 'https://example.org/redirect'
        reply.code, reply.msg = 302, 'Moved'
        reply.info = lambda: reply.headers
        with patch.object(wan, '_open', OPEN), patch('socket.create_connection', side_effect=AssertionError), \
                patch('urllib.request.HTTPSHandler.https_open', return_value=reply) as send, \
                self.assertRaises(wan.HappyWanError) as caught:
            wan.workspace(KEY, 'happywan')
        self.assertEqual(send.call_count, 1)
        self.assertTrue(caught.exception.before_dispatch)
        self.assertNotIn(KEY, str(caught.exception))

    def test_ambiguous_post_never_retried_and_known_id_preserved(self):
        prepared = self.prepare()
        for failure in (TimeoutError(KEY), response(b'<html>'), response({'output': {'task_id': KEY}}),
                        HTTPError(SIGNED, 502, KEY, {}, response({'message': KEY + SIGNED}))):
            self.http.reset_mock()
            self.http.side_effect = [failure]
            with self.assertRaises(wan.HappyWanError) as caught:
                wan.submit(KEY, WS, prepared)
            self.assertFalse(caught.exception.retryable or caught.exception.before_dispatch)
            self.assertNotIn(KEY, str(caught.exception))
            self.assertNotIn(SIGNED, str(caught.exception))
            self.assertEqual(self.http.call_count, 1)
            self.assertNotIn('media', json.loads(self.http.call_args.args[0].data)['input'])
        self.http.side_effect = [HTTPError(SIGNED, 500, KEY, {}, response(task('PENDING')))]
        self.assertEqual(wan.submit(KEY, WS, prepared)['id'], 'job-1')

    def test_status_whitelists_usage_and_rejects_mismatched_task(self):
        usage = {'input_video_duration': 5, 'output_video_duration': 4.9, 'duration': 9.9, 'fps': 24, 'SR': 720,
                 'video_count': 1, 'ratio': '1259:540', 'dynamic_range': 'sdr'}
        for state, normalized in [('PENDING', 'queued'), ('RUNNING', 'running'), ('SUCCEEDED', 'succeeded'),
                                  ('FAILED', 'failed'), ('CANCELED', 'cancelled'), ('UNKNOWN', 'expired')]:
            value = task(state, video_url=SIGNED, orig_prompt=KEY, message=KEY, code='BadInput')
            value['usage'] = {**usage, 'other': SIGNED}
            self.http.side_effect = [response(value)]
            receipt = wan.status(KEY, WS, 'job-1')
            self.assertEqual(self.http.call_args.args[0].full_url, BASE + '/tasks/job-1')
            self.assertEqual(receipt['status'], normalized)
            self.assertEqual(receipt['usage'], usage)
            self.assertNotIn(SIGNED, json.dumps(receipt))
            self.assertNotIn(KEY, json.dumps(receipt))
        self.http.side_effect = [response(task('SUCCEEDED'))]
        with self.assertRaises(wan.HappyWanError):
            wan.status(KEY, WS, 'job-2')

    def test_download_refetches_only_original_task_and_never_forwards_bearer(self):
        self.http.side_effect = [response(task('SUCCEEDED', video_url=SIGNED)), response(b'mp4 bytes')]
        output = io.BytesIO()
        wan.download(KEY, WS, 'job-1', output)
        self.assertEqual(output.getvalue(), b'mp4 bytes')
        first, second = [call.args[0] for call in self.http.call_args_list]
        self.assertEqual(first.full_url, BASE + '/tasks/job-1')
        self.assertEqual(second.full_url, SIGNED)
        self.assertIsNone(second.get_header('Authorization'))
        truncated = response(b'mp4')
        truncated.headers['Content-Length'] = '99'
        for replies in ([response(task('SUCCEEDED', video_url='https://example.org/video.mp4'))],
                        [response(task('SUCCEEDED', video_url=SIGNED)), truncated],
                        [response(task('SUCCEEDED', video_url=SIGNED)), HTTPError(SIGNED, 302, KEY, {}, None)]):
            self.http.side_effect = replies
            with self.assertRaises(wan.HappyWanError) as caught:
                wan.download(KEY, WS, 'job-1', io.BytesIO())
            self.assertNotIn(SIGNED, str(caught.exception))
            self.assertNotIn(KEY, str(caught.exception))
