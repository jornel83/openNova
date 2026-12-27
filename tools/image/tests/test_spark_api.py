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
                                 models=['minimax-h3-image'], queued=0, running=0)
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
            for field in ('seed', 'count'):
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
        self.receipt.update(status='succeeded', **self.output)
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
        self.assertEqual(self.jobs, [{**self.input, 'references': []}])
        raw = (self.state / 'job-0/operation.json').read_text()
        self.assertNotIn(CONFIG['token'], raw + json.dumps(first))
        self.assertNotIn('sparkHost', json.loads(raw))
        self.missing = True
        self.assertEqual(self.call(recover_only=True)['status'], 'unknown')
        self.assertEqual(self.call()['status'], 'unknown')
        self.missing = False
        self.receipt.update(status='succeeded', **self.output)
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
        self.input.update(mode='edit', size='2048x2048', references=list(map(str, refs)), width=320, height=240)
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
        self.receipt.update(status='failed', reason='spark_image_memory_pressure',
                            outputs=[dict(index=i, seed=29+i, **self.output) for i in range(2)])
        for i in range(2):
            result = self.call(i, recover_only=True)
            self.assertEqual(result['status'], 'completed', result)
            self.assertEqual(result['generation']['remoteCalls'], int(i == 0))
            self.assertEqual((result['artifact']['width'], result['artifact']['height']), (320, 240))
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
        self.receipt.update(status='succeeded', **self.output)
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
