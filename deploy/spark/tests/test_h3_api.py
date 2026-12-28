"""Native H3 admission against a temporary database and loopback-only test API."""
import os
from unittest.mock import patch

import test_access as guests
import test_api as fixtures
import store

ENV = 'OPENNOVA_H3_IMAGE'
EMPTY = dict(version=1, create=[], edit=[], multi=[])
OLD_INPUTS = {
    '1536x2048': (768, 1024), '2048x2048': (1024, 1024), '2048x1536': (1024, 768),
    '1152x2048': (576, 1024), '2048x1152': (1024, 576), '864x1536': (720, 1280),
}
INPUTS = OLD_INPUTS | {
    '1024x1024': (1024, 1024), '960x1280': (768, 1024), '1280x960': (1024, 768), '1536x864': (1024, 576),
}
LEGACY = dict(version=1, create=list(OLD_INPUTS)[:-1], edit=list(OLD_INPUTS), multi=list(OLD_INPUTS))
ALL = dict(version=1, create=list(INPUTS), edit=list(INPUTS), multi=list(INPUTS))


class NativeAdmission(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, {ENV: store.encode(ALL)}))

    def reference(self, width, height, *, headers=None, **options):
        data = fixtures.png(width, height)
        digest = store.digest(data)
        upload = {'X-Part-Sha256': digest, 'X-Total-Bytes': str(len(data))}
        self.assertTrue(self.request('/v1/uploads/' + digest + '/parts/0', 'PUT', data,
                                     headers=upload | (headers or {}), **options)['complete'])
        return digest

    def test_capability_configuration_fails_closed_and_legacy_still_works(self):
        del os.environ[ENV]
        for key in ('h3Image', 'h3ImageNative'):
            self.assertEqual(self.request(guests.CAPS)[key], EMPTY)
        bad = [None, [], {}, dict(ALL, version=True), dict(ALL, version=2), dict(ALL, extra=[]),
               dict(ALL, multi=None), dict(ALL, create=['888x1184']), dict(ALL, edit=['1536X2048']),
               dict(ALL, edit=[{}]), dict(ALL, multi=['1536x2048'] * 2)]
        for raw in ['{', '{"version":1,' + store.encode(ALL)[1:], *map(store.encode, bad)]:
            with self.subTest(raw=raw):
                os.environ[ENV] = raw
                caps = self.request(guests.CAPS)
                self.assertEqual(caps['h3Image'], EMPTY)
                self.assertEqual(caps['h3ImageNative'], EMPTY)
                self.put(dict(fixtures.CREATE, size='1536x2048'), status=422)
        self.assertNotIn('size', self.put())
        for n, source in enumerate(((1024, 1024), (720, 1280))):
            spec = dict(fixtures.CREATE, mode='edit', references=[self.reference(*source)])
            url = fixtures.URL[:-1] + str(n + 2)
            self.assertNotIn('size', self.put(spec, path=url))
        self.put(dict(fixtures.CREATE, mode='edit', references=[self.reference(768, 1024)]),
                 path=fixtures.URL[:-1] + '4', status=422)

    def test_mixed_rollout_filters_each_legacy_mode_without_adding_permissions(self):
        selected = dict(version=1, create=['864x1536', '2048x1152', '960x1280', '1536x2048'],
                        edit=['1024x1024', '864x1536'], multi=['1280x960'])
        os.environ[ENV] = store.encode(selected)
        caps = self.request(guests.CAPS)
        self.assertEqual(caps['h3ImageNative'], selected)
        self.assertEqual(caps['h3Image'], dict(version=1, create=['2048x1152', '1536x2048'],
                                               edit=['864x1536'], multi=[]))
        self.put(dict(fixtures.CREATE, size='1024x1024'), status=422)
        self.put(dict(fixtures.CREATE, size='960x1280', mode='edit',
                      references=[self.reference(768, 1024)]), status=422)
        self.put(dict(fixtures.CREATE, size='864x1536'))

    def test_old_config_does_not_enable_new_1k_jobs(self):
        os.environ[ENV] = store.encode(LEGACY)
        caps = self.request(guests.CAPS)
        self.assertEqual(caps['h3ImageNative'], LEGACY)
        self.assertEqual(caps['h3Image'], LEGACY)
        for size in ('1024x1024', '960x1280', '1280x960', '864x1536', '1536x864'):
            self.put(dict(fixtures.CREATE, size=size), status=422)
        self.put(dict(fixtures.CREATE, size='864x1536', mode='edit', references=[self.reference(720, 1280)]))

    def test_all_exact_canvases_and_input_pairs(self):
        caps = self.request(guests.CAPS)
        self.assertEqual(caps['h3ImageNative'], ALL)
        self.assertEqual(caps['h3Image'], LEGACY)
        auxiliary = self.reference(1792, 768)
        index = 0
        for size, source in INPUTS.items():
            base = self.reference(*source)
            wrong = self.reference(source[1], source[0]) if source[1] != source[0] else self.reference(512, 512)
            for mode in ('create', 'edit', 'multi'):
                with self.subTest(size=size, mode=mode):
                    url = '/v1/jobs/h3-image-' + f'{index:032x}'
                    index += 1
                    spec = dict(fixtures.CREATE, size=size)
                    if mode != 'create':
                        extra = [auxiliary] if mode == 'multi' else []
                        spec.update(mode='edit', references=[wrong, *extra])
                        self.assertEqual(self.put(spec, path=url, status=422)['error'], 'invalid_reference_size')
                        spec.update(references=[base, *extra])
                    receipt = self.put(spec, path=url)
                    self.assertEqual(receipt['size'], size)
                    self.assertEqual(self.request(url + '/cancel', 'POST')['size'], size)

    def test_mode_isolation_and_size_syntax(self):
        for size in (True, None, [], {}, 1536, '1536X2048', '1536×2048', '1536x2048 ', '888x1184', '1535x2048'):
            self.put(dict(fixtures.CREATE, size=size), status=400)
        self.put((store.encode(fixtures.CREATE)[:-1] + ',"size":"1536x2048","size":"2048x1536"}').encode(),
                 status=400)
        create = dict(fixtures.CREATE, size='1536x2048')
        base = self.reference(768, 1024)
        edit = dict(create, mode='edit', references=[base])
        multi = dict(edit, references=[base, self.reference(768, 768)])
        for mode, blocked in [('create', [edit, multi]), ('edit', [create, multi]), ('multi', [create, edit])]:
            caps = EMPTY | {mode: ['1536x2048']}
            os.environ[ENV] = store.encode(caps)
            self.assertEqual(self.request(guests.CAPS)['h3Image'], caps)
            self.assertEqual(self.request(guests.CAPS)['h3ImageNative'], caps)
            for spec in blocked:
                self.assertEqual(self.put(spec, status=422)['error'], 'unsupported_h3_size')

    def test_multi_requires_bounded_unpadded_auxiliary_inputs(self):
        base = self.reference(768, 1024)
        spec = dict(fixtures.CREATE, mode='edit', size='1536x2048')
        good = self.reference(768, 1792)
        for dims in ((1793, 768), (768, 1793), (769, 769), (800, 320), (320, 800)):
            refs = [base, good, self.reference(*dims)]
            self.assertEqual(self.put(dict(spec, references=refs), status=422)['error'], 'invalid_reference_size')
        self.assertEqual(self.put(dict(spec, references=[base, good]))['additionalReferenceSha256'], [good])

    def test_auxiliary_ratio_must_fit_an_exact_32_pixel_grid(self):
        for n, (size, limit) in enumerate([('1536x2048', 24), ('864x1536', 18)]):
            base = self.reference(*INPUTS[size])
            url = fixtures.URL[:-1] + str(n)
            spec = dict(fixtures.CREATE, mode='edit', size=size)
            for a, b in ((limit + 1, limit + 2), (limit + 2, limit + 1)):
                bad = self.reference(a * 20, b * 20)
                result = self.put(dict(spec, references=[base, bad]), path=url, status=422)
                self.assertEqual(result['error'], 'invalid_reference_size')
            good = self.reference(limit * 20, (limit + 1) * 20)
            self.assertEqual(self.put(dict(spec, references=[base, good]), path=url)['size'], size)
        legacy = dict(fixtures.CREATE, mode='edit', references=[self.reference(720, 1280), self.reference(500, 520)])
        self.assertNotIn('size', self.put(legacy, path=fixtures.URL[:-1] + '2'))

    def test_guest_permissions_charge_once_and_replay_survives_rollout_change(self):
        self.auth.update(loginSha256=store.digest(guests.LOGINS[guests.OWNER].encode()),
                         tokens={store.digest(guests.OWNER.encode()): 'owner'})
        self.write_auth()
        admin = {'Tailscale-User-Login': guests.LOGINS[guests.OWNER]}
        guest = dict(token=guests.USER, headers={'Tailscale-User-Login': guests.LOGINS[guests.USER]})
        self.request(guests.ADMIN, 'POST', guests.grant(models=[store.VEDA_MODEL]), headers=admin)
        denied = self.request(guests.CAPS, **guest)
        self.assertNotIn('h3Image', denied)
        self.assertNotIn('h3ImageNative', denied)
        self.put(dict(fixtures.CREATE, size='960x1280'), status=403, **guest)
        self.request(guests.ADMIN, 'POST', guests.update(quota=dict(guests.QUOTA, daily=3)), headers=admin)
        authorized = self.request(guests.CAPS, **guest)
        self.assertEqual(authorized['h3Image'], LEGACY)
        self.assertEqual(authorized['h3ImageNative'], ALL)
        spec = dict(fixtures.CREATE, size='960x1280', mode='edit', count=3, seed=72,
                    references=[self.reference(768, 1024, **guest)])
        self.put(dict(spec, size='2048x1536'), status=422, **guest)
        refs = [*spec['references'], self.reference(500, 520, **guest)]
        self.put(dict(spec, references=refs), status=422, **guest)
        self.assertEqual(self.request(guests.CAPS, **guest)['usage']['daily'], 0)
        first = self.put(spec, **guest)
        self.put(spec, path=fixtures.URL[:-1] + '3', status=429, **guest)
        del os.environ[ENV]
        self.assertEqual(first, self.put(spec, **guest))
        self.assertEqual(first, self.request(**guest))
        self.assertEqual(first, dict(store.image_job(fixtures.ID, spec), status='queued'))
        self.put(dict(spec, size='1536x2048'), status=409, **guest)
        self.put(spec, path=fixtures.URL[:-1] + '3', status=422, **guest)
        self.assertEqual(self.request(guests.CAPS, **guest)['usage']['daily'], 3)
