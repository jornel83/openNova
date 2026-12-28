"""Loopback only. The real supervisor imports a test profile in a private temporary directory."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
from pathlib import Path
import shutil
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import zlib

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import api
import store
import worker
sys.path.insert(0, str(HERE.parents[1]))
from tools.spark_api import Client

OWNER, OTHER = 'a' * 64, 'b' * 64
ID = 'h3-image-' + '1' * 32
URL = '/v1/jobs/' + ID
CREATE = dict(model=store.MODEL, prompt='a small lighthouse', mode='create', references=[])
STUB = """
from pathlib import Path
import time

def run(run_id, prompt, reference_path, on_running, count=1, on_image=None, seed=42):
    assert run_id == Path.cwd().name
    with open('starts', 'a') as log:
        log.write('x')
    on_running()
    result = Path('profile/test.png')
    if on_image:
        for i in range(count):
            on_image(i, result)
            if i == 0 and prompt == 'partial':
                raise RuntimeError('simulate worker interruption')
    return result
"""


def png(width=1024, height=1024, level=6):
    def chunk(name, data):
        return struct.pack('>I', len(data)) + name + data + struct.pack('>I', zlib.crc32(name + data))

    header = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    pixels = (b'\0' + b'\xa0\x90\x80' * width) * height
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(pixels, level)) + chunk(b'IEND', b'')


class Fixture(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.auth = dict(instanceId='2' * 32, tokens={store.digest(OWNER.encode()): 'owner',
                                                  store.digest(OTHER.encode()): 'other'})
        self.write_auth()
        self.image = self.root / 'image'
        profile = self.image / 'spark_profile'
        profile.mkdir(parents=True)
        shutil.copyfile(HERE.parents[1] / 'tools/image/providers/spark_worker.py', self.image / 'spark_worker.py')
        (profile / 'generate.py').write_text(STUB)
        self.expected = png(64, 64)
        (profile / 'test.png').write_bytes(self.expected)
        self.server = api.Server(self.root, 0)
        thread = threading.Thread(target=self.server.serve_forever, kwargs=dict(poll_interval=.01), daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def write_auth(self):
        path = self.root / 'auth.json'
        path.write_text(json.dumps(self.auth))
        path.chmod(0o600)

    def request(self, path=URL, method='GET', body=None, token=OWNER, status=200, headers=None):
        headers = dict(headers or {})
        if token:
            headers['Authorization'] = 'Bearer ' + token
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            headers['Content-Type'] = 'application/json'
        client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        try:
            client.request(method, path, body=body, headers=headers)
            response = client.getresponse()
            data = response.read()
            self.assertEqual(status, response.status, data[:120])
            if response.getheader('Content-Type') in ('image/png', 'video/mp4', 'audio/wav'):
                return data, response.headers
            return json.loads(data)
        finally:
            client.close()

    def put(self, spec=CREATE, **kwargs):
        kwargs.setdefault('status', 202)
        return self.request(method='PUT', body=spec, **kwargs)

    def upload(self, raw, part=0, *, payload=None, **kwargs):
        start = part * store.PART
        data = raw[start:start + store.PART] if payload is None else payload
        headers = {'X-Total-Bytes': str(len(raw)), 'X-Part-Sha256': store.digest(data)}
        return self.request('/v1/uploads/' + store.digest(raw) + '/parts/' + str(part),
                            'PUT', data, headers=headers, **kwargs)

    def complete(self):
        with worker.dispatcher(self.root):
            for _ in range(20):
                worker.step(self.root, self.image)
                reply = self.request()
                if reply['status'] in worker.TERMINAL:
                    return reply
                time.sleep(.05)
        self.fail('worker did not finish')


class Tests(Fixture):
    @patch.dict('os.environ', OPENNOVA_H3_IMAGE='')
    def test_auth_readiness_and_revocation(self):
        self.request('/v1/capabilities', token=None, status=401)
        self.request('/v1/capabilities', token='0' * 64, status=401)
        self.auth['loginSha256'] = store.digest(b'person@example.org')
        self.write_auth()
        self.request('/v1/capabilities', status=403)
        self.request('/v1/capabilities', status=403, headers={'Tailscale-User-Login': 'invalid@example.org'})
        ok = dict(headers={'Tailscale-User-Login': ' Person@Example.ORG '})
        self.assertEqual(self.request('/v1/capabilities', **ok), dict(version=1, userId='owner',
                         instanceId=self.auth['instanceId'], models=[store.MODEL, store.VEDA_MODEL, store.MUSIC_MODEL],
                         h3Image=dict(version=1, create=[], edit=[], multi=[]),
                         h3ImageNative=dict(version=1, create=[], edit=[], multi=[]),
                         vedaMemoryGiB=64, vedaRatios=['9:16', '16:9'], running=0, queued=0))
        with patch('api.memory', return_value=dict(availableKiB=123, someAvg10=1, fullAvg10=.1)):
            self.assertEqual(self.request('/v1/readiness', **ok)['availableKiB'], 123)
        del self.auth['tokens'][store.digest(OWNER.encode())]
        self.write_auth()
        self.request('/v1/capabilities', status=401, **ok)
        self.assertIsNone(worker.claim(self.root)[0])

    def test_lost_ack_concurrent_put_and_download(self):
        with ThreadPoolExecutor(4) as pool:
            receipts = list(pool.map(lambda _: self.put(), range(4)))
        self.assertEqual(receipts, [receipts[0]] * 4)
        self.assertEqual(receipts[0]['status'], 'queued')
        self.assertEqual(self.request(), receipts[0])
        self.put(dict(CREATE, prompt='different'), status=409)
        self.request(token=OTHER, status=404)
        self.request(URL + '/outputs/0', status=404)
        with worker.dispatcher(self.root):
            worker.step(self.root, self.image)
        # A new dispatcher follows the original supervisor even when the first reply is lost.
        final = self.complete()
        self.assertEqual(final['status'], 'succeeded')
        self.assertEqual(final['sha256'], store.digest(self.expected))
        self.assertEqual(final, self.put())
        self.assertEqual(final, self.request(URL + '/cancel', 'POST'))
        self.assertIsNone(worker.claim(self.root)[0])
        work, = (self.root / 'work').iterdir()
        self.assertNotEqual(work.name, ID)
        self.assertEqual((work / 'starts').read_text(), 'x')
        output = URL + '/outputs/0'
        self.request(output, token=OTHER, status=404)
        self.assertEqual(self.request(output)[0], self.expected)
        data, headers = self.request(output, status=206, headers={'Range': 'bytes=7-'})
        self.assertEqual(data, self.expected[7:])
        self.assertEqual(headers['X-Content-Sha256'], final['sha256'])
        self.assertEqual(headers['Content-Range'], f'bytes 7-{len(self.expected)-1}/{len(self.expected)}')
        self.request(output, status=416, headers={'Range': 'bytes=999999999-'})
        worker.collect(self.root, int(time.time()) + store.RETENTION + 1)
        self.assertFalse(work.exists())
        self.request(output, status=410)
        self.put(status=410)

    def test_upload_resume_digest_and_ownership(self):
        raw = png(level=0)
        key = store.digest(raw)
        path = '/v1/uploads/' + key
        self.upload(raw, 1, status=409)
        self.assertEqual(self.upload(raw), dict(offset=store.PART, complete=False))
        self.assertEqual(self.request(path), dict(self.upload(raw), prefix=store.digest(raw[:store.PART])))
        self.upload(raw, payload=bytes(store.PART), status=409)
        self.assertEqual(self.request(path, token=OTHER)['offset'], 0)
        edit = dict(CREATE, mode='edit', references=[key])
        self.put(edit, status=409)
        for i in range(1, len(raw) // store.PART):
            self.upload(raw, i)
        last = len(raw) // store.PART
        self.upload(raw, last, payload=bytes(len(raw) % store.PART), status=422)
        self.assertEqual(self.upload(raw, last), dict(offset=len(raw), complete=True))
        self.put(edit, token=OTHER, status=409)
        self.assertEqual(self.put(edit)['referenceSha256'], key)
        worker.collect(self.root, int(time.time()) + 2 * 86400)
        self.assertTrue(self.request(path)['complete'])
        self.assertEqual(self.complete()['status'], 'succeeded')

    def test_worker_lost_start_receipt_and_series_restart(self):
        data = png()
        key = store.digest(data)
        self.upload(data)
        edit = dict(CREATE, mode='edit', references=[key], seed=212, count=4)
        self.put(edit)
        dispatch = worker.invoke

        def lose_receipt(image, folder, action):
            self.assertEqual(action, 'start')
            dispatch(image, folder, action)
            raise TimeoutError

        with worker.dispatcher(self.root), patch('worker.invoke', side_effect=lose_receipt):
            worker.step(self.root, self.image)
        # A query after restart cannot allocate or dispatch a new job.
        self.assertEqual(self.put(edit)['phase'], 'manual_check')
        self.assertEqual(self.request()['status'], 'running')
        result = self.complete()
        self.assertEqual(result['status'], 'succeeded')
        self.assertEqual([item['seed'] for item in result['outputs']], [212, 213, 214, 215])
        for index in range(4):
            self.assertEqual(self.request(f'{URL}/outputs/{index}')[0], self.expected)
        work, = (self.root / 'work').iterdir()
        self.assertEqual((work / 'starts').read_text(), 'x')

    def test_desktop_transport_upload_and_range_resume(self):
        def local_https(host, port, timeout):
            self.assertEqual((host, port), ('spark.example.ts.net', 9443))
            return http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=timeout)

        client = Client(dict(endpoint='https://spark.example.ts.net:9443', token=OWNER, userId='owner',
                             instanceId=self.auth['instanceId']))
        data = png(level=0)
        key = store.digest(data)
        with patch.object(http.client, 'HTTPSConnection', local_https):
            client.check(client.binding, store.MODEL)
            self.upload(data)
            client.upload(key, data)
            reply = client.submit(ID, dict(CREATE, mode='edit', references=[key]))
            self.assertEqual(client.status(ID), reply)
            final = self.complete()
            self.assertEqual(client.status(ID), final)
            destination = self.root / 'download.tmp'
            destination.write_bytes(self.expected[:7])
            client.download(ID, 0, destination, final['bytes'])
            self.assertEqual(destination.read_bytes(), self.expected)

    def test_dead_supervisor_keeps_published_prefix(self):
        data = png()
        key = store.digest(data)
        self.upload(data)
        self.put(dict(CREATE, mode='edit', references=[key], count=3))
        with worker.dispatcher(self.root):
            row, _ = worker.claim(self.root)
            worker.prepare(self.root, row, self.image)
            folder = worker.work_dir(self.root, row['internal'])
            job = json.loads((folder / 'job.json').read_text())
            item = dict(index=0, seed=42, bytes=len(self.expected), sha256=store.digest(self.expected))
            state = dict(job, status='running', outputs=[item])
            (folder / 'output-0.png').write_bytes(self.expected)
            (folder / 'state.json').write_text(json.dumps(state))
            (folder / 'supervisor.lock').touch()
            worker.publish(self.root, row, state)
            self.assertEqual(self.request(URL + '/outputs/0')[0], self.expected)
        result = self.complete()
        self.assertEqual(result['reason'], 'spark_image_worker_interrupted')
        self.assertEqual(result['outputs'], [item])
        self.assertEqual(self.request(URL + '/outputs/0')[0], self.expected)
        self.assertFalse((folder / 'starts').exists())

    def test_collect_only_retired_service_owned_files(self):
        data = png(level=0)
        self.upload(data)
        stale_path = '/v1/uploads/' + store.digest(data)
        self.put()
        legacy = self.root / 'opennova-image' / ID
        legacy.mkdir(parents=True)
        (legacy / 'receipt').write_text('do not touch')
        now = int(time.time()) + store.RETENTION + 1
        worker.collect(self.root, now)
        self.assertEqual(self.request(stale_path)['offset'], 0)
        self.assertEqual(self.request()['status'], 'queued')
        self.assertEqual(self.complete()['status'], 'succeeded')
        worker.collect(self.root, now + 10)
        self.assertEqual((legacy / 'receipt').read_text(), 'do not touch')
        self.assertTrue((self.image / 'spark_profile/test.png').is_file())
        with store.database(self.root) as db:
            row, = db.execute('SELECT request,receipt,status FROM jobs')
            self.assertEqual(tuple(row), (None, None, 'expired'))
            for table in ('inputs', 'parts', 'outputs', 'uploads'):
                self.assertEqual(db.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0], 0)
        self.put(status=410)

    def test_corrupt_input_is_rejected_before_launch(self):
        data = png()
        self.upload(data)
        self.put(dict(CREATE, mode='edit', references=[store.digest(data)]))
        with store.database(self.root, write=True) as db:
            db.execute('UPDATE parts SET data=?', (b'incorrect',))
        with patch('worker.invoke') as invoke:
            self.assertEqual(self.complete()['status'], 'failed')
            invoke.assert_not_called()

    def test_memory_sample(self):
        with patch('api.Path.read_text', side_effect=[
                'MemTotal:   123456789 kB\nMemAvailable:    119999999 kB\n',
                'some avg10=1.24 avg60=1.10\nfull avg10=0.02 avg60=0.00\n']):
            self.assertEqual(api.memory(), dict(availableKiB=119999999, someAvg10=1.24, fullAvg10=.02))

    def test_partial_series_and_repeat_references(self):
        data = png()
        key = store.digest(data)
        self.upload(data)
        self.put(dict(CREATE, mode='edit', references=[key, key], seed=17, count=4, prompt='partial'))
        result = self.complete()
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['additionalReferenceSha256'], [key])
        item, = result['outputs']
        self.assertEqual((item['index'], item['seed']), (0, 17))
        self.assertEqual(self.request(URL + '/outputs/0')[0], self.expected)
        self.request(URL + '/outputs/1', status=404)

    def test_workload_validation(self):
        for invalid in [dict(path='/tmp'), dict(worker='script'), dict(workflow={}), dict(seed=True),
                        dict(references=['https://example.org']), dict(mode='edit'), dict(prompt=' ')]:
            self.put(dict(CREATE, **invalid), status=400)
        self.put(dict(CREATE, model='other'), status=403)
        self.upload(b'not-a-png', status=422)
        self.upload(png() + b'zip', status=422)
        self.request('/v1/uploads/' + '0' * 64 + '/parts/0', 'PUT', b'x',
                     headers={'X-Part-Sha256': '0' * 64, 'X-Total-Bytes': '1'}, status=422)
        with patch('store.shutil.disk_usage') as usage:
            usage.return_value.free = 0
            self.put(status=507)
        self.assertIsNone(worker.claim(self.root)[0])

    def test_interrupted_dispatch_never_starts_again(self):
        self.put()
        with worker.dispatcher(self.root):
            with self.assertRaises(BlockingIOError), worker.dispatcher(self.root):
                pass
            _, fresh = worker.claim(self.root)
            self.assertTrue(fresh)
        with worker.dispatcher(self.root), patch('worker.invoke', side_effect=OSError()) as invoke:
            worker.step(self.root, self.image)
            worker.step(self.root, self.image)
            self.assertEqual([call.args[2] for call in invoke.call_args_list], ['status', 'status'])
        self.assertEqual(self.put()['phase'], 'manual_check')
        self.assertEqual(self.request(URL + '/cancel', 'POST')['status'], 'running')

    def test_cancel_and_fairness(self):
        self.put()
        self.request(URL + '/cancel', 'POST', token=OTHER, status=404)
        self.assertEqual(self.request(URL + '/cancel', 'POST')['status'], 'cancelled')
        self.assertEqual(self.put()['status'], 'cancelled')
        self.put(token=OTHER)
        self.put(path=URL[:-1] + '2', token=OTHER)
        self.put(path=URL[:-1] + '3')
        with worker.dispatcher(self.root):
            first, _ = worker.claim(self.root)
            self.assertEqual(first['owner'], 'other')
            self.assertEqual(first['id'], ID)
            worker.publish(self.root, first, dict(store.image_job(first['internal'], CREATE), status='failed'))
            second, _ = worker.claim(self.root)
            self.assertEqual(second['owner'], 'owner')


if __name__ == '__main__':
    unittest.main()
