"""Independent H3 references with synthetic inputs, loopback API and a CPU-only profile."""
from contextlib import chdir
import json
import os
from pathlib import Path
import struct
from unittest.mock import patch
import zlib

import test_access as guests
import test_api as fixtures
import test_h3_api as native
import store
import worker
from tools.image.providers import spark_worker as supervisor

ENV = 'OPENNOVA_H3_IMAGE_REFERENCE'
POLICY = dict(version=1, sizes=list(native.INPUTS))
SIZE = '960x1280'
SPEC = dict(fixtures.CREATE, mode='reference', size=SIZE)
STUB = """
import hashlib
import json
from pathlib import Path

def run(run_id, prompt, reference_path, on_running, *, reference_mode, size, on_sampling,
        count=1, seed=42, on_image=None):
    assert reference_mode is True and run_id == Path.cwd().name
    job = json.loads(Path("job.json").read_text())
    assert count == job.get("count", 1) and seed == job.get("seed", 42)
    assert isinstance(reference_path, list) == ("additionalReferenceSha256" in job)
    refs = reference_path if isinstance(reference_path, list) else [reference_path]
    with Path('starts').open('x') as log:
        for path in refs:
            print(hashlib.sha256(path.read_bytes()).hexdigest(), file=log)
    on_running()
    for index in range(count):
        on_sampling(size)
        if on_image:
            on_image(index, Path('profile/test.png'))
    return Path('profile/test.png')
"""


def sample_png(*, depth=8, color=2, extra=None, after_idat=False, size=(544, 768)):
    """Build an RGB8 or deliberately nonstandard PNG without using an image codec."""
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data))

    width, height = size
    header = struct.pack('>IIBBBBB', width, height, depth, color, 0, 0, 0)
    channels = {0: 1, 2: 3, 6: 4}[color]
    rows = bytes(1 + width * channels * depth // 8) * height
    data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
    pixels = chunk(b'IDAT', zlib.compress(rows))
    metadata = chunk(*extra) if extra else b''
    return data + (pixels + metadata if after_idat else metadata + pixels) + chunk(b'IEND', b'')


class ReferenceTests(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, {ENV: store.encode(POLICY), native.ENV: store.encode(native.EMPTY)}))
        self.profile = self.image / 'spark_profile'
        (self.profile / 'generate.py').write_text(STUB)

    def reference(self, raw):
        self.assertTrue(self.upload(raw)['complete'])
        return store.digest(raw)

    def test_separate_rollout_fails_closed_even_with_all_edit_and_multi_sizes(self):
        os.environ[native.ENV] = store.encode(native.ALL)
        ref = self.reference(fixtures.png(512, 512))
        spec = dict(SPEC, references=[ref])
        invalid = [None, {}, dict(POLICY, version=True), dict(POLICY, version=2), dict(POLICY, extra=True),
                   dict(POLICY, sizes=[]), dict(POLICY, sizes=[SIZE, SIZE]), dict(POLICY, sizes=[SIZE, '512x512']),
                   dict(POLICY, sizes=SIZE), dict(POLICY, sizes=[{}])]
        for raw in [None, '{', '{"version":1,' + store.encode(POLICY)[1:], *map(store.encode, invalid)]:
            with self.subTest(policy=raw):
                if raw is None:
                    os.environ.pop(ENV)
                else:
                    os.environ[ENV] = raw
                caps = self.request(guests.CAPS)
                self.assertNotIn('h3ImageReference', caps)
                self.assertEqual(caps['h3ImageNative'], native.ALL)
                self.assertEqual(caps['h3Image'], native.LEGACY)
                self.assertEqual(self.put(spec, status=422)['error'], 'unsupported_h3_size')
                self.put(dict(spec, references=[ref, ref]), status=422)
        os.environ[ENV] = store.encode(dict(version=1, sizes=[SIZE]))
        self.put(dict(spec, size='864x1536'), status=422)
        self.put(dict(spec, mode='edit'), status=422)
        self.assertEqual(self.put(spec)['mode'], 'reference')

    def test_all_ten_canvases_accept_the_same_square_without_enabling_edit_or_create(self):
        caps = self.request(guests.CAPS)
        self.assertEqual(caps['h3ImageReference'], POLICY)
        self.assertEqual(caps['h3ImageNative'], native.EMPTY)
        self.assertEqual(caps['h3Image'], native.EMPTY)
        ref = self.reference(fixtures.png(512, 512))
        self.put(dict(fixtures.CREATE, size=SIZE), status=422)
        self.put(dict(SPEC, mode='edit', references=[ref, ref]), status=422)
        for i, size in enumerate(POLICY['sizes']):
            with self.subTest(size=size):
                url = '/v1/jobs/h3-image-' + f'{i:032x}'
                spec = dict(SPEC, size=size, references=[ref])
                receipt = self.put(spec, path=url)
                self.assertEqual(receipt, dict(id=url.split('/')[-1], mode='reference', status='queued',
                                               size=size, referenceSha256=ref,
                                               promptSha256=store.digest(spec['prompt'].encode())))
                self.assertEqual(self.request(url + '/cancel', 'POST')['status'], 'cancelled')

    def test_reference_requires_explicit_size_one_to_four_inputs_and_valid_seed_and_count(self):
        ref = self.reference(fixtures.png(512, 512))
        spec = dict(SPEC, references=[ref])
        self.put(dict(fixtures.CREATE, mode='reference', references=[ref]), status=400)
        for changes in (dict(references=[]), dict(references=[ref]*5), dict(references=[ref, 'bad']),
                        dict(size=None), dict(size='960X1280'), dict(size='544x768'), dict(mode='character'),
                        dict(referenceMode=True), dict(samplingSize=SIZE), dict(count=True), dict(count=1),
                        dict(count=5), dict(seed=True), dict(seed=0), dict(seed=2147483645)):
            with self.subTest(changes=changes):
                self.put(dict(spec, **changes), status=400)
        self.assertEqual(self.request(guests.CAPS)['queued'], 0)

    def test_every_position_requires_normalized_rgb8_on_the_exact_grid(self):
        good = self.reference(fixtures.png(256, 256))
        for width, height in ((567, 800), (544, 767), (513, 512), (608, 608), (576, 1376),
                              (1824, 576), (576, 1824), (224, 256)):
            with self.subTest(size=(width, height)):
                bad = self.reference(fixtures.png(width, height))
                for refs in ([bad], [good, bad], [good, good, bad], [good]*3 + [bad]):
                    result = self.put(dict(SPEC, references=refs), status=422)
                    self.assertEqual(result['error'], 'invalid_reference_size')
        orientation = bytes.fromhex('49492a0008000000010012010300010000000600000000000000')
        for options in (dict(color=6), dict(color=0), dict(depth=16), dict(extra=(b'tRNS', bytes(6))),
                        dict(extra=(b'eXIf', orientation))):
            with self.subTest(options=options):
                bad = self.reference(sample_png(**options))
                for refs in ([bad], [good, bad]):
                    self.assertEqual(self.put(dict(SPEC, references=refs), status=422)['error'], 'invalid_png')
        self.assertEqual(self.request(guests.CAPS)['queued'], 0)
        self.put(dict(SPEC, references=[good, self.reference(fixtures.png(576, 1344))]))

    def guest_identity(self):
        self.auth.update(loginSha256=store.digest(guests.LOGINS[guests.OWNER].encode()),
                         tokens={store.digest(guests.OWNER.encode()): 'owner'})
        self.write_auth()
        admin = {'Tailscale-User-Login': guests.LOGINS[guests.OWNER]}
        guest = dict(token=guests.USER, headers={'Tailscale-User-Login': guests.LOGINS[guests.USER]})
        return admin, guest

    def test_reference_rejects_text_orientation_before_guest_admission_or_charge(self):
        admin, guest = self.guest_identity()
        self.request(guests.ADMIN, 'POST', guests.grant(), headers=admin)

        def upload(raw):
            key = store.digest(raw)
            headers = guest['headers'] | {'X-Total-Bytes': str(len(raw)), 'X-Part-Sha256': key}
            self.request('/v1/uploads/' + key + '/parts/0', 'PUT', raw, headers=headers, token=guests.USER)
            return key

        # Same representations as Pillow PngInfo.add_text and add_itxt. The
        # language and translated keyword are empty in both iTXt variants.
        raw = b'Exif\0\0' + bytes.fromhex('49492a0008000000010012010300010000000600000000000000')
        profile = f'\nexif\n{len(raw):8}\n{raw.hex()}\n'.encode()
        xml = b'<rdf:Description tiff:Orientation="6"/>'
        variants = (
            (b'zTXt', b'Raw profile type exif\0\0' + zlib.compress(profile)),
            (b'tEXt', b'Raw profile type exif\0' + profile),
            (b'iTXt', b'XML:com.adobe.xmp\0\0\0\0\0' + xml),
            (b'iTXt', b'XML:com.adobe.xmp\0\1\0\0\0' + zlib.compress(xml)),
            (b'tEXt', b'Raw profile type APP1\0' + profile),
            (b'tEXt', b'XMP\0' + xml),
        )
        good = upload(sample_png(extra=(b'tEXt', b'Comment\0ordinary text')))
        for extra in variants:
            for after in (False, True):
                bad = upload(sample_png(extra=extra, after_idat=after))
                for slot in range(4):
                    with self.subTest(tag=extra[0], key=extra[1].split(b'\0')[0], after=after, slot=slot):
                        spec = dict(SPEC, references=[good] * slot + [bad], count=2)
                        self.assertEqual(self.put(spec, status=422, **guest)['error'], 'invalid_png')
        caps = self.request(guests.CAPS, **guest)
        self.assertEqual((caps['queued'], caps['usage']['active'], caps['usage']['daily']), (0, 0, 0))
        self.request(status=404, **guest)
        self.assertEqual(self.put(dict(SPEC, references=[good]), **guest)['referenceSha256'], good)
        self.assertEqual(self.request(guests.CAPS, **guest)['usage']['daily'], 1)

    def test_reference_text_filter_does_not_change_edit_admission(self):
        os.environ[native.ENV] = store.encode(native.ALL)
        extra = (b'iTXt', b'XML:com.adobe.xmp\0\0\0\0\0<rdf:Description tiff:Orientation="6"/>')
        ref = self.reference(sample_png(extra=extra, size=(1024, 576)))
        spec = dict(SPEC, mode='edit', size='1536x864', references=[ref])
        self.assertEqual(self.put(spec)['mode'], 'edit')

    def test_guest_charged_once_per_candidate_and_revocation_cancels_waiting_job(self):
        admin, guest = self.guest_identity()
        self.request(guests.ADMIN, 'POST', guests.grant(models=[store.VEDA_MODEL]), headers=admin)
        self.assertNotIn('h3ImageReference', self.request(guests.CAPS, **guest))
        self.put(dict(SPEC, references=['0'*64]), status=403, **guest)
        self.request(guests.ADMIN, 'POST', guests.update(quota=dict(guests.QUOTA, daily=3)), headers=admin)
        self.assertEqual(self.request(guests.CAPS, **guest)['h3ImageReference'], POLICY)
        raw = fixtures.png(512, 512)
        ref = store.digest(raw)
        headers = {'X-Total-Bytes': str(len(raw)), 'X-Part-Sha256': ref}
        url = '/v1/uploads/' + ref + '/parts/0'
        self.request(url, 'PUT', raw, headers=admin | headers)
        spec = dict(SPEC, references=[ref, ref], count=3, seed=73)
        self.put(spec, status=409, **guest)
        self.request(url, 'PUT', raw, headers=guest['headers'] | headers, token=guests.USER)
        self.assertEqual(self.request(guests.CAPS, **guest)['usage']['daily'], 0)
        first = self.put(spec, **guest)
        self.assertEqual(self.put(spec, **guest), first)
        self.assertEqual(self.put(spec, path=fixtures.URL[:-1] + '3', status=429, **guest)['error'], 'quota_daily')
        self.assertEqual(self.request(guests.CAPS, **guest)['usage']['daily'], 3)
        self.request(guests.ADMIN, 'POST', guests.update(revision=2, models=[store.VEDA_MODEL]), headers=admin)
        self.assertNotIn('h3ImageReference', self.request(guests.CAPS, **guest))
        self.request(status=403, **guest)
        self.assertIsNone(worker.claim(self.root)[0])
        with store.database(self.root) as db:
            self.assertEqual(store.job_row(db, guests.MEMBER, fixtures.ID)['status'], 'cancelled')

    def test_series_keeps_reference_order_after_rollout_change_and_never_restarts(self):
        refs = [self.reference(fixtures.png(*dims)) for dims in ((544, 768), (256, 256), (1344, 576))]
        refs.append(refs[0])
        spec = dict(SPEC, references=refs, seed=71, count=2)
        raw = fixtures.png(960, 1280)
        (self.profile / 'test.png').write_bytes(raw)
        queued = self.put(spec)
        self.assertNotIn('samplingSize', queued)
        self.assertEqual(queued['referenceSha256'], refs[0])
        self.assertEqual(queued['additionalReferenceSha256'], refs[1:])
        os.environ.pop(ENV)
        self.put(dict(spec, mode='edit'), status=409)
        self.put(dict(spec, references=refs[::-1]), status=409)
        self.put(dict(spec, size='1536x2048'), status=409)
        self.assertEqual(self.put(spec), queued)
        with worker.dispatcher(self.root):
            worker.step(self.root, self.image)
        receipt = self.complete()
        items = [dict(index=i, seed=71+i, bytes=len(raw), sha256=store.digest(raw)) for i in range(2)]
        self.assertEqual(receipt, dict(queued, status='succeeded', samplingSize=SIZE, outputs=items))
        self.assertEqual(self.put(spec), receipt)
        self.assertIsNone(worker.claim(self.root)[0])
        for i in range(2):
            self.assertEqual(self.request(fixtures.URL + '/outputs/' + str(i))[0], raw)
        folder, = (self.root / 'work').iterdir()
        self.assertEqual((folder / 'starts').read_text().splitlines(), refs)
        self.assertEqual(json.loads((folder / 'job.json').read_text())['mode'], 'reference')

    def test_same_ratio_input_can_use_either_mode_without_reinterpreting_the_receipt(self):
        os.environ[native.ENV] = store.encode(native.ALL)
        ref = self.reference(fixtures.png(1024, 576))
        spec = dict(SPEC, references=[ref], size='1536x864')
        raw = fixtures.png(1536, 864)
        (self.profile / 'test.png').write_bytes(raw)
        queued = self.put(spec)
        result = self.complete()
        self.assertEqual(result, dict(queued, status='succeeded', samplingSize='1536x864',
                                      bytes=len(raw), sha256=store.digest(raw)))
        self.assertEqual(self.put(spec), result)
        self.assertEqual(self.request(fixtures.URL + '/outputs/0')[0], raw)
        edit = dict(spec, mode='edit')
        self.put(edit, status=409)
        self.assertEqual(self.put(edit, path=fixtures.URL[:-1] + '3')['mode'], 'edit')

    def test_single_reference_matching_png_without_sampling_is_not_released(self):
        self.put(dict(SPEC, references=[self.reference(fixtures.png(512, 512))]))
        (self.profile / 'test.png').write_bytes(fixtures.png(960, 1280))
        (self.profile / 'generate.py').write_text(STUB.replace('on_sampling(size)', 'pass'))
        result = self.complete()
        self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
        self.assertNotIn('samplingSize', result)
        self.request(fixtures.URL + '/outputs/0', status=404)

    def test_supervisor_rejects_forged_jobs_and_reordered_state(self):
        folder = self.root / fixtures.ID
        folder.mkdir()
        spec = dict(SPEC, references=['1'*64, '2'*64, '3'*64])
        job = store.image_job(fixtures.ID, spec)
        with chdir(folder):
            missing = dict(job)
            del missing['size']
            for bad in (missing, dict(job, referenceSha256=None), dict(job, additionalReferenceSha256=['4'*64]*4),
                        dict(job, count=1), dict(job, seed=True), dict(job, size='960X1280')):
                Path('job.json').write_text(store.encode(bad))
                with self.assertRaises(ValueError):
                    supervisor.read_job()
            Path('job.json').write_text(store.encode(job))
            self.assertEqual(supervisor.read_job(), job)
            for bad in (dict(job, mode='edit'), dict(job, additionalReferenceSha256=['3'*64, '2'*64])):
                Path('state.json').write_text(store.encode(dict(bad, status='running')))
                with self.assertRaises(ValueError):
                    supervisor.read_state(job)

    def test_supervisor_rechecks_geometry_and_digest_before_starting_the_profile(self):
        first = self.reference(fixtures.png(512, 512))
        second = self.reference(fixtures.png(256, 256))
        self.put(dict(SPEC, references=[first, second]))
        with worker.dispatcher(self.root):
            row, fresh = worker.claim(self.root)
            self.assertTrue(fresh)
            worker.prepare(self.root, row, self.image)
        folder = worker.work_dir(self.root, row['internal'])
        with chdir(folder):
            job = supervisor.read_job()
            Path('reference-02.png').write_bytes(fixtures.png(512, 512))
            with self.assertRaises(ValueError):
                supervisor.checked_references(job)
            for bad in (fixtures.png(544, 767), fixtures.png(768, 1024), fixtures.png(128, 128),
                        fixtures.png(256, 608), sample_png(color=6)):
                Path('reference-02.png').write_bytes(bad)
                with self.assertRaises(ValueError):
                    supervisor.checked_references(dict(job, additionalReferenceSha256=[store.digest(bad)]))
