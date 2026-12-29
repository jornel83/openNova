"""Default H3 character boundary and explicit description-only redraw, all offline."""
import json
import os
import struct
from unittest.mock import patch
import zlib

import test_api as fixtures
from test_h3_worker import STUB
import provision
import store
import worker

SIZE = '960x1280'
POLICY = dict(version=1, create=[SIZE], edit=[SIZE], multi=[SIZE])
REDRAW = dict(fixtures.CREATE, size=SIZE, prompt='A green-clad forest archer aiming a bow in profile.')


def transparent_reference():
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))

    header = struct.pack('>IIBBBBB', 567, 800, 8, 6, 0, 0, 0)
    clear = bytes(4 * 567)
    opaque = b'\x20\x80\x40\xff' * 367
    pixels = (b'\0' + clear) * 100 + (b'\0' + bytes(400) + opaque + bytes(400)) * 600 + (b'\0' + clear) * 100
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b'')


class CharacterBoundary(fixtures.Fixture):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, OPENNOVA_H3_IMAGE=store.encode(POLICY)))
        os.environ.pop('OPENNOVA_H3_IMAGE_REFERENCE', None)
        super().setUp()

    def reference(self, raw):
        self.assertTrue(self.upload(raw)['complete'])
        return store.digest(raw)

    def assert_no_job(self):
        self.request(status=404)
        with store.database(self.root) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM jobs').fetchone()[0], 0)

    def test_transparent_sprite_cannot_be_forced_through_edit_multi_or_create(self):
        sprite = self.reference(transparent_reference())
        base = self.reference(fixtures.png(768, 1024))
        for refs in ([sprite], [base, sprite]):
            result = self.put(dict(REDRAW, mode='edit', references=refs), status=422)
            self.assertEqual(result['error'], 'invalid_reference_size')
        self.put(dict(fixtures.CREATE, mode='edit', references=[sprite]), status=422)
        self.put(dict(REDRAW, references=[sprite]), status=400)
        self.put(dict(REDRAW, characterReference=sprite), status=400)
        self.put(dict(REDRAW, mode='edit', references=[base], referenceRole='character'), status=400)
        self.assert_no_job()

    def test_edit_permission_does_not_enable_character_reference(self):
        self.assertNotIn('probe_h3_character.py', provision.bundle())
        caps = self.request('/v1/capabilities')
        self.assertEqual(caps['h3ImageNative'], POLICY)
        self.assertNotIn('h3CharacterReference', caps)
        self.assertNotIn('h3ImageReference', caps)
        ref = self.reference(fixtures.png(512, 512))
        self.put(dict(REDRAW, mode='character', references=[ref]), status=400)
        self.put(dict(REDRAW, mode='reference', references=[ref]), status=422)
        self.put(dict(REDRAW, mode='edit', references=[ref]), status=422)
        self.assert_no_job()
        base = self.reference(fixtures.png(768, 1024))
        receipt = self.put(dict(REDRAW, mode='edit', references=[base, ref]))
        self.assertEqual(receipt['referenceSha256'], base)
        self.assertEqual(receipt['additionalReferenceSha256'], [ref])

    def test_description_only_redraw_needs_create_and_replays_without_reference_or_restart(self):
        os.environ['OPENNOVA_H3_IMAGE'] = store.encode(POLICY | {'create': []})
        self.assertEqual(self.put(REDRAW, status=422)['error'], 'unsupported_h3_size')
        self.assert_no_job()
        os.environ['OPENNOVA_H3_IMAGE'] = store.encode(POLICY | {'edit': [], 'multi': []})
        profile = self.image / 'spark_profile'
        (profile / 'generate.py').write_text(STUB)
        raw = fixtures.png(960, 1280)
        (profile / 'test.png').write_bytes(raw)
        self.assertIsNone(self.put(REDRAW)['referenceSha256'])
        receipt = self.complete()
        self.assertEqual(receipt, dict(store.image_job(fixtures.ID, REDRAW), status='succeeded',
                                       samplingSize=SIZE, bytes=len(raw), sha256=store.digest(raw)))
        self.assertIsNone(receipt['referenceSha256'])
        self.assertEqual(receipt['size'], SIZE)
        self.assertEqual(self.request(fixtures.URL + '/outputs/0')[0], raw)
        self.assertEqual(self.put(REDRAW), receipt)
        with worker.dispatcher(self.root):
            self.assertFalse(worker.step(self.root, self.image))
        folder, = (self.root / 'work').iterdir()
        self.assertEqual((folder / 'starts').read_text(), SIZE)
        self.assertFalse(list(folder.glob('reference*.png')))
        self.assertEqual(json.loads((folder / 'job.json').read_text())['mode'], 'create')
        self.assertEqual((folder / 'prompt.txt').read_text(), REDRAW['prompt'])
