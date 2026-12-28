"""Offline protocol and restart checks. No credentials, SSH, HTTPS server, or GPU needed."""
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import ssl
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from PIL import Image
from tools import spark_api, spark_transport
from tools.image.providers import ark_provider, spark_provider
from tools.image.schema import ContractError
from tools.image.tool import invoke


CONFIG = dict(endpoint='https://gpu.example.ts.net:9443', instanceId='1' * 32, userId='test', token='a' * 64)


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Reply(BytesIO):
    def __init__(self, value, status=200, headers=None):
        super().__init__(value if isinstance(value, bytes) else json.dumps(value).encode())
        self.status = status
        self.getheader = (headers or {}).get


class GuestTransport(unittest.TestCase):
    def test_api_only_rejects_legacy_transport_before_starting_ssh(self):
        with patch.dict(os.environ, OPENNOVA_SPARK_API_ONLY='1'), patch.object(spark_transport.subprocess, 'run') as run:
            with self.assertRaisesRegex(spark_transport.SparkError, 'spark_api_legacy_denied'):
                spark_transport.run_ssh('example.invalid', 'test')
            run.assert_not_called()


class SparkApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        out = BytesIO()
        image = Image.new('RGB', (2048, 2048), 'navy')
        image.paste('red', (0, 0, 512, 512))
        image.save(out, 'PNG')
        cls.png = out.getvalue()
        cls.output = dict(bytes=len(cls.png), sha256=digest(cls.png))

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.workspace = self.root / 'workspace'
        self.workspace.mkdir()
        self.state = self.root / 'state'
        self.input = dict(model='minimax-h3-image', prompt='blue 青', mode='create')
        self.extra = {}
        self.config = CONFIG.copy()
        self.capabilities = dict(instanceId=CONFIG['instanceId'], userId=CONFIG['userId'], version=1,
                                 models=['minimax-h3-image'], queued=0, running=0,
                                 h3Image=dict(version=1, create=['2048x2048'], edit=['2048x2048'], multi=['2048x2048']))
        self.requests, self.jobs, self.parts, self.ranges = [], [], {}, []
        self.lose_upload = self.lose_submit = self.lose_download = self.missing = False
        self.enterContext(patch.dict(os.environ, OPENNOVA_SPARK_API_FD='3', HTTPS_PROXY='http://unused.invalid'))
        self.enterContext(patch.object(spark_transport, 'run_ssh', side_effect=AssertionError('unexpected SSH')))
        self.enterContext(patch.object(ark_provider, 'resolve_credential', side_effect=AssertionError('cloud fallback')))
        self.fd = self.enterContext(patch.object(spark_api.Client, 'from_fd', side_effect=self.client))
        self.enterContext(patch.object(spark_api.http.client, 'HTTPSConnection', side_effect=self.connect))

    def client(self):
        if not spark_api.configured():
            raise spark_api.ApiError('spark_api_disconnected')
        return spark_api.Client(self.config)

    def connect(self, host, port, timeout):
        self.assertEqual((host, port), ('gpu.example.ts.net', getattr(self, 'port', 9443)))
        self.assertTrue(0 < timeout <= 30)
        def request(method, path, body, headers):
            self.assertEqual(headers['Authorization'], 'Bearer ' + self.config['token'])
            self.assertNotIn(self.config['token'], path)
            self.assertNotIn(self.config['token'].encode(), body or b'')
            self.requests.append((method, path))
            self.response = self.dispatch(method, path, body, headers)
        return SimpleNamespace(request=request, getresponse=lambda: self.response, close=lambda: None)

    def dispatch(self, method, path, body, headers):
        if path == '/v1/capabilities':
            self.assertEqual(method, 'GET')
            return Reply(self.capabilities)
        if path.startswith('/v1/uploads/'):
            key = path.split('/')[3]
            data = self.parts.get(key, b'')
            if method == 'GET':
                if not data:
                    return Reply({}, 404)
                return Reply(dict(offset=len(data), complete=digest(data) == key))
            self.assertEqual(headers['X-Part-Sha256'], digest(body))
            self.assertEqual(path, f'/v1/uploads/{key}/parts/{len(data) // spark_api.PART_BYTES}')
            self.parts[key] = data + body
            if self.lose_upload:
                self.lose_upload = False
                raise ConnectionResetError
            return Reply(dict(offset=len(self.parts[key]), complete=len(self.parts[key]) == int(headers['X-Total-Bytes'])))
        self.assertTrue(path.startswith('/v1/jobs/'))
        if method == 'PUT':
            job = json.loads(body)
            self.jobs.append(job)
            refs = job['references']
            for key in refs:
                self.assertEqual(key, digest(self.parts[key]))
            self.receipt = dict(id=path.split('/')[-1], mode=job['mode'], status='queued',
                                promptSha256=digest(job['prompt'].encode()),
                                referenceSha256=refs[0] if refs else None)
            if len(refs) > 1:
                self.receipt['additionalReferenceSha256'] = refs[1:]
            for field in ('seed', 'count', 'size'):
                if field in job:
                    self.receipt[field] = job[field]
            if self.lose_submit:
                self.lose_submit = False
                raise ConnectionResetError
            return Reply(self.receipt, 202)
        self.assertEqual(method, 'GET')
        if self.missing:
            return Reply({}, 404)
        base = '/v1/jobs/' + self.receipt['id']
        if path == base:
            return Reply(self.receipt)
        self.assertTrue(path.startswith(base + '/outputs/'))
        start = int(headers.get('Range', 'bytes=0-')[6:-1])
        self.ranges.append((int(path.split('/')[-1]), start))
        size = len(self.png)
        values = {'Content-Length': str(size - start)}
        if start:
            values['Content-Range'] = f'bytes {start}-{size-1}/{size}'
        data = self.png[start:]
        if self.lose_download:
            self.lose_download = False
            data = data[:512]
        return Reply(data, 206 if start else 200, values)

    def call(self, index=0, **options):
        opts = self.extra.copy()
        if 'spark_series' in opts:
            opts['spark_series'] = dict(opts['spark_series'], index=index)
        return invoke('image_generate', dict(self.input, outputPath=f'out-{index}.png'),
                      base_dir=self.workspace, state_dir=self.state, operation_id=f'job-{index}',
                      binding=dict(projectId='project', requestId='request'), **opts, **options)

    def test_funnel_guest_accepts_only_activated_identity_then_recovers_original_image(self):
        self.port = 8443
        self.config['endpoint'] = 'https://gpu.example.ts.net:8443'
        for invalid in ('owner', 'test', 'guest_bad'):
            with self.assertRaisesRegex(spark_api.ApiError, 'spark_api_unavailable'):
                spark_api.Client(dict(self.config, userId=invalid))
        self.config['userId'] = self.capabilities['userId'] = 'guest_' + '3' * 32
        with self.assertRaisesRegex(spark_api.ApiError, 'spark_api_identity_changed'):
            self.client().check(self.client().binding, self.input['model'])
        self.capabilities['role'] = 'guest'
        self.assertEqual(self.call()['generation']['transport'], 'api')
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(len(self.jobs), 1)

    def test_daily_limit_is_a_terminal_refusal_not_an_uncertain_submission(self):
        dispatch = self.dispatch
        self.dispatch = lambda method, *args: (Reply({'error': 'quota_daily'}, 429) if method == 'PUT'
                                                 else dispatch(method, *args))
        item = self.call()
        self.assertEqual(item['status'], 'failed')
        self.assertEqual(item['error']['code'], 'spark_api_quota_daily')
        self.assertEqual(item['generation']['status'], 'not_submitted')
        self.assertEqual(self.call(recover_only=True)['status'], 'failed')
        self.assertEqual(sum(m == 'PUT' for m, _ in self.requests), 1)

    def test_quota_translation_only_accepts_known_errors(self):
        for reason in ['queue_full', 'quota_daily', 'upload_limit', 'upload_rate', None, ['quota_daily'], 'x'*256]:
            self.dispatch = lambda *args: Reply({'error': reason}, 429)
            code = reason if isinstance(reason, str) and len(reason) < 256 else 'rate_limited'
            with self.assertRaisesRegex(spark_api.ApiError, '^spark_api_' + code + '$'):
                self.client().status('task')

    def test_lost_put_missing_status_and_download_restart_never_repost(self):
        self.lose_submit = True
        first = self.call()
        self.assertEqual(first['error']['code'], 'spark_image_submit_unconfirmed')
        self.assertEqual(first['generation']['transport'], 'api')
        self.assertEqual(self.jobs, [{**self.input, 'references': [], 'size': '2048x2048'}])
        raw = (self.state / 'job-0/operation.json').read_text()
        self.assertNotIn(CONFIG['token'], raw + json.dumps(first))
        self.assertNotIn('sparkHost', json.loads(raw))
        self.missing = True
        self.assertEqual(self.call(recover_only=True)['status'], 'unknown')
        self.assertEqual(self.call()['status'], 'unknown')
        self.missing = False
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        self.lose_download = True
        self.assertEqual(self.call(recover_only=True)['generation']['status'], 'downloading')
        self.assertFalse((self.workspace / 'out-0.png').exists())
        final = self.call(recover_only=True)
        self.assertEqual(final['status'], 'completed', final)
        self.assertEqual(final['generation']['taskId'], first['generation']['taskId'])
        self.assertEqual(self.ranges, [(0, 0), (0, 512)])
        calls = len(self.requests)
        self.assertEqual(self.call(), final)
        self.assertEqual(len(self.requests), calls)
        self.assertEqual(len(self.jobs), 1)

    def test_multi_reference_upload_resume_preserves_order_seed_and_completed_series(self):
        source = self.workspace / 'landscape.png'
        other = self.workspace / 'other.png'
        Image.frombytes('RGB', (1024, 1024), os.urandom(1024 * 1024 * 3)).save(source)
        Image.new('RGB', (80, 60), 'green').save(other)
        refs = [source, other, other]
        self.input.update(mode='edit', size='2048x2048', references=list(map(str, refs)), width=320, height=320)
        self.extra.update(spark_series=dict(taskId='h3-image-' + '7'*32, count=4, leaderOperationId='job-0'),
                          spark_seed=29, spark_edit_frame=True,
                          expected_reference_hashes={str(p): digest(p.read_bytes()) for p in refs})
        self.lose_upload = True
        first = self.call()
        self.assertEqual(first['generation']['status'], 'uploading')
        self.assertEqual(first['stage'], 'submitting_spark')
        self.assertFalse(self.jobs)
        source.unlink()
        other.unlink()
        self.assertEqual(self.call(recover_only=True)['generation']['status'], 'queued')
        base, extra = self.parts
        self.assertEqual(self.jobs[0]['references'], [base, extra, extra])
        self.assertEqual((self.jobs[0]['count'], self.jobs[0]['seed']), (4, 29))
        self.assertEqual(self.requests.count(('PUT', f'/v1/uploads/{base}/parts/0')), 1)
        self.receipt.update(status='running', outputs=[dict(index=i, seed=29+i, **self.output) for i in range(2)])
        missing = self.call(1, recover_only=True)
        self.assertEqual(missing['error']['code'], 'spark_image_receipt_mismatch')
        self.assertFalse(self.ranges)
        self.receipt.update(status='failed', reason='spark_image_memory_pressure', samplingSize='2048x2048')
        for i in range(2):
            result = self.call(i, recover_only=True)
            self.assertEqual(result['status'], 'completed', result)
            self.assertEqual(result['generation']['remoteCalls'], int(i == 0))
            self.assertEqual(result['generation']['samplingSize'], '2048x2048')
            self.assertEqual((result['artifact']['width'], result['artifact']['height']), (320, 320))
        self.assertEqual(self.call(2, recover_only=True)['error']['code'], 'spark_image_memory_pressure')
        self.assertEqual(self.ranges, [(0, 0), (1, 0)])
        self.assertEqual(len(self.jobs), 1)

    def test_disconnected_or_different_identity_does_not_touch_job(self):
        self.call()
        calls = len(self.requests)
        del os.environ['OPENNOVA_SPARK_API_FD']
        self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_api_disconnected')
        os.environ['OPENNOVA_SPARK_API_FD'] = '3'
        for change in ({'userId': 'other'}, {'endpoint': 'https://other.example.ts.net:9443'},
                       {'instanceId': 'e'*32}):
            self.config = dict(CONFIG, **change)
            self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_api_identity_changed')
        self.assertEqual(len(self.requests), calls)
        self.config = dict(CONFIG, token='e'*64)
        self.capabilities['userId'] = 'other'
        self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_api_identity_changed')
        self.assertEqual(self.requests[calls:], [('GET', '/v1/capabilities')])
        self.capabilities['userId'] = CONFIG['userId']
        self.assertEqual(self.call(recover_only=True)['generation']['status'], 'queued')
        self.assertEqual(len(self.jobs), 1)

    def test_crash_before_job_put_is_read_only_on_recovery(self):
        def crash(point):
            if point == 'after_reserve':
                raise KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            self.call(hook=crash)
        self.missing = True
        self.assertEqual(self.call(recover_only=True)['status'], 'unknown')
        self.assertFalse(self.jobs)

    def test_corrupt_partial_download_restarts_without_overwriting_or_resubmitting(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        staging = self.state / 'job-0/spark-download.tmp'
        staging.write_bytes(b'bad')
        self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_output_mismatch')
        self.assertFalse((self.workspace / 'out-0.png').exists())
        self.assertFalse(staging.exists())
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(self.ranges, [(0, 3), (0, 0)])
        self.assertEqual(len(self.jobs), 1)

    def test_old_job_stays_on_original_ssh_target_even_with_api_enabled(self):
        del os.environ['OPENNOVA_SPARK_API_FD']
        os.environ['OPENNOVA_SPARK_SSH_HOST'] = 'original'
        with patch.object(spark_provider, 'submit', side_effect=OSError):
            first = self.call()
        os.environ['OPENNOVA_SPARK_API_FD'] = '3'
        with patch.object(spark_provider, 'status', side_effect=OSError) as status:
            self.assertEqual(self.call(recover_only=True)['status'], 'pending')
        status.assert_called_once_with('original', first['generation']['taskId'])
        self.fd.assert_not_called()
        self.assertFalse(self.requests)

    def test_untrusted_endpoints_redirects_revoked_tokens_and_certificate_errors_are_sanitized(self):
        for endpoint in ('http://gpu.example.ts.net:9443', 'https://gpu.example.ts.net:443',
                         'https://gpu.example.ts.net:9443/path', 'https://user@gpu.example.ts.net:9443',
                         'https://gpu.example.ts.net.evil.invalid:9443'):
            with self.assertRaisesRegex(spark_api.ApiError, 'spark_api_unavailable'):
                spark_api.Client(dict(CONFIG, endpoint=endpoint))
        for status, expected in ((401, 'unauthorized'), (403, 'forbidden'), (409, 'conflict'),
                                 (429, 'rate_limited'), (302, 'invalid_response')):
            self.dispatch = lambda *args: Reply({'error': CONFIG['token']}, status, {'Location': 'https://evil.invalid/'})
            with self.assertRaisesRegex(spark_api.ApiError, '^spark_api_' + expected + '$'):
                self.client().status('job')
        self.assertEqual(self.requests, [('GET', '/v1/jobs/job')] * 5)
        with patch.object(self, 'dispatch', side_effect=ssl.SSLCertVerificationError(CONFIG['token'])):
            with self.assertRaisesRegex(spark_api.ApiError, '^spark_api_certificate_error$'):
                self.client().status('job')

    def test_native_canvases_preserve_every_edge_and_original_in_each_mode(self):
        sizes = {'1536x2048': (768, 1024), '2048x2048': (1024, 1024), '2048x1536': (1024, 768),
                 '1152x2048': (576, 1024), '2048x1152': (1024, 576), '864x1536': (720, 1280)}
        self.capabilities['h3Image'] = dict(version=1, create=list(sizes)[:-1], edit=list(sizes), multi=list(sizes))
        self.check_canvases(sizes, self.capabilities['h3Image'])
        self.assertEqual(len(self.jobs), 17)

    def test_native_rollout_in_all_modes_including_portrait_creation(self):
        sizes = {'1024x1024': (1024, 1024), '960x1280': (768, 1024), '1280x960': (1024, 768),
                 '864x1536': (720, 1280), '1536x864': (1024, 576),
                 '1536x2048': (768, 1024), '2048x2048': (1024, 1024), '2048x1536': (1024, 768),
                 '1152x2048': (576, 1024), '2048x1152': (1024, 576)}
        self.capabilities['h3ImageNative'] = dict(version=1, create=list(sizes), edit=list(sizes), multi=list(sizes))
        self.check_canvases(sizes, self.capabilities['h3ImageNative'])
        self.assertEqual(len(self.jobs), 30)

    def check_canvases(self, sizes, enabled):
        def marked(size):
            w, h = size
            img = Image.new('RGB', size, 'white')
            img.paste('red', (0, 0, w // 2, 10))
            img.paste('blue', (w // 2, 0, w, 10))
            img.paste('green', (0, h-10, w // 2, h))
            img.paste('black', (w // 2, h-10, w, h))
            img.paste('yellow', (0, 10, 10, h-10))
            img.paste('cyan', (w-10, 10, w, h-10))
            out = BytesIO()
            img.save(out, 'PNG')
            return out.getvalue()

        def edges(data, size):
            with Image.open(BytesIO(data)) as image:
                self.assertEqual(image.size, size)
                rgb = image.convert('RGB')
                w, h = size
                for corner, expected in [((0, 0), (255, 0, 0)), ((w-1, 0), (0, 0, 255)),
                                         ((0, h-1), (0, 128, 0)), ((w-1, h-1), (0, 0, 0)),
                                         ((0, h//2), (255, 255, 0)), ((w-1, h//2), (0, 255, 255))]:
                    self.assertLessEqual(max(abs(a-b) for a, b in zip(rgb.getpixel(corner), expected)), 2)

        auxiliary = self.workspace / 'aux.png'
        auxiliary.write_bytes(marked((1600, 1200)))
        for size, base in sizes.items():
            w, h = map(int, size.split('x'))
            delivery = (888, 1184) if size in ('1536x2048', '960x1280') else (w//2, h//2)
            self.png = marked((w, h))
            source = self.workspace / 'source.png'
            source.write_bytes(marked(delivery))
            for mode in ('create', 'edit', 'multi'):
                if size not in enabled[mode]:
                    continue
                with self.subTest(size=size, mode=mode):
                    index = len(self.jobs)
                    refs = [source, auxiliary][:('create', 'edit', 'multi').index(mode)]
                    self.input.update(mode='edit' if refs else 'create', size=size,
                                      width=delivery[0], height=delivery[1], references=list(map(str, refs)))
                    self.extra = dict(spark_edit_frame=bool(refs),
                                      expected_reference_hashes={str(p): digest(p.read_bytes()) for p in refs})
                    pending = self.call(index)
                    self.assertEqual(pending['generation']['status'], 'queued', pending)
                    spec = self.jobs[-1]
                    self.assertEqual(spec['size'], size)
                    self.assertEqual(len(spec['references']), len(refs))
                    if refs:
                        edges(self.parts[spec['references'][0]], base)
                    if mode == 'multi':
                        edges(self.parts[spec['references'][1]], (1024, 768))
                    self.receipt.update(status='succeeded', samplingSize=size, bytes=len(self.png), sha256=digest(self.png))
                    final = self.call(index, recover_only=True)
                    self.assertEqual(final['status'], 'completed', final)
                    self.assertEqual(final['generation']['samplingSize'], size)
                    raw = Path(final['generation']['sourceArtifact']['path'])
                    self.assertEqual(raw.read_bytes(), self.png)
                    edges(Path(final['artifact']['path']).read_bytes(), delivery)
                    self.assertEqual(self.call(index, recover_only=True), final)

    def test_native_is_authoritative_even_when_disabled_or_malformed(self):
        source = self.workspace / 'square.png'
        Image.new('RGB', (500, 500)).save(source)
        size = '2048x2048'
        self.input.update(mode='edit', size=size, references=[str(source)])
        valid = dict(version=1, edit=[size], multi=[], create=['864x1536'])
        # Legacy rollout permits this edit. Never fall back to it here.
        for i, value in enumerate((None, False, {}, dict(valid, edit=[]), dict(valid, version=True),
                                   dict(valid, version=2), dict(valid, extra=[]), dict(valid, edit=size),
                                   dict(valid, multi=[size, size]), dict(valid, create=['960X1280']),
                                   dict(valid, edit=[{}]), dict(valid, create=['1000x1000']))):
            with self.subTest(value=value):
                self.capabilities['h3ImageNative'] = value
                result = self.call(i)
                self.assertEqual(result['error']['code'], 'unsupported_spark_image_size')
                self.assertEqual(result['generation']['remoteCalls'], 0)
                self.assertEqual(result, self.call(i, recover_only=True))
        self.assertTrue(all(method == 'GET' and path == '/v1/capabilities' for method, path in self.requests))
        self.assertFalse(self.parts)
        self.assertFalse(self.jobs)

    def test_legacy_field_cannot_enable_new_canvases(self):
        for i, size in enumerate(('1024x1024', '960x1280', '1280x960', '1536x864', '864x1536')):
            with self.subTest(size=size):
                self.capabilities['h3Image'].update(create=[size])
                self.input.update(size=size)
                self.assertEqual(self.call(i)['error']['code'], 'unsupported_spark_image_size')
                if size != '864x1536':
                    for mode in ('edit', 'multi'):
                        spec = dict(version=1, create=[], edit=[], multi=[])
                        spec[mode] = [size]
                        with self.assertRaisesRegex(spark_api.ApiError, 'unsupported_h3_size'):
                            spark_api.check_h3_size({'h3Image': spec}, mode, size, spark_provider.H3_SIZES)
        self.assertFalse(self.jobs)

    def test_native_mode_or_account_change_during_upload_never_submits(self):
        source = self.workspace / 'source.png'
        Image.new('RGB', (888, 1184)).save(source)
        self.input.update(mode='edit', size='960x1280', references=[str(source)])
        first = self.dispatch
        for i, failure in enumerate(('revoke', 'downgrade', 'identity')):
            self.parts.clear()
            self.capabilities['h3ImageNative'] = dict(version=1, create=[], edit=['960x1280'], multi=[])

            def change(method, path, body, headers):
                reply = first(method, path, body, headers)
                if method == 'PUT' and path.startswith('/v1/uploads/'):
                    if failure == 'revoke':
                        self.capabilities['h3ImageNative'].update(edit=[])
                    elif failure == 'downgrade':
                        self.capabilities.pop('h3ImageNative')
                    else:
                        self.capabilities['userId'] = 'different'
                return reply
            self.dispatch = change
            with self.subTest(failure=failure):
                result = self.call(i)
                self.assertEqual(len(self.parts), 1)
                self.assertEqual(result['error']['code'], 'spark_api_identity_changed'
                                 if failure == 'identity' else 'unsupported_spark_image_size')
                self.assertFalse(self.jobs)

    def test_native_pending_job_uses_frozen_canvas_after_rollback(self):
        self.capabilities['h3ImageNative'] = dict(version=1, create=['960x1280'], edit=[], multi=[])
        self.input.update(size='960x1280')
        pending = self.call()
        self.assertEqual(pending['generation']['size'], '960x1280')
        self.capabilities.pop('h3ImageNative')
        self.requests.clear()
        image = BytesIO()
        Image.new('RGB', (960, 1280)).save(image, 'PNG')
        self.png = image.getvalue()
        self.receipt.update(status='succeeded', samplingSize='1536x2048', bytes=len(self.png), sha256=digest(self.png))
        self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_receipt_mismatch')
        self.assertFalse(self.ranges)
        self.receipt.update(samplingSize='960x1280')
        final = self.call(recover_only=True)
        self.assertEqual(final['status'], 'completed')
        self.assertEqual(final['generation']['taskId'], pending['generation']['taskId'])
        self.assertEqual(final, self.call())
        self.assertTrue(all(method == 'GET' for method, path in self.requests))
        self.assertEqual(len(self.jobs), 1)

    def test_public_one_k_alias_resolves_exact_aspect_before_put_and_recovery(self):
        self.capabilities['h3ImageNative'] = dict(version=1, create=['1024x1024', '960x1280'],
                                                edit=['960x1280'], multi=[])
        self.input.update(size='1K')
        self.assertEqual(self.call()['generation']['size'], '1024x1024')
        self.assertEqual(self.jobs[0]['references'], [])
        self.input.update(width=888, height=1184)
        self.assertEqual(self.call(1)['generation']['size'], '960x1280')
        self.assertEqual(self.jobs[1]['references'], [])
        self.input.update(width=889)
        with self.assertRaisesRegex(ContractError, 'unsupported_spark_image_size'):
            self.call(2)
        self.input.pop('width')
        self.input.pop('height')
        source = self.workspace / 'old.png'
        Image.new('RGB', (888, 1184)).save(source)
        self.input.update(mode='edit', references=[str(source)])
        self.assertEqual(self.call(3)['generation']['size'], '960x1280')
        self.assertEqual(self.jobs[2]['size'], '960x1280')
        with Image.open(BytesIO(self.parts[self.jobs[2]['references'][0]])) as uploaded:
            self.assertEqual(uploaded.size, (768, 1024))
        source.unlink()
        self.assertEqual(self.call(3, recover_only=True)['generation']['size'], '960x1280')
        self.assertEqual(len(self.jobs), 3)

    def test_native_upgrade_without_size_preserves_old_defaults(self):
        self.capabilities['h3ImageNative'] = dict(version=1, create=['1024x1024', '2048x2048'],
                                                edit=['960x1280', '1536x2048', '1152x2048', '864x1536'], multi=[])
        self.assertEqual(self.call()['generation']['size'], '2048x2048')
        source = self.workspace / 'source.png'
        self.input.update(mode='edit', references=[str(source)])
        for i, (dimensions, canvas) in enumerate((((888, 1184), '1536x2048'), ((432, 768), '864x1536')), 1):
            Image.new('RGB', dimensions).save(source)
            self.assertEqual(self.call(i)['generation']['size'], canvas)
            self.assertEqual(self.jobs[i]['size'], canvas)

    def test_same_ratio_two_k_png_cannot_masquerade_as_native_one_k(self):
        size = '1024x1024'
        self.capabilities['h3ImageNative'] = dict(version=1, create=[size], edit=[], multi=[])
        self.input.update(size=size, width=1024, height=1024)
        self.call()
        self.receipt.update(status='succeeded', samplingSize=size, **self.output)
        for _ in range(2):
            result = self.call(recover_only=True)
            self.assertEqual(result['error']['code'], 'invalid_generated_image')
            self.assertFalse((self.workspace / 'out-0.png').exists())
        self.assertEqual(len(self.jobs), 1)
        self.assertEqual(len(self.ranges), 1)

    def test_only_verified_sizes_for_the_exact_mode_before_upload(self):
        source = self.workspace / 'source.png'
        Image.new('RGB', (888, 1184), 'green').save(source)
        size = '1536x2048'
        self.input.update(mode='edit', size=size, references=[str(source)])
        disabled = dict(version=1, create=[size], edit=[], multi=[size])
        for i, value in enumerate((None, {}, disabled, dict(disabled, edit=[size], version=True),
                                   dict(disabled, edit=[size], version=2), dict(disabled, edit=size),
                                   dict(disabled, edit=[size, size]), dict(disabled, edit=[size], multi=[{}]),
                                   dict(disabled, edit=[size], create=['864x1536']))):
            with self.subTest(value=value):
                self.capabilities['h3Image'] = value
                result = self.call(i)
                self.assertEqual(result['error']['code'], 'unsupported_spark_image_size')
                self.assertEqual(result['generation']['status'], 'not_submitted')
                self.assertEqual(result['generation']['remoteCalls'], 0)
                self.assertEqual(result, self.call(i, recover_only=True))
        self.assertEqual(self.requests, [('GET','/v1/capabilities')] * 9)
        self.assertFalse(self.parts)
        self.assertFalse(self.jobs)

    def test_unverified_modes_and_wrong_input_or_delivery_stop_without_upload(self):
        source = self.workspace / 'source.png'
        Image.new('RGB', (888, 1184), 'green').save(source)
        self.input.update(mode='create', size='1536x2048', width=768, height=1025)
        self.assertEqual(self.call()['error']['code'], 'unsupported_spark_image_size')
        self.input.update(mode='edit', size='2048x2048', width=1024, height=1024, references=[str(source)])
        self.assertEqual(self.call(1)['error']['code'], 'spark_reference_size_mismatch')
        Image.new('RGB', (1024, 1023), 'green').save(source)
        self.assertEqual(self.call(2)['error']['code'], 'spark_reference_size_mismatch')
        self.assertFalse(self.requests)
        self.input.update(mode='create', references=[], width=1024, height=1024)
        self.capabilities['h3Image'].update(create=[], multi=[])
        self.assertEqual(self.call(3)['error']['code'], 'unsupported_spark_image_size')
        Image.new('RGB', (1024, 1024), 'green').save(source)
        self.input.update(mode='edit', references=[str(source), str(source)])
        self.extra = dict(spark_edit_frame=True, expected_reference_hashes={str(source): digest(source.read_bytes())})
        self.assertEqual(self.call(4)['error']['code'], 'unsupported_spark_image_size')
        self.assertFalse(self.parts)
        self.assertFalse(self.jobs)

    def test_capability_revocation_during_upload_stops_before_charging(self):
        source = self.workspace / 'source.png'
        Image.new('RGB', (888, 1184), 'green').save(source)
        self.input.update(mode='edit', references=[str(source)], size='1536x2048')
        self.capabilities['h3Image'].update(edit=['1536x2048'])
        first = self.dispatch

        def revoke(method, path, body, headers):
            reply = first(method, path, body, headers)
            if method == 'PUT' and path.startswith('/v1/uploads/'):
                self.capabilities['h3Image'].update(edit=[])
            return reply
        self.dispatch = revoke
        result = self.call()
        self.assertEqual(result['error']['code'], 'unsupported_spark_image_size')
        self.assertEqual(result['generation']['remoteCalls'], 0)
        self.assertEqual(len(self.parts), 1)
        self.assertEqual(self.requests.count(('GET','/v1/capabilities')), 2)
        self.assertFalse(self.jobs)

    def test_cancellation_during_upload_stops_before_job_put_and_cannot_resubmit(self):
        source = self.workspace / 'source.png'
        Image.new('RGB', (888, 1184), 'blue').save(source)
        self.input.update(mode='edit', references=[str(source)], size='1536x2048')
        self.capabilities['h3Image'].update(edit=['1536x2048'])
        result = self.call(cancel_check=lambda: bool(self.parts))
        self.assertEqual(result['status'], 'cancelled')
        self.assertEqual(result['generation']['remoteCalls'], 0)
        self.assertEqual(len(self.parts), 1)
        self.assertFalse(self.jobs)
        self.assertEqual(result, self.call(recover_only=True))
        self.assertFalse(self.jobs)

    def test_native_size_and_sampling_evidence_are_required_before_downloading(self):
        self.call()
        valid = dict(self.receipt, status='succeeded', samplingSize='2048x2048', **self.output)
        for key in ('size', 'samplingSize'):
            for value in (None, '1536x2048'):
                self.receipt = valid.copy()
                if value is None:
                    self.receipt.pop(key)
                else:
                    self.receipt[key] = value
                result = self.call(recover_only=True)
                self.assertEqual(result['error']['code'], 'spark_image_receipt_mismatch')
                self.assertFalse(self.ranges)
        self.receipt = valid
        self.capabilities.pop('h3Image')
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(len(self.jobs), 1)
        self.assertEqual(len(self.ranges), 1)

    def test_wrong_png_dimensions_keep_raw_and_receipt_without_reposting_or_fitting(self):
        self.input.update(size='1536x2048')
        self.capabilities['h3Image'].update(create=['1536x2048'])
        first = self.call()
        self.receipt.update(status='succeeded', samplingSize='1536x2048', **self.output)
        for _ in range(2):
            refused = self.call(recover_only=True)
            self.assertEqual(refused['generation']['taskId'], first['generation']['taskId'])
            self.assertEqual(refused['error']['code'], 'invalid_generated_image')
            self.assertEqual((self.state / 'job-0/provider.png').read_bytes(), self.png)
            self.assertFalse((self.workspace / 'out-0.png').exists())
        self.assertEqual(len(self.jobs), 1)
        self.assertEqual(len(self.ranges), 1)

    def test_pre_upgrade_receipt_recovers_without_native_metadata_or_new_put(self):
        self.call()
        path = self.state / 'job-0/operation.json'
        old = json.loads(path.read_text())
        old.pop('sparkImageVersion')
        old['runtime']['generationRevision'] = '0'*64
        path.write_text(json.dumps(old))
        self.capabilities.pop('h3Image')
        self.receipt.pop('size')
        self.receipt.update(status='succeeded', **self.output)
        self.requests.clear()
        result = self.call(recover_only=True)
        self.assertEqual(result['status'], 'completed', result)
        self.assertNotIn('samplingSize', result['generation'])
        self.assertTrue(all(method == 'GET' for method, _ in self.requests))

    def test_pre_upgrade_cross_ratio_result_is_recovered_but_never_cropped(self):
        self.call()
        path = self.state / 'job-0/operation.json'
        old = json.loads(path.read_text())
        old.pop('sparkImageVersion')
        old['runtime']['generationRevision'] = '0'*64
        self.input.update(width=888, height=1184)
        old['request'].update(width=888, height=1184)
        signature = [old['request'], str(self.workspace), old['binding']]
        old['fingerprint'] = digest(json.dumps(signature, sort_keys=True).encode())
        path.write_text(json.dumps(old))
        self.capabilities.pop('h3Image')
        self.receipt.pop('size')
        self.receipt.update(status='succeeded', **self.output)
        self.requests.clear()
        for _ in range(2):
            refused = self.call(recover_only=True)
            self.assertEqual(refused['error']['code'], 'unsupported_spark_image_size')
            self.assertEqual(refused['generation']['taskId'], self.receipt['id'])
            self.assertEqual(Path(refused['generation']['sourceArtifact']['path']).read_bytes(), self.png)
            self.assertFalse((self.workspace / 'out-0.png').exists())
        self.assertTrue(all(method == 'GET' for method, _ in self.requests))
        self.assertEqual(self.ranges, [(0, 0)])
        self.assertEqual(len(self.jobs), 1)

    def test_only_a_definite_native_refusal_can_clear_submission(self):
        original = self.dispatch
        for i, code in enumerate(('unsupported_h3_size', 'invalid_reference_size')):
            self.dispatch = lambda method, *args: (Reply({'error': code}, 422) if method == 'PUT'
                                                     else original(method, *args))
            result = self.call(i)
            self.assertEqual(result['generation']['status'], 'not_submitted')
            self.assertEqual(result['generation']['remoteCalls'], 0)
            self.assertEqual(result['error']['code'], ('unsupported_spark_image_size', 'spark_reference_size_mismatch')[i])
        self.dispatch = original
        self.call(2)
        self.dispatch = lambda method, path, *args: (Reply({'error': 'unsupported_h3_size'}, 422)
                                                     if path.startswith('/v1/jobs/') else original(method, path, *args))
        self.assertEqual(self.call(2, recover_only=True)['generation']['remoteCalls'], 1)
        self.assertEqual(len(self.jobs), 1)


class CredentialPipeTest(unittest.TestCase):
    def test_fd_three_only_and_binding_does_not_contain_token(self):
        with patch.dict(os.environ, OPENNOVA_SPARK_API_FD='3'):
            with patch('os.fstat', return_value=SimpleNamespace(st_mode=stat.S_IFSOCK)), \
                    patch('os.fdopen', return_value=BytesIO(json.dumps(CONFIG).encode())) as read:
                client = spark_api.Client.from_fd()
            read.assert_called_once_with(3, 'rb')
            self.assertNotIn('token', client.binding)
            os.environ['OPENNOVA_SPARK_API_FD'] = '0'
            with self.assertRaisesRegex(spark_api.ApiError, 'spark_api_unavailable'):
                spark_api.Client.from_fd()
            del os.environ['OPENNOVA_SPARK_API_FD']
            with self.assertRaisesRegex(spark_api.ApiError, 'spark_api_disconnected'):
                spark_api.Client.from_fd()
