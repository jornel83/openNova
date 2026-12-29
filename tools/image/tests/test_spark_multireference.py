"""Exercise trusted multi-input Spark edits with frozen files and an offline worker."""
import hashlib
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

from tools import spark_transport
from tools.image.operations import OperationError
from tools.image.providers import spark_provider as spark
from tools.image.schema import ContractError, normalize
from tools.image.tool import invoke


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class IndependentEncodingTest(unittest.TestCase):
    def encode(self, source, fmt='PNG', **opts):
        data = BytesIO()
        source.save(data, fmt, **opts)
        packet = spark.prepare_independent_reference(data)
        self.assertEqual(packet[24:26], b'\x08\x02')  # PNG IHDR: 8-bit truecolour
        result = self.enterContext(Image.open(BytesIO(packet)))
        self.assertEqual((result.mode, result.info), ('RGB', {}))
        return result

    def test_grid_uses_integer_coverage_and_rejects_infeasible_shapes(self):
        for size, grid in [((567, 800), (544, 768)), ((888, 1184), (576, 768)),
                           ((15, 15), (576, 576)), ((6000, 6000), (576, 576)),
                           ((1500, 3500), (576, 1344))]:
            for src, expected in [(size, grid), (size[::-1], grid[::-1])]:
                self.assertEqual(spark.reference_grid(*src), expected)
        for bad in [(14, 14), (16385, 16385), (6000, 6001), (1500, 3501), (500, 520),
                    (True, 800), (567.0, 800), (567, '800')]:
            with self.subTest(bad=bad), self.assertRaises(OperationError):
                spark.reference_grid(*bad)

    def test_fractional_last_row_is_normalized_by_its_actual_support(self):
        source = Image.new('RGBA', (567, 800), (12, 34, 56, 0))
        source.paste((0, 255, 0, 255), (0, 0, 567, 1))
        source.paste((0, 0, 255, 255), (0, 799, 567, 800))
        for x in (0, 566):
            source.putpixel((x, 0), (255, 0, 0, 255))
            source.putpixel((x, 799), (0, 0, 0, 255))
        source.putpixel((283, 400), (0, 0, 0, 128))
        out = self.encode(source)
        self.assertEqual(out.size, (544, 768))
        for x in (0, 543):
            self.assertGreater(out.getpixel((x, 0))[0], 240)
            self.assertEqual(out.getpixel((x, 767)), (0, 0, 10))
        self.assertEqual(out.getpixel((272, 0)), (10, 255, 10))
        self.assertEqual(out.getpixel((272, 5)), (255, 255, 255))
        self.assertNotEqual(out.getpixel((272, 384)), (255, 255, 255))
        self.assertEqual(out.getpixel((272, 766)), (150, 150, 255))
        self.assertEqual(out.getpixel((272, 767)), (0, 0, 255))
        rotated = self.encode(source.transpose(Image.Transpose.TRANSPOSE))
        self.assertEqual(rotated.tobytes(), out.transpose(Image.Transpose.TRANSPOSE).tobytes())

    def test_large_source_preserves_every_input_pixel_in_both_axes(self):
        # The four corner samples integrate 25 pixels each. A single black
        # pixel at the outermost edge must still contribute exactly 1/25.
        source = Image.new('RGB', (2880, 2880), 'white')
        for x in (0, 2879):
            for y in (0, 2879):
                source.putpixel((x, y), (0, 0, 0))
        out = self.encode(source)
        self.assertEqual(out.size, (576, 576))
        self.assertEqual(dict(out.getcolors()), {4: (245, 245, 245), 576**2-4: (255, 255, 255)})

    def test_exif_normalized_before_sampling_and_transparency_removed(self):
        source = Image.new('RGB', (768, 576), 'blue')
        source.paste('red', (0, 0, 32, 32))
        exif = Image.Exif()
        exif[274], exif[315] = 6, 'private'
        for fmt in ('JPEG', 'PNG'):
            image = self.encode(source, fmt, exif=exif)
            self.assertEqual(image.size, (576, 768))
            self.assertGreater(image.getpixel((570, 5))[0], 240)
        keyed = self.encode(source, transparency=(255, 0, 0))
        self.assertEqual(keyed.getpixel((0, 0)), (255, 255, 255))
        self.assertEqual(keyed.getpixel((767, 575)), (0, 0, 255))
        exif[274] = 9
        with self.assertRaises(OperationError):
            self.encode(source, exif=exif)

    def test_white_preview_and_independent_reference_agree_on_eight_bit_keys_and_palette_alpha(self):
        indexed = Image.new('P', (576, 576), 0)
        indexed.putpalette([222, 0, 114, 0, 255, 0])
        indexed.putpixel((575, 575), 1)
        for source, opts in ((indexed, dict(transparency=bytes([0, 128]), bits=1)),
                             (Image.new('L', (576, 576), 33), dict(transparency=33)),
                             (Image.new('RGB', (576, 576), 'blue'), dict(transparency=(0, 0, 255)))):
            data = BytesIO()
            source.save(data, 'PNG', **opts)
            spark.check_reference_transparency(data.getvalue())
            with Image.open(data) as preview:
                spark.orient_reference(preview)
                rgb = spark.white_reference(preview)
            self.assertEqual(rgb.getpixel((0, 0)), (255, 255, 255))
            if source is indexed:
                self.assertEqual(rgb.getpixel((575, 575)), (127, 255, 127))
            self.assertEqual(rgb.tobytes(), self.encode(source, **opts).tobytes())


class MultiReferenceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.project = self.root / 'project'
        self.project.mkdir()
        self.inputs = [self.project / name for name in ('base.png', 'dress.png', 'window.png')]
        Image.new('RGB', (256, 256), 'red').save(self.inputs[0])
        exif = Image.Exif()
        exif[274] = 6
        Image.new('RGB', (1200, 800), 'blue').save(self.inputs[1], exif=exif)
        Image.new('RGB', (3500, 1500), 'white').save(self.inputs[2])
        self.hashes = {str(path): sha(path) for path in self.inputs}
        self.args = dict(provider='spark', mode='edit', prompt='图 1 换上图 2 的服装，参考图 3 的背景',
                         references=list(self.hashes), size=spark.SQUARE, width=1024, height=1024)
        self.context = dict(base_dir=self.project, state_dir=self.root / 'state', spark_edit_frame=True,
                            binding=dict(projectId='project', requestId='request'),
                            expected_reference_hashes=self.hashes)
        self.sent = self.downloads = 0
        self.enterContext(patch.object(spark_transport, 'run_ssh', side_effect=self.offline))

    def call(self, index=0, **kwargs):
        return invoke('image_generate', dict(self.args, outputPath=f'result-{index}.png'),
                      operation_id=f'edit-{index}', **{**self.context, **kwargs})

    def offline(self, host, command, *, body=None, output=None):
        if command == "printf '{}'":
            return {}
        if body:
            self.sent += 1
            self.assertNotIn(self.args['prompt'], command)
            with tarfile.open(fileobj=BytesIO(body)) as archive:
                job = json.loads(archive.extractfile('job.json').read())
                self.remote = self.root / job['id']
                self.remote.mkdir()
                for member in archive:
                    path = self.remote / member.name
                    self.assertTrue(path.resolve().is_relative_to(self.remote))
                    path.parent.mkdir(exist_ok=True)
                    path.write_bytes(archive.extractfile(member).read())
            self.state = dict(job, status='queued')
        elif output:
            self.downloads += 1
            output.write((self.remote / command.split()[-1]).read_bytes())
            return
        return self.state

    def run_worker(self):
        # Exercise actual job parsing, hash validation and publication. Only
        # the in-cluster GPU profile is substituted.
        (self.remote / 'profile/generate.py').write_text("""
from pathlib import Path
from PIL import Image
def run(task, prompt, refs, on_running, *, count=1, on_image=None, seed=None):
    on_running()
    Path('started').touch(exist_ok=False)
    if seed is not None:
        Path('seed').write_text(str(seed))
    Path('order').write_text(' '.join(r.name for r in refs))
    for i in range(count):
        path = Path(f'candidate-{i}.png')
        Image.new('RGB', (2048, 2048), (100+i, 32, 99)).save(path)
        if count == 1:
            return path
        on_image(i, path)
""")
        proc = subprocess.run([sys.executable, '-B', 'worker.py', 'run'], cwd=self.remote,
                              capture_output=True, check=True, timeout=15)
        self.state = json.loads(proc.stdout)

    def test_single_result_preserves_order_and_recovery_requires_every_digest(self):
        self.assertEqual(self.call()['status'], 'pending')
        self.assertNotIn('count', self.state)
        extras = [self.remote / name for name in ('reference-02.png', 'reference-03.png')]
        self.assertEqual(self.state['additionalReferenceSha256'], list(map(sha, extras)))
        with Image.open(extras[0]) as dress, Image.open(extras[1]) as window:
            self.assertEqual(dress.size, (768, 1152))
            self.assertNotIn('exif', dress.info)
            self.assertEqual(window.size, (1792, 768))
            self.assertEqual(window.getpixel((0, 0)), (255, 255, 255))
            self.assertEqual(window.getpixel((0, 384)), (255, 255, 255))
        self.run_worker()
        self.assertEqual((self.remote / 'order').read_text(), 'reference.png reference-02.png reference-03.png')
        digests = self.state.pop('additionalReferenceSha256')
        self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_receipt_mismatch')
        self.state['additionalReferenceSha256'] = digests[::-1]
        self.assertEqual(self.call(recover_only=True)['status'], 'unknown')
        self.assertEqual(self.downloads, 0)
        self.state['additionalReferenceSha256'] = digests
        done = self.call(recover_only=True)
        self.assertEqual(done['status'], 'completed')
        self.assertEqual([x['sha256'] for x in done['inputs']], list(self.hashes.values()))
        self.assertEqual(self.call(), done)
        self.assertEqual((self.sent, self.downloads), (1, 1))

    def test_single_seed_is_bound_to_submission_and_recovery(self):
        self.context['spark_seed'] = 1
        queued = self.call()
        self.assertEqual((queued['status'], queued['generation']['seed']), ('pending', 1))
        self.assertNotIn('count', self.state)
        self.assertEqual(self.state['seed'], 1)
        self.run_worker()
        self.assertEqual((self.remote / 'seed').read_text(), '1')
        self.state.pop('seed')
        for change in ({}, {'seed': None}, {'seed': True}, {'seed': 1.0}, {'seed': 2}):
            self.state.update(change)
            result = self.call(recover_only=True)
            self.assertEqual(result['error']['code'], 'spark_image_receipt_mismatch')
        self.assertEqual(self.downloads, 0)
        self.state['seed'] = 1
        done = self.call(recover_only=True)
        self.assertEqual((done['status'], done['generation']['seed']), ('completed', 1))
        self.assertEqual(self.call(), done)
        with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
            self.call(spark_seed=2)
        self.context.pop('spark_seed')
        with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
            self.call(recover_only=True)
        self.assertEqual((self.sent, self.downloads), (1, 1))

    def test_seeded_series_shares_first_seed_and_recovers_each_offset(self):
        first = 2_147_483_644
        series = dict(taskId='h3-image-' + 'b'*32, leaderOperationId='edit-0', count=4)
        self.context['spark_seed'] = first
        self.call(spark_series=dict(series, index=0))
        self.run_worker()
        self.assertEqual((self.remote / 'seed').read_text(), str(first))
        self.assertEqual([item['seed'] for item in self.state['outputs']], list(range(first, first + 4)))
        self.state['outputs'][3]['seed'] = 45
        result = self.call(spark_series=dict(series, index=0), recover_only=True)
        self.assertEqual(result['error']['code'], 'spark_image_receipt_mismatch')
        self.assertEqual(self.downloads, 0)
        self.state['outputs'][3]['seed'] = first + 3
        for i in range(4):
            slot = dict(series, index=i)
            done = self.call(i, spark_series=slot, recover_only=True)
            self.assertEqual((done['status'], done['generation']['seed']), ('completed', first + i))
            self.assertEqual(self.call(i, spark_series=slot), done)
        self.assertEqual((self.sent, self.downloads), (1, 4))

    def test_sixteen_inputs_four_outputs_share_one_frozen_job(self):
        self.args['references'] += [str(self.inputs[0])] * 13
        series = dict(taskId='h3-image-' + 'a'*32, leaderOperationId='edit-0', count=4)
        self.call(spark_series=dict(series, index=0))
        self.assertEqual(len(self.state['additionalReferenceSha256']), 15)
        for path in self.inputs:
            path.unlink()
        self.run_worker()
        self.assertEqual((self.remote / 'order').read_text().split()[-1], 'reference-16.png')
        for i in range(4):
            done = self.call(i, spark_series=dict(series, index=i), recover_only=True)
            self.assertEqual(done['status'], 'completed')
            self.assertEqual(len(done['inputs']), 16)
            self.assertEqual(done['generation']['remoteCalls'], int(i == 0))
        self.assertEqual((self.sent, self.downloads), (1, 4))
        self.args['references'].reverse()
        with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
            self.call(1, spark_series=dict(series, index=1), recover_only=True)

    def test_tampered_upload_never_starts_inference(self):
        self.call()
        (self.remote / 'reference-02.png').write_bytes(b'not the uploaded image')
        self.run_worker()
        self.assertEqual(self.state['status'], 'failed')
        self.assertFalse((self.remote / 'started').exists())
        self.assertEqual(self.call()['status'], 'failed')
        self.assertEqual((self.sent, self.downloads), (1, 0))

    def test_reference_too_wide_or_not_exactly_scalable_never_dispatches(self):
        for i, size in enumerate(((3600, 300), (1537, 1024), (2048, 877), (500, 520))):
            with self.subTest(size=size):
                Image.new('RGB', size, 'white').save(self.inputs[2])
                self.hashes[str(self.inputs[2])] = sha(self.inputs[2])
                result = self.call(i)
                self.assertEqual(result['error']['code'], 'unsupported_spark_reference_aspect_ratio')
                self.assertEqual(result['generation']['remoteCalls'], 0)
        self.assertEqual(self.sent, 0)

    def test_auxiliary_grid_limit_matches_the_selected_base_without_rounding(self):
        for units, native, allowed in [(18, spark.PORTRAIT, True), (19, spark.PORTRAIT, False),
                                        (19, '1536x2048', True), (24, spark.SQUARE, True), (25, spark.SQUARE, False)]:
            with self.subTest(units=units, native=native):
                source = self.inputs[1]
                pixels = units * 20, (units + 1) * 20
                Image.new('RGB', pixels, 'blue').save(source)
                if not allowed:
                    with self.assertRaisesRegex(ContractError, 'unsupported_spark_reference_aspect_ratio'):
                        spark.prepare_additional_reference(source, native)
                else:
                    data = spark.prepare_additional_reference(source, native)
                    with Image.open(BytesIO(data)) as loaded:
                        self.assertEqual(loaded.size, pixels)

    def test_multi_input_is_private_and_requires_checked_project_sources(self):
        for params in (dict(spark_edit_frame=False), dict(binding={}),
                       dict(expected_reference_hashes={str(self.inputs[0]): self.hashes[str(self.inputs[0])]})):
            with self.subTest(params=params), self.assertRaises(ContractError):
                self.call(**params)
        original = list(self.hashes)
        self.args['references'] = original * 6
        with self.assertRaisesRegex(ContractError, 'invalid_arguments'):
            self.call()
        public = dict(self.args, references=original * 4, outputPath='out.png')
        with self.assertRaisesRegex(ContractError, 'invalid_arguments'):
            normalize('image_generate', public, self.project)
        self.args['references'] = original
        self.hashes[str(self.inputs[1])] = '0' * 64
        self.assertEqual(self.call()['error']['code'], 'reference_version_changed')
        self.assertEqual(self.sent, 0)
