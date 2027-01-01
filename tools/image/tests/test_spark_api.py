"""Offline protocol and restart checks. No credentials, SSH, HTTPS server, or GPU needed."""
import hashlib
import http.client
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import socket
import ssl
import stat
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import zlib

from PIL import Image
from tools import spark_api, spark_transport
from tools.image.operations import OperationError
from tools.image.providers import ark_provider, spark_provider
from tools.image.schema import ContractError, SEEDREAM_MODEL
from tools.image.tool import invoke, main


CONFIG = dict(endpoint='https://gpu.example.ts.net:9443', instanceId='1' * 32, userId='test', token='a' * 64)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def keyed_png(bits, colour):
    """Build real non-palette PNGs without quantizing the key in the fixture."""
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    key = bytes.fromhex('123456789abc') if colour == 2 else bytes(2)
    row = key*576 if colour == 2 else bytes(576*bits//8)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 576, 576, bits, colour, 0, 0, 0))
            + chunk(b'tEXt', b'label\0fixture') + chunk(b'tRNS', key)
            + chunk(b'IDAT', zlib.compress((b'\0'+row)*576)) + chunk(b'IEND', b''))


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


class SparkDirectTransport(unittest.TestCase):
    def test_owner_and_guest_transfers_stay_on_origin_across_proxy_changes(self):
        # Keep the real HTTPSConnection and HTTP parser. Intercept only the
        # socket and TLS handshake so even an accidental proxy dial is visible.
        payload = b'private reference'
        key = digest(payload)
        proxy = 'http://127.0.0.1:3128'
        changed = 'http://127.0.0.1:3129'
        for port, user in ((9443, 'owner'), (8443, 'guest_' + '3' * 32)):
            with self.subTest(port=port), tempfile.TemporaryDirectory() as root, \
                    patch.dict(os.environ, HOME=root, TMPDIR=root, clear=True,
                               HTTP_PROXY=proxy, HTTPS_PROXY=proxy, ALL_PROXY=proxy):
                host = 'gpu.example.ts.net'
                client = spark_api.Client(dict(CONFIG, endpoint=f'https://{host}:{port}', userId=user))
                caps = dict(client.binding, models=['minimax-h3-image'], role='guest' if port == 8443 else 'owner')
                responses = iter((
                    b'200 OK\r\n\r\n' + json.dumps(caps).encode(),
                    b'404 Not Found\r\n\r\n',
                    b'201 Created\r\n\r\n' + json.dumps(dict(offset=len(payload), complete=True)).encode(),
                    b'206 Partial Content\r\nContent-Range: bytes 2-3/4\r\nContent-Length: 2\r\n\r\ncd',
                    b'307 Temporary Redirect\r\nLocation: https://other.example.ts.net:9443/\r\n\r\n',
                ))
                streams = []

                def connect(address, *args, **kwargs):
                    self.assertEqual(address, (host, port))
                    stream = Mock(spec=socket.socket)
                    stream.makefile.return_value = BytesIO(b'HTTP/1.1 ' + next(responses))
                    streams.append(stream)
                    return stream

                tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                tls.wrap_socket = Mock(side_effect=lambda sock, server_hostname: sock)
                with patch.object(socket, 'create_connection', connect), \
                        patch.object(ssl, '_create_default_https_context', return_value=tls):
                    with self.assertRaisesRegex(spark_api.ApiError, '^spark_api_identity_changed$'):
                        client.check(dict(client.binding, userId='other'), 'minimax-h3-image')
                    self.assertFalse(streams)
                    client.check(client.binding, 'minimax-h3-image')
                    client.upload(key, payload)
                    os.environ.update(http_proxy=changed, https_proxy=changed, all_proxy=changed)
                    output = Path(root) / 'partial'
                    output.write_bytes(b'ab')
                    client.image_output = dict(bytes=4, sha256=digest(b'abcd'))
                    client.download('job', 0, output, 4)
                    self.assertEqual(output.read_bytes(), b'abcd')
                    with self.assertRaisesRegex(spark_api.ApiError, '^spark_api_invalid_response$'):
                        client.download('job', 0, Path(root) / 'redirect', 4)

                self.assertEqual([c.kwargs['server_hostname'] for c in tls.wrap_socket.call_args_list], [host] * 5)
                requests = [b''.join(c.args[0] for c in s.sendall.call_args_list) for s in streams]
                self.assertEqual([r.split(b' HTTP/')[0].decode() for r in requests], [
                    'GET /v1/capabilities', f'GET /v1/uploads/{key}', f'PUT /v1/uploads/{key}/parts/0',
                    'GET /v1/jobs/job/outputs/0', 'GET /v1/jobs/job/outputs/0'])
                for request in requests:
                    self.assertIn(f'Host: {host}:{port}\r\n'.encode(), request)
                    self.assertIn(f"Authorization: Bearer {CONFIG['token']}\r\n".encode(), request)
                    self.assertNotIn(b'proxy-authorization', request.lower())
                self.assertTrue(requests[2].endswith(b'\r\n\r\n' + payload))
                self.assertIn(b'Range: bytes=2-\r\n', requests[3])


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

    def independent(self, *refs):
        if not refs:
            refs = [self.workspace / 'one.png']
            Image.new('RGB', (576, 576), 'red').save(refs[0])
        self.input.update(mode='reference', references=list(map(str, refs)), size='2048x2048', width=2048, height=2048)
        self.extra = dict(spark_reference=True, spark_edit_frame=True, spark_seed=29,
                          expected_reference_hashes={str(p): digest(p.read_bytes()) for p in refs})
        self.capabilities.update(h3ImageNative=dict(version=1, create=[], edit=[], multi=[]),
                                 h3ImageReference=dict(version=1, sizes=list(spark_provider.NATIVE_SIZES)))

    def opaque_edit(self, *refs):
        self.independent(*refs)
        self.input['mode'] = 'edit'
        del self.extra['spark_reference']
        self.extra['spark_white'] = True
        del self.capabilities['h3ImageReference']
        self.capabilities['h3ImageNative'].update(edit=['2048x2048'], multi=['2048x2048'])

    def test_unrepresentable_keyed_png_is_refused_before_any_upload(self):
        unsafe, safe = (self.workspace / name for name in ('unsafe.png', 'safe.png'))
        Image.new('RGB', (576, 576), 'navy').save(safe)
        index = 0
        for bits, colour in ((16, 2), (1, 0), (2, 0), (4, 0), (16, 0)):
            unsafe.write_bytes(keyed_png(bits, colour))
            for prepare in (self.opaque_edit, self.independent):
                for refs in ((unsafe,), (safe, unsafe)):
                    with self.subTest(bits=bits, colour=colour, mode=prepare.__name__, count=len(refs)):
                        prepare(*refs)
                        result = self.call(index)
                        index += 1
                        self.assertEqual(result['error']['code'], 'unsupported_spark_reference_transparency')
                        self.assertEqual(result['generation']['remoteCalls'], 0)
        self.assertFalse(self.requests)

    def test_16_bit_grayscale_keeps_midtones_in_preview_and_all_uploads(self):
        grey = self.workspace / 'grey.png'
        row = b''.join(struct.pack('<H', value)*192 for value in (16384, 32768, 49152))
        source = Image.frombytes('I;16', (576, 576), row*576)
        source.save(grey)

        def tones(image):
            return [image.getpixel(((2*i+1)*image.width//6, image.height//2)) for i in range(3)]

        expected = [(n, n, n) for n in (64, 128, 192)]
        spark_provider.check_reference_transparency(grey.read_bytes())
        with Image.open(grey) as preview:
            spark_provider.orient_reference(preview)
            self.assertEqual(tones(spark_provider.white_reference(preview)), expected)
        for index, prepare in enumerate((self.independent, self.opaque_edit)):
            prepare(grey, grey)
            self.assertEqual(self.call(index)['generation']['status'], 'queued')
            for key in self.jobs[index]['references']:
                with Image.open(BytesIO(self.parts[key])) as image:
                    self.assertEqual(tones(image), expected)

    def test_opaque_edit_whitens_every_role_before_scaling_and_resumes_original_order(self):
        a, b, c = [self.workspace / (name+'.png') for name in ('a', 'b', 'c')]
        base = Image.new('RGBA', (576, 576), (255, 0, 255, 0))
        base.paste((255, 0, 0, 128), (0, 0, 32, 32))
        exif = Image.Exif()
        exif[274], exif[315] = 6, 'private'
        base.save(a, exif=exif)
        Image.new('RGB', (576, 576), 'yellow').save(b, transparency=(255, 255, 0))
        palette = Image.new('P', (1152, 1536), 0)
        palette.putpalette([2, 3, 4, 0, 0, 255])
        palette.paste(1, (0, 0, 128, 128))
        palette.save(c, transparency=bytes([0, 128]), bits=1)
        self.opaque_edit(a, b, c, a)
        self.lose_upload = True
        self.assertEqual(self.call()['generation']['status'], 'uploading')
        for source in (a, b, c):
            source.unlink()
        with patch.dict(self.extra, spark_white=False), self.assertRaisesRegex(OperationError, 'operation_id_conflict'):
            self.call(recover_only=True)
        self.assertEqual(self.call(recover_only=True)['generation']['status'], 'queued')
        self.assertEqual(self.jobs[0]['mode'], 'edit')
        self.assertEqual(self.jobs[0]['seed'], 29)
        keys = self.jobs[0]['references']
        self.assertEqual(len(keys), 4)
        for i, size in enumerate([(1024, 1024), (576, 576), (768, 1024), (576, 576)]):
            with Image.open(BytesIO(self.parts[keys[i]])) as image:
                self.assertEqual((image.size, image.mode, image.info), (size, 'RGB', {}))
                self.assertEqual(image.getpixel((100, 100)), (255, 255, 255))
                if i in (0, 3):
                    self.assertEqual(image.getpixel((size[0]-1, 0)), (255, 127, 127))
                if i == 2:
                    self.assertEqual(image.getpixel((0, 0)), (127, 127, 255))
        self.capabilities['h3ImageNative'].update(multi=[])
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        result = self.call(recover_only=True)
        self.assertEqual(result['status'], 'completed')
        self.assertEqual(result, self.call())
        self.assertEqual(len(self.jobs), 1)

    def test_opaque_edit_is_separately_granted_and_cannot_rebind_old_operations(self):
        self.opaque_edit()
        for change in (dict(spark_white=1), dict(spark_reference=True), dict(spark_seed=...),
                       dict(spark_edit_frame=False), dict(expected_reference_hashes={}), dict(spark_series={})):
            with self.subTest(change=change), patch.dict(self.extra, change), self.assertRaises(ContractError):
                self.call()
        with patch.dict(self.input, mode='reference'), self.assertRaises(ContractError):
            self.call()
        self.assertFalse(self.requests)
        with patch.dict(self.extra, spark_white=False):
            self.assertEqual(self.call()['generation']['status'], 'queued')
        with self.assertRaisesRegex(OperationError, 'operation_id_conflict'):
            self.call(recover_only=True)
        with patch.dict(self.extra, spark_white=False):
            self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
            self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(len(self.jobs), 1)

    def test_independent_reference_uses_only_explicit_native_canvas_and_verified_bytes(self):
        self.independent()
        for i, (size, (w, h)) in enumerate(spark_provider.NATIVE_SIZES.items()):
            with self.subTest(size=size):
                self.input.update(size=size, width=w, height=h)
                self.assertEqual(self.call(i)['generation']['status'], 'queued')
                self.assertEqual(self.jobs[-1], dict(model=self.input['model'], prompt=self.input['prompt'],
                                                     mode='reference', size=size, seed=29, references=list(self.parts)))
                out = BytesIO()
                image = Image.new('RGB', (w, h), 'blue')
                image.paste('red', (0, 0, 64, 64))
                image.save(out, 'PNG')
                self.png = out.getvalue()
                self.receipt.update(status='succeeded', samplingSize=size, bytes=len(self.png), sha256=digest(self.png))
                result = self.call(i, recover_only=True)
                self.assertEqual(result['status'], 'completed', result)
                self.assertEqual((result['artifact']['width'], result['artifact']['height']), (w, h))
                self.assertEqual(result['generation']['samplingSize'], size)
                self.assertEqual(result['generation']['mode'], 'reference')
                self.assertEqual(result['generation']['frameIntegrity'], 'nonuniform')
                self.assertEqual(self.call(i), result)
        self.assertEqual(len(self.jobs), 10)
        self.assertEqual(len(self.parts), 1)

    def test_independent_host_envelope_and_immutable_identity(self):
        self.independent()
        context = dict(workspace=str(self.workspace), stateDir=str(self.state), operationId='job-0',
                       binding=dict(projectId='project', requestId='request'), sparkEditFrame=True, sparkSeed=29,
                       expectedReferenceHashes=self.extra['expected_reference_hashes'])
        arguments = dict(self.input, outputPath='out-0.png')

        def send():
            envelope = dict(tool='image_generate', arguments=arguments, context=context)
            source = SimpleNamespace(buffer=BytesIO(json.dumps(envelope).encode()))
            with patch('sys.argv', ['tool.py', '--request', '-']), patch('sys.stdin', source), \
                    patch('sys.stdout', new_callable=StringIO) as out:
                main()
                return json.loads(out.getvalue())

        self.assertEqual(send()['error']['code'], 'invalid_arguments')
        arguments['sparkReference'] = True
        self.assertEqual(send()['error']['code'], 'invalid_arguments')
        del arguments['sparkReference']
        context['sparkReference'] = 1
        self.assertEqual(send()['error']['code'], 'invalid_host_context')
        self.assertFalse(self.requests)
        context['sparkReference'] = True
        self.assertEqual(send()['result']['generation']['status'], 'queued')
        for obj, key, value in ((context, 'sparkSeed', 30), (context['binding'], 'projectId', 'other'),
                                (arguments, 'prompt', 'changed')):
            with self.subTest(key=key), patch.dict(obj, {key: value}):
                self.assertEqual(send()['error']['code'], 'operation_id_conflict')
        with patch.dict(arguments, mode='edit'), patch.dict(context):
            del context['sparkReference']
            self.assertEqual(send()['error']['code'], 'operation_id_conflict')
        self.assertEqual(len(self.jobs), 1)
        context['sparkWhite'] = True
        self.assertEqual(send()['error']['code'], 'invalid_host_context')
        del context['sparkReference']
        context['operationId'] = 'job-1'
        arguments.update(mode='edit', outputPath='out-1.png')
        self.capabilities['h3ImageNative'].update(edit=['2048x2048'])
        self.assertEqual(send()['result']['generation']['status'], 'queued')
        self.assertEqual(self.jobs[-1]['mode'], 'edit')
        self.assertEqual(len(self.jobs), 2)

    def test_independent_cancellation_after_upload_never_dispatches_or_replays(self):
        self.independent()
        result = self.call(cancel_check=lambda: bool(self.parts))
        self.assertEqual(result['status'], 'cancelled')
        self.assertEqual(result['generation']['remoteCalls'], 0)
        self.assertEqual(result, self.call(recover_only=True))
        self.assertFalse(self.jobs)

    def test_independent_reference_routes_original_order_and_recovers_only_same_receipt(self):
        a, b, c = [self.workspace / (name+'.png') for name in ('a', 'b', 'c')]
        Image.new('RGBA', (567, 800), (255, 0, 0, 128)).save(a)
        Image.new('RGB', (576, 576), 'blue').save(b)
        Image.new('RGB', (1024, 768), 'yellow').save(c)
        self.independent(a, b, c, b)
        self.lose_upload = True
        self.assertEqual(self.call()['generation']['status'], 'uploading')
        for path in (a, b, c):
            self.assertEqual(digest(path.read_bytes()), self.extra['expected_reference_hashes'][str(path)])
            path.unlink()
        self.lose_submit = True
        self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_submit_unconfirmed')
        self.assertEqual(len(self.parts), 3)
        first, second, third = self.parts
        self.assertEqual(self.jobs[0]['references'], [first, second, third, second])
        self.assertEqual(self.jobs[0]['mode'], 'reference')
        with Image.open(BytesIO(self.parts[first])) as image:
            self.assertEqual((image.mode, image.size, image.info), ('RGB', (544, 768), {}))
            self.assertEqual(image.getpixel((543, 767)), (255, 127, 127))
        self.capabilities.pop('h3ImageReference')
        original = dict(self.receipt, status='succeeded', samplingSize='2048x2048', **self.output)
        for changes in (dict(mode='edit'), dict(size='1024x1024'), dict(samplingSize=None),
                        dict(samplingSize='1536x2048'), dict(seed=30), dict(referenceSha256=second),
                        dict(additionalReferenceSha256=[third, second, second])):
            self.receipt = {**original, **changes}
            with self.subTest(changes=changes):
                self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_receipt_mismatch')
        self.assertFalse(self.ranges)
        self.receipt = original
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(len(self.jobs), 1)
        self.assertEqual(self.requests.count(('PUT', f'/v1/uploads/{first}/parts/0')), 1)

    def test_independent_requires_host_grant_order_hashes_seed_and_exact_native_target(self):
        self.independent()
        args, extra = self.input, self.extra
        for changes in (dict(references=[]), dict(references=args['references']*5), dict(mode='edit'),
                        dict(width=1024, height=1024), dict(size='2K'), dict(model=SEEDREAM_MODEL)):
            self.input = {**args, **changes}
            with self.subTest(changes=changes), self.assertRaises((ContractError, OperationError)):
                self.call()
        self.input = args
        for changes in (dict(spark_reference=False), dict(spark_edit_frame=False), dict(spark_reference=1),
                        dict(spark_seed=...), dict(spark_seed=True), dict(spark_series={}),
                        dict(expected_reference_hashes={})):
            self.extra = {**extra, **changes}
            with self.subTest(changes=changes), self.assertRaises((ContractError, OperationError)):
                self.call()
        self.extra = extra
        with self.assertRaises(OperationError):
            invoke('image_generate', dict(args, outputPath='invalid.png'), base_dir=self.workspace,
                   state_dir=self.state, operation_id='no_binding', **extra)
        with patch.dict(os.environ):
            del os.environ['OPENNOVA_SPARK_API_FD']
            self.assertEqual(self.call()['error']['code'], 'spark_api_disconnected')
        Image.new('RGB', (576, 576), 'yellow').save(args['references'][0])
        self.assertEqual(self.call(1)['error']['code'], 'reference_version_changed')
        self.assertFalse(self.requests)

    def test_independent_never_inferred_from_edit_or_multi_and_rechecked_after_upload(self):
        self.independent()
        self.capabilities['h3ImageNative'].update(edit=['2048x2048'], multi=['2048x2048'])
        valid = self.capabilities.pop('h3ImageReference')
        self.assertEqual(self.call()['error']['code'], 'unsupported_spark_image_size')
        for i, value in enumerate((None, {}, dict(valid, version=True), dict(valid, sizes=[]),
                                   dict(valid, sizes=['2048x2048']*2), dict(valid, extra=True),
                                   dict(valid, sizes=[{}]), dict(valid, sizes=['2048x2048','960X1280'])), 1):
            with self.subTest(value=value):
                self.capabilities['h3ImageReference'] = value
                self.assertEqual(self.call(i)['error']['code'], 'unsupported_spark_image_size')
        native = self.capabilities.pop('h3ImageNative')
        self.capabilities['h3ImageReference'] = valid
        self.assertEqual(self.call(9)['error']['code'], 'unsupported_spark_image_size')
        self.assertFalse(self.parts)
        self.capabilities['h3ImageNative'] = native
        original = self.dispatch

        def revoke(method, path, body, headers):
            reply = original(method, path, body, headers)
            if path.startswith('/v1/uploads/') and method == 'PUT':
                self.capabilities.pop('h3ImageReference')
            return reply

        self.dispatch = revoke
        self.assertEqual(self.call(10)['error']['code'], 'unsupported_spark_image_size')
        self.assertEqual(len(self.parts), 1)
        self.assertFalse(self.jobs)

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

    def test_download_http_bridge_resume(self):
        """Run the real CLI, receipt, HTTP parser and export with local synthetic wire bytes."""
        original = self.dispatch
        attempts = []

        def dispatch(method, path, body, headers):
            if '/outputs/' not in path:
                return original(method, path, body, headers)
            self.assertEqual(method, 'GET')
            attempts.append(headers.get('Range'))
            start, end = (0, 512) if len(attempts) == 1 else (512, len(self.png))
            size = len(self.png)
            status = '206 Partial Content' if start else '200 OK'
            wire = (f'HTTP/1.1 {status}\r\nContent-Length: {size-start}\r\n'
                    f'X-Content-Sha256: {digest(self.png)}\r\nETag: "{digest(self.png)}"\r\n')
            if start:
                wire += f'Content-Range: bytes {start}-{size-1}/{size}\r\n'
            stream = BytesIO((wire + '\r\n').encode() + self.png[start:end])
            response = http.client.HTTPResponse(SimpleNamespace(makefile=lambda mode: stream))
            response.begin()
            return response

        def cli(recover):
            context = dict(workspace=str(self.workspace), stateDir=str(self.state), operationId='job-0',
                           binding=dict(projectId='project', requestId='request'))
            envelope = dict(tool='image_generate', arguments=dict(self.input, outputPath='out-0.png'), context=context)
            argv = ['tool.py', '--request', '-'] + (['--recover-only'] if recover else [])
            with patch.dict(os.environ, OPENNOVA_SPARK_BRIDGE='1'), patch('sys.argv', argv), \
                    patch('sys.stdin', SimpleNamespace(buffer=BytesIO(json.dumps(envelope).encode()))), \
                    patch('sys.stdout', new_callable=StringIO) as out, patch('sys.stderr', new_callable=StringIO) as err:
                code = main()
            reply = json.loads(out.getvalue())
            self.assertEqual(code, 0 if reply['ok'] else 1)
            offsets = []
            for line in err.getvalue().splitlines():
                self.assertTrue(line.startswith('OPENNOVA_SPARK '))
                self.assertLessEqual(len(line), 256)
                event = json.loads(line.split(' ', 1)[1])
                self.assertEqual(event.pop('phase'), 'downloading')
                self.assertEqual(set(event), {'attempt', 'downloadedBytes', 'totalBytes', 'bytesPerSecond'})
                self.assertTrue(all(type(v) is int and 0 <= v < 2**53 for v in event.values()))
                self.assertEqual(event['attempt'], 0)
                self.assertEqual(event['totalBytes'], len(self.png))
                self.assertEqual(event['bytesPerSecond'] == 0, not offsets)
                offsets.append(event['downloadedBytes'])
            return reply['result'], offsets

        self.dispatch = dispatch
        first, offsets = cli(False)
        self.assertEqual((first['generation']['status'], offsets), ('queued', []))
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        pending, offsets = cli(True)
        self.assertEqual((pending['status'], pending['stage'], pending['generation']['status']),
                         ('pending', 'awaiting_provider', 'downloading'))
        self.assertEqual(pending['error'], {'code': 'spark_image_network_interrupted'})
        self.assertEqual(offsets, [0, 512])
        self.assertEqual(attempts, [None])
        directory = self.state / 'job-0'
        self.assertEqual((directory / 'spark-download.tmp').read_bytes(), self.png[:512])
        self.assertFalse((directory / 'provider.png').exists())
        self.assertFalse((self.workspace / 'out-0.png').exists())
        final, offsets = cli(True)
        self.assertEqual(offsets, [512, len(self.png)])
        self.assertEqual(attempts, [None, 'bytes=512-'])
        self.assertEqual(final['status'], 'completed')
        self.assertNotIn('error', final)
        self.assertEqual(final['generation']['taskId'], first['generation']['taskId'])
        self.assertEqual((directory / 'provider.png').read_bytes(), self.png)
        self.assertFalse((directory / 'spark-download.tmp').exists())
        self.assertEqual([method for method, _ in self.requests].count('PUT'), 1)

    def test_download_transport_codes_are_sanitized_and_never_retried_in_python(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        original = self.dispatch
        secret = 'private-message-' + CONFIG['token']
        stalled = Reply(b'', headers={'Content-Length': str(len(self.png))})
        stalled.read = Mock(side_effect=TimeoutError(secret))
        for value, code in (
                (TimeoutError(secret), 'spark_image_connect_timeout'),
                (stalled, 'spark_image_download_timeout'),
                (ConnectionResetError(secret), 'spark_image_network_interrupted'),
                (http.client.RemoteDisconnected(secret), 'spark_image_network_interrupted'),
                (Reply({}, 502), 'spark_image_service_unavailable'),
                (Reply({'error': 'service_unavailable'}, 503), 'spark_image_service_unavailable'),
                (Reply({}, 504), 'spark_image_service_unavailable'),
                (Reply({'error': 'auth_unavailable'}, 503), 'spark_api_forbidden'),
                (Reply({}, 507), 'spark_api_storage_full'),
                (Reply({}, 401), 'spark_api_unauthorized'),
                (Reply({}, 403), 'spark_api_forbidden'),
                (Reply({}, 429), 'spark_api_rate_limited'),
                (Reply({}, 416), 'spark_api_invalid_response'),
                (Reply({}, 302), 'spark_api_invalid_response'),
                (ssl.SSLCertVerificationError(secret), 'spark_api_certificate_error'),
                (ssl.SSLError(secret), 'spark_api_invalid_response'),
                (http.client.BadStatusLine(secret), 'spark_api_invalid_response')):
            def dispatch(method, path, body, headers):
                if '/outputs/' not in path:
                    return original(method, path, body, headers)
                if isinstance(value, Exception):
                    raise value
                return value

            with self.subTest(code=code, value=type(value).__name__), patch.object(self, 'dispatch', dispatch), \
                    patch.dict(os.environ, OPENNOVA_SPARK_BRIDGE='1'), patch('sys.stderr', new_callable=StringIO) as err:
                before = len(self.requests)
                pending = self.call(recover_only=True)
                self.assertEqual(pending['status'], 'pending')
                self.assertEqual(pending['generation']['status'], 'downloading')
                self.assertEqual(pending['error'], {'code': code})
                self.assertEqual([m for m, _ in self.requests[before:]], ['GET'] * 3)
                journal = (self.state / 'job-0/operation.json').read_text()
                self.assertNotIn(CONFIG['token'], journal + json.dumps(pending) + err.getvalue())
                self.assertFalse((self.workspace / 'out-0.png').exists())
        self.assertEqual(len(self.jobs), 1)

    def test_download_socket_disconnect_preserves_partial_when_http_closes_connection(self):
        # Exercise HTTPConnection's ownership transfer to HTTPResponse: once
        # the headers arrive, connection.sock is None but the body is live.
        api = self.client()
        api.image_output = {'bytes': 8, 'sha256': digest(b'12345678')}
        partial = self.state / 'wire.tmp'
        self.state.mkdir()
        for index, (reply, body) in enumerate((
                (b'200 OK\r\nContent-Length: 8', b'123'),
                (b'206 Partial Content\r\nContent-Range: bytes 3-7/8\r\nContent-Length: 5', b'45678'))):
            one, two = socket.socketpair()
            with one, two:
                two.sendall(b'HTTP/1.1 ' + reply + b'\r\nConnection: close\r\n\r\n' + body)
                two.shutdown(socket.SHUT_WR)
                connection = http.client.HTTPConnection('offline.invalid')
                connection.connect = Mock(side_effect=lambda: setattr(connection, 'sock', one))
                with patch.object(http.client, 'HTTPSConnection', return_value=connection):
                    if index:
                        api.download('original-job', 0, partial, 8)
                    else:
                        with self.assertRaisesRegex(spark_api.ApiError, 'spark_image_network_interrupted'):
                            api.download('original-job', 0, partial, 8)
                        self.assertEqual(partial.read_bytes(), b'123')
                connection.connect.assert_called_once_with()
                self.assertEqual(b'Range: bytes=3-' in two.recv(1024), bool(index))
        self.assertEqual(partial.read_bytes(), b'12345678')

    def test_download_window_and_incomplete_read_preserve_bytes_for_caller_recovery(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        original = self.dispatch
        clock = SimpleNamespace(monotonic=Mock(return_value=0))
        partial = self.state / 'job-0/spark-download.tmp'

        def dispatch(method, path, body, headers):
            response = original(method, path, body, headers)
            if '/outputs/' in path:
                if 'Range' not in headers:
                    def expired(n):
                        clock.monotonic.return_value = 146
                        return self.png[:100]
                    response.read = expired
                else:
                    response.read = Mock(side_effect=http.client.IncompleteRead(self.png[100:125]))
            return response

        with patch.object(self, 'dispatch', dispatch), patch.object(spark_api, 'time', clock):
            item = self.call(recover_only=True)
            self.assertEqual(item['error']['code'], 'spark_image_download_timeout')
            self.assertEqual(partial.read_bytes(), self.png[:100])
            item = self.call(recover_only=True)
            self.assertEqual(item['error']['code'], 'spark_image_network_interrupted')
            self.assertEqual(partial.read_bytes(), self.png[:125])
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(self.ranges, [(0, 0), (0, 100), (0, 125)])
        self.assertEqual(len(self.jobs), 1)

    def test_download_legacy_pending_receipt_resumes_by_get_only(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        self.lose_download = True
        self.call(recover_only=True)
        journal = self.state / 'job-0/operation.json'
        saved = json.loads(journal.read_text())
        saved.pop('sparkDownload')
        saved['error']['code'] = 'spark_api_unavailable'
        journal.write_text(json.dumps(saved))
        with patch.dict(os.environ, OPENNOVA_SPARK_BRIDGE='0'), patch('sys.stderr', new_callable=StringIO) as err:
            self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(err.getvalue(), '')
        self.assertEqual(self.ranges, [(0, 0), (0, 512)])
        self.assertEqual(sum(m == 'PUT' for m, _ in self.requests), 1)

    def test_download_interrupted_before_pending_reply_keeps_pinned_receipt(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        original = self.dispatch

        def interrupt(method, path, body, headers):
            response = original(method, path, body, headers)
            if '/outputs/' in path:
                response.read = Mock(side_effect=[self.png[:512], KeyboardInterrupt])
            return response

        with patch.object(self, 'dispatch', interrupt), self.assertRaises(KeyboardInterrupt):
            self.call(recover_only=True)
        folder = self.state / 'job-0'
        journal = json.loads((folder / 'operation.json').read_text())
        self.assertEqual(journal['sparkDownload'], self.output)
        self.assertEqual((journal['status'], journal['stage'], journal['generation']['status']),
                         ('pending', 'awaiting_provider', 'downloading'))
        self.assertEqual((folder / 'spark-download.tmp').read_bytes(), self.png[:512])
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(self.ranges, [(0, 0), (0, 512)])
        self.assertEqual(len(self.jobs), 1)

    def test_download_complete_staging_only_publishes_after_hash_check(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        partial = self.state / 'job-0/spark-download.tmp'
        for wrong in (b'x' * len(self.png), self.png + b'x'):
            partial.write_bytes(wrong)
            item = self.call(recover_only=True)
            self.assertEqual(item['error']['code'], 'spark_image_output_mismatch')
            self.assertFalse((self.workspace / 'out-0.png').exists())
            self.assertFalse(partial.exists())
        partial.write_bytes(self.png)
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertFalse(partial.exists())
        self.assertFalse(self.ranges)
        self.assertEqual(len(self.jobs), 1)

    def test_download_local_write_failure_is_not_a_network_retry(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        stage = self.state / 'job-0/spark-download.tmp'
        untouched = self.root / 'private'
        untouched.write_bytes(b'unchanged')
        stage.symlink_to(untouched)
        item = self.call(recover_only=True)
        self.assertEqual(item['status'], 'failed')
        self.assertEqual(item['error']['code'], 'image_generation_io_error')
        self.assertEqual(untouched.read_bytes(), b'unchanged')
        self.assertFalse(self.ranges)
        self.assertFalse((self.workspace / 'out-0.png').exists())

    def test_download_rejects_range_framing_conflicts_without_appending(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        size = len(self.png)
        partial = self.state / 'job-0/spark-download.tmp'
        original = self.dispatch
        for start, status, changed in (
                (0, 206, {}), (0, 200, {'Content-Range': f'bytes 0-{size-1}/{size}'}),
                (0, 200, {'Content-Length': str(size+1)}), (0, 200, {'Content-Encoding': 'gzip'}),
                (512, 200, {}), (512, 206, {'Content-Range': None}),
                (512, 206, {'Content-Range': f'bytes 511-{size-1}/{size}'}),
                (512, 206, {'Content-Range': f'bytes 512-{size-1}/{size+1}'}),
                (512, 206, {'Content-Length': str(size)}), (512, 206, {'Transfer-Encoding': 'chunked'})):
            def dispatch(method, path, body, headers):
                if '/outputs/' not in path:
                    return original(method, path, body, headers)
                self.assertEqual(headers.get('Range'), 'bytes=512-' if start else None)
                meta = {'Content-Length': str(size-start)}
                if start:
                    meta['Content-Range'] = f'bytes {start}-{size-1}/{size}'
                return Reply(self.png[start:], status, {**meta, **changed})
            with self.subTest(start=start, status=status, changed=changed), patch.object(self, 'dispatch', dispatch):
                partial.write_bytes(self.png[:start])
                item = self.call(recover_only=True)
                self.assertEqual(item['error']['code'], 'spark_api_invalid_response')
                self.assertEqual(partial.read_bytes(), self.png[:start])
                self.assertFalse((self.workspace / 'out-0.png').exists())
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(len(self.jobs), 1)

    def test_download_retains_verified_output_across_identity_and_receipt_changes(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        self.lose_download = True
        self.assertEqual(self.call(recover_only=True)['generation']['status'], 'downloading')
        with patch.dict(self.config, userId='different'):
            self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_api_identity_changed')
        with patch.dict(self.config, token='invalid'):
            self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_api_disconnected')
        with patch.object(self, 'dispatch', return_value=Reply({}, 503)):
            self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_service_unavailable')
        for change in ({'sha256': '2'*64}, {'bytes': len(self.png)+1}, {'status': 'queued'}):
            with patch.dict(self.receipt, **change):
                self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_receipt_mismatch')
        self.assertEqual(self.ranges, [(0, 0)])
        self.assertEqual(self.call(recover_only=True)['status'], 'completed')
        self.assertEqual(self.ranges, [(0, 0), (0, 512)])
        self.assertEqual(len(self.jobs), 1)

    def test_corrupt_download_evidence_is_never_a_temporary_failure(self):
        self.call()
        self.receipt.update(status='succeeded', samplingSize='2048x2048', **self.output)
        original = self.dispatch
        headers = {'Content-Length': str(len(self.png))}
        for response in (Reply({'error': 'output_corrupt'}, 503),
                         Reply(self.png, headers={**headers, 'X-Content-Sha256': '0'*64}),
                         Reply(self.png, headers={**headers, 'ETag': '"other"'}),
                         Reply(self.png[:-1]+b'x', headers=headers)):
            def dispatch(method, path, body, request_headers):
                if '/outputs/' in path:
                    return response
                return original(method, path, body, request_headers)
            with patch.object(self, 'dispatch', dispatch):
                item = self.call(recover_only=True)
            self.assertEqual(item['status'], 'failed')
            self.assertEqual(item['error']['code'], 'spark_image_output_mismatch')
            self.assertFalse((self.state / 'job-0/provider.png').exists())
            self.assertFalse((self.workspace / 'out-0.png').exists())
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
        before = len(self.requests)
        for i in range(2):
            if i == 1:
                self.lose_download = True
                pending = self.call(i, recover_only=True)
                self.assertEqual(pending['generation']['seriesIndex'], 1)
                self.assertEqual(pending['error']['code'], 'spark_image_network_interrupted')
            result = self.call(i, recover_only=True)
            self.assertEqual(result['status'], 'completed', result)
            self.assertEqual(result['generation']['remoteCalls'], int(i == 0))
            self.assertEqual(result['generation']['samplingSize'], '2048x2048')
            self.assertEqual((result['artifact']['width'], result['artifact']['height']), (320, 320))
        self.assertEqual(self.call(2, recover_only=True)['error']['code'], 'spark_image_memory_pressure')
        self.assertEqual(self.ranges, [(0, 0), (1, 0), (1, 512)])
        self.assertTrue(all(method == 'GET' for method, _ in self.requests[before:]))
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
