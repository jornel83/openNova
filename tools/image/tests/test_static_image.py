"""Host-only Seedream canvas, inputs and synchronous receipt recovery. Offline fixtures only."""
import base64
from contextlib import redirect_stdout
from hashlib import sha256
from io import BytesIO, StringIO
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from PIL import Image

from tools.image import tool
from tools.image.providers import ark_provider as ark
from tools.image.schema import ContractError


def picture(size, fmt='PNG', **kw):
    stream = BytesIO()
    image = Image.new('RGB', size, 'white')
    w, h = size
    for point, color in [((0, 0), 'red'), ((w-32, 0), 'blue'), ((0, h-32), 'green'), ((w-32, h-32), 'black')]:
        x, y = point
        image.paste(color, (x, y, x+32, y+32))
    image.save(stream, fmt, **kw)
    return stream.getvalue()


def reply(raw):
    return ark.APIResponse(dict(data=[dict(b64_json=base64.b64encode(raw).decode())],
                                usage=dict(generated_images=1, unknown='redact')),
                           'receipt-1', 200)


class Crash(BaseException):
    pass


class StaticImageTests(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.project = base / 'project'
        self.project.mkdir()
        self.state = base / 'state'
        self.context = dict(base_dir=self.project, state_dir=self.state, operation_id='static',
                            binding=dict(projectId='p', requestId='r'), static_image=True)
        self.args = dict(mode='create', prompt='柚子气泡水', outputPath='image.png', size='1536x2048',
                         width=888, height=1184, provider='ark', model=ark.IMAGE_MODEL, watermark=False)
        self.credential = ark.Credential('mock-only-secret', 'mock')
        self.resolve = self.enterContext(patch.object(ark, 'resolve_credential', return_value=self.credential))
        self.mock = Mock()
        self.ark_class = ark.ArkClient
        self.factory = self.enterContext(patch.object(ark, 'ArkClient', return_value=self.mock))
        self.enterContext(patch('socket.getaddrinfo', side_effect=AssertionError('DNS forbidden')))
        self.enterContext(patch('socket.create_connection', side_effect=AssertionError('network forbidden')))

    def call(self, **ctx):
        return tool.invoke('image_generate', self.args, **{**self.context, **ctx})

    def references(self, *items):
        hashes = {}
        for i, data in enumerate(items):
            name = 'input-%d.png' % i
            (self.project / name).write_bytes(data)
            hashes[name] = sha256(data).hexdigest()
        self.args.update(mode='edit', references=list(hashes))
        self.context['expected_reference_hashes'] = hashes

    def test_real_adapter_with_mocked_post_and_cdn_jpeg(self):
        raw = picture((1536, 2048), 'JPEG', quality=96)
        url = 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/example.jpg?secret=private'
        body = dict(data=[dict(url=url, size='1536x2048')], usage=dict(generated_images=1))
        response = BytesIO(json.dumps(body).encode())
        response.status = 200
        response.headers = {'x-request-id': 'request-22', 'Content-Type': 'application/json'}
        opener = Mock()
        opener.open.return_value = response
        cdn = Mock()
        stream = BytesIO(raw)
        stream.status = 200
        stream.getheader = {'Content-Length': str(len(raw))}.get
        cdn.getresponse.return_value = stream
        resolver = Mock(return_value=[(None, None, None, None, ('8.8.8.8', 443))])
        self.factory.return_value = self.ark_class(self.credential, opener=opener, resolver=resolver,
                                                    connection_factory=Mock(return_value=cdn))
        done = self.call()
        self.assertEqual(done['status'], 'completed', done)
        self.assertEqual(self.call(recover_only=True), done)
        opener.open.assert_called_once()
        req = opener.open.call_args.args[0]
        self.assertEqual((req.method, req.full_url), ('POST', ark.API_BASE + '/images/generations'))
        self.assertEqual(json.loads(req.data), dict(model=ark.IMAGE_MODEL, size='1536x2048', watermark=False,
                         prompt='柚子气泡水', background='opaque', output_format='png', response_format='url'))
        cdn.request.assert_called_once()
        self.assertEqual(cdn.request.call_args.args, ('GET', '/example.jpg?secret=private'))
        self.assertNotIn('Authorization', cdn.request.call_args.kwargs['headers'])
        gen = done['generation']
        self.assertEqual((gen['status'], gen['remoteCalls'], gen['requestId']), ('succeeded', 1, 'request-22'))
        source = gen['sourceArtifact']
        self.assertEqual((source['format'], source['width'], source['height']), ('jpeg', 1536, 2048))
        self.assertEqual(Path(source['path']).read_bytes(), raw)
        self.assertEqual(Path(source['path']).suffix, '.jpg')
        with Image.open(done['artifact']['path']) as image:
            self.assertEqual((image.format, image.size), ('PNG', (888, 1184)))
            rgb = image.convert('RGB')
            self.assertGreater(rgb.getpixel((0, 0))[0], 245)
            self.assertLess(rgb.getpixel((0, 0))[1], 10)
            self.assertGreater(rgb.getpixel((887, 0))[2], 245)
            self.assertLess(max(rgb.getpixel((887, 1183))), 10)
            self.assertLess(abs(rgb.getpixel((0, 1183))[1]-128), 10)
        journals = ''.join(path.read_text() for path in self.state.rglob('*.json'))
        for value in (self.credential.secret, url, 'secret=private', 'data:image/'):
            self.assertNotIn(value, journals)

    def test_four_references_keep_order_pixels_and_frozen_hashes_on_recovery(self):
        shapes = [(300, 400), (480, 240), (111, 290), (800, 600)]
        originals = [picture(size) for size in shapes]
        self.references(*originals)
        self.mock.create_image.return_value = reply(picture((1536, 2048)))

        def interrupt(stage):
            if stage == 'after_reserve':
                for name in self.args['references']:
                    (self.project / name).unlink()
            if stage == 'after_response':
                raise Crash

        with self.assertRaises(Crash):
            self.call(hook=interrupt)
        self.resolve.side_effect = AssertionError('recovery must not request a credential')
        done = self.call(recover_only=True)
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['generation']['usage'], {'generated_images': 1})
        self.mock.create_image.assert_called_once()
        sent = self.mock.create_image.call_args.args[0]
        self.assertEqual([base64.b64decode(item.split(',')[1]) for item in sent['image']], originals)
        self.assertEqual([item['sha256'] for item in done['inputs']], [sha256(data).hexdigest() for data in originals])
        self.args['references'].reverse()
        with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
            self.call(recover_only=True)

    def test_all_workbench_canvases_deliver_the_exact_native_pixels(self):
        for width, height in ((1536, 2048), (2048, 2048), (2048, 1536), (1152, 2048), (2048, 1152)):
            size = f'{width}x{height}'
            with self.subTest(size=size):
                self.args.update(size=size, width=width, height=height, outputPath=f'{size}.png')
                raw = picture((width, height))
                self.mock.create_image.return_value = reply(raw)
                result = self.call(operation_id=size)
                self.assertEqual(result['status'], 'completed', result)
                self.assertEqual(self.mock.create_image.call_args.args[0]['size'], size)
                self.assertEqual(result['generation']['sourceArtifact']['sha256'], sha256(raw).hexdigest())
                with Image.open(BytesIO(raw)) as original, Image.open(result['artifact']['path']) as output:
                    self.assertEqual(output.size, original.size)
                    self.assertEqual(output.convert('RGB').tobytes(), original.tobytes())

    def test_frozen_input_limits_and_cancel_make_no_post(self):
        self.references(picture((300, 400)), picture((320, 290)))
        with patch('tools.image.generation.MAX_TOTAL_BYTES', 100):
            self.assertEqual(self.call()['error']['code'], 'inputs_too_large')
        with patch('tools.image.operations.MAX_INPUT_BYTES', 100):
            self.assertEqual(self.call(operation_id='one')['error']['code'], 'invalid_source_size_or_type')
        self.args['references'] *= 6
        with self.assertRaisesRegex(ContractError, 'invalid_arguments'):
            self.call(operation_id='many')
        self.args['references'] = self.args['references'][:2]
        cancelled = self.call(operation_id='stop', cancel_check=lambda: True)
        self.assertEqual(cancelled['status'], 'cancelled')
        self.assertEqual(cancelled['generation']['remoteCalls'], 0)
        self.mock.create_image.assert_not_called()

    def test_recovery_verifies_native_source_before_local_publication(self):
        self.mock.create_image.return_value = reply(picture((1536, 2048)))

        def interrupt(stage):
            if stage == 'after_response':
                raise Crash

        with self.assertRaises(Crash):
            self.call(hook=interrupt)
        (self.state / 'static' / 'provider.png').write_bytes(picture((2048, 1536)))
        failed = self.call(recover_only=True)
        self.assertEqual(failed['error']['code'], 'committed_artifact_changed')
        self.assertFalse((self.project / 'image.png').exists())
        self.mock.create_image.assert_called_once()

    def test_single_reference_exif_is_applied_before_exact_ratio_and_dispatch(self):
        exif = Image.Exif()
        exif[274] = 6
        raw = picture((400, 300), exif=exif)
        self.references(raw)
        self.mock.create_image.return_value = reply(picture((1536, 2048)))
        done = self.call()
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['inputs'][0]['sha256'], sha256(raw).hexdigest())
        data = self.mock.create_image.call_args.args[0]['image']
        self.assertTrue(data.startswith('data:image/png;base64,'))
        with Image.open(BytesIO(base64.b64decode(data.split(',')[1]))) as seen:
            self.assertEqual(seen.size, (300, 400))
            self.assertEqual(seen.getpixel((299, 0)), (255, 0, 0))
            self.assertEqual(seen.getpixel((0, 399)), (0, 0, 0))

    def test_invalid_geometry_or_unbound_references_make_no_request(self):
        for size in ('2K', '1K', '01536x2048', '128x128', '1024x1024', None):
            with self.subTest(size=size), self.assertRaisesRegex(ContractError, 'unsupported_seedream_size'):
                if size:
                    self.args['size'] = size
                else:
                    self.args.pop('size')
                self.call()
        self.args['size'] = '1536x2048'
        self.references(picture((299, 400)))
        result = self.call()
        self.assertEqual(result['error']['code'], 'seedream_reference_size_mismatch')
        self.assertEqual(result['generation']['remoteCalls'], 0)
        self.references(picture((300, 400)), picture((240, 240)))
        with self.assertRaisesRegex(ContractError, 'invalid_host_context'):
            self.call(expected_reference_hashes={'input-0.png': self.context['expected_reference_hashes']['input-0.png']})
        (self.project / 'input-1.png').write_bytes(picture((320, 160)))
        changed = self.call(operation_id='new')
        self.assertEqual(changed['error']['code'], 'reference_version_changed')
        self.resolve.assert_not_called()
        self.mock.create_image.assert_not_called()

    def test_wrong_native_geometry_keeps_receipt_and_actual_image_without_publish_or_repost(self):
        for i, size in enumerate(((768, 1024), (1536, 2047), (2048, 1536), (1024, 1024))):
            with self.subTest(size=size):
                raw = picture(size, 'JPEG' if i % 2 else 'PNG')
                response = reply(raw)
                response.body['data'][0]['size'] = '1536x2048'
                self.mock.create_image.return_value = response
                ctx = dict(operation_id='mismatch-%d' % i)
                rejected = self.call(**ctx)
                self.assertEqual(rejected['status'], 'failed')
                self.assertEqual(rejected['error']['code'], 'seedream_image_size_mismatch')
                gen = rejected['generation']
                self.assertEqual((gen['status'], gen['remoteCalls'], gen['requestId']), ('responded', 1, 'receipt-1'))
                self.assertEqual(Path(gen['sourceArtifact']['path']).read_bytes(), raw)
                self.assertFalse((self.project / 'image.png').exists())
                self.assertEqual(self.call(**ctx), rejected)
                self.assertEqual(self.call(**ctx, recover_only=True), rejected)
        self.assertEqual(self.mock.create_image.call_count, 4)

    def test_submission_fence_rejections_and_delivery_errors(self):
        for i, (outcome, stage) in enumerate([(True, 'unknown'), (False, 'rejected')]):
            self.mock.create_image.side_effect = ark.ProviderError('mock_error', request_id='id',
                                                                    outcome_unknown=outcome)
            failed = self.call(operation_id=f'op-{i}')
            self.assertEqual((failed['generation']['status'], failed['generation']['remoteCalls']), (stage, 1))
            self.assertEqual(self.call(operation_id=f'op-{i}', recover_only=True), failed)
        self.mock.create_image.side_effect = None
        self.mock.create_image.return_value = ark.APIResponse({'data': [{'url':'redacted'}]}, 'id', 200)
        self.mock.download_image.side_effect = ark.ProviderError('download_incomplete')
        delivery = self.call()
        self.assertEqual(delivery['generation']['status'], 'responded')
        self.assertEqual(self.call(recover_only=True), delivery)
        self.assertEqual(self.mock.create_image.call_count, 3)

    def test_context_flag_is_private_and_not_replayable_across_versions(self):
        self.mock.create_image.return_value = reply(picture((1536, 2048)))
        with self.assertRaisesRegex(ContractError, 'invalid_arguments'):
            tool.invoke('image_generate', dict(self.args, staticImage=True), **self.context)
        for patch_args in ({'static_image':1}, {'binding':{}}, {'binding':{'projectId':'p'}}):
            with self.assertRaisesRegex(ContractError, 'invalid_host_context'):
                self.call(**patch_args)
        with self.assertRaisesRegex(ContractError, 'invalid_host_context'):
            tool.invoke('image_generate', dict(self.args, provider='spark', model='minimax-h3-image'), **self.context)
        self.mock.create_image.assert_not_called()
        old = self.call(static_image=False)
        with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
            self.call(recover_only=True)
        self.assertEqual(self.call(recover_only=True, static_image=False), old)
        self.mock.create_image.assert_called_once()

    def test_private_cli_envelope_is_boolean_and_never_forwarded(self):
        self.mock.create_image.return_value = reply(picture((1536, 2048)))
        context = dict(operationId='cli', workspace=str(self.project), stateDir=str(self.state),
                       binding=self.context['binding'])
        for flag in (False, 1, 'true', None, True):
            envelope = dict(tool='image_generate', arguments=self.args, context=dict(context, staticImage=flag))
            stdin = SimpleNamespace(buffer=BytesIO(json.dumps(envelope).encode()))
            with patch.object(sys, 'argv', ['tool.py', '--request', '-']), patch.object(sys, 'stdin', stdin), \
                    redirect_stdout(StringIO()) as output:
                tool.main()
            body = json.loads(output.getvalue())
            if flag is True:
                self.assertTrue(body['ok'], body)
                self.assertNotIn('staticImage', self.mock.create_image.call_args.args[0])
            else:
                self.assertEqual(body['error']['code'], 'invalid_host_context')
        self.mock.create_image.assert_called_once()
