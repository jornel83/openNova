"""Exercise the production Veda supervisor in a temporary home with a synthetic GPU process."""
from concurrent.futures import ThreadPoolExecutor
import json
import http.client
import os
from pathlib import Path
import shutil
import time
import unittest
from unittest.mock import patch
import uuid

import test_api as fixtures
import store
import worker
from tools.video import spark_veda

ID = 'veda_' + 'f' * 32
URL = '/v1/jobs/' + ID
VIDEO = dict(model='minimax-h3-veda', prompt='海浪，固定镜头', seconds=4, seed=1101, references=[])
MP4 = b'\0\0\0\x18ftypisom' + b'\x11' * (2 * store.PART)
# Structural JPEG test fixture. No decoder, model or external programs are used.
JPEG = bytes.fromhex('ffd8 ffc0 000b 08 0001 0001 01 01 11 00 ffda 0008 01 0100 003f00 0f ffd9')
STUB = """
def run_container(job, gpu, log):
    assert job['memory_limit_gib'] == 64
    job_dir = Path.cwd()
    assert job_dir.name == job['id']
    with (job_dir / 'starts').open('a') as out:
        out.write('x')
    graph = json.loads(Path('workflow.json').read_text())
    prompt = graph['conditioning']['inputs']['prompt']
    if prompt in ('oom', 'killed'):
        metrics = dict(exit_code=137, memory_peak_bytes=63 * 1024**3, container_id='d' * 64,
                       error='must not expose log or path contents')
        if prompt == 'oom':
            metrics.update(error_code='spark_veda_oom', oom_killed=True, oom_source='docker_events')
        return metrics
    if prompt == 'fail':
        return dict(exit_code=4, error='untrusted generation log')
    Path('output/receipt.json').write_text(json.dumps(dict(job,
        image_id=IMAGE, request_id=graph['sample']['inputs']['request_id'],
        inference_time_s=1.25, veda_runs=[dict(evaluations=4, calls={'sparse': 200},
                                              failed=False, backends=['triton-int8'])])))
    CLIP.write_bytes(b'\\0\\0\\0\\x18ftypisom' + b'\\x11' * 2097152)
    return dict(exit_code=0, memory_peak_bytes=123)

subprocess.check_output = lambda *args, **kwargs: b''
"""


class VedaTests(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        video = self.root / 'video'
        video.mkdir()
        (self.root / 'h3-deploy').mkdir()
        self.enterContext(patch.dict(os.environ, HOME=str(self.root)))
        original = fixtures.HERE.parents[1] / 'tools/video'
        shutil.copyfile(original / 'veda_workflow.json', video / 'veda_workflow.json')
        source = (original / 'veda_worker.py').read_text()
        # Strip the actual Docker invocation, then use the unmodified lease and status handling.
        source = source[:source.index('def run_container(')] + STUB + source[source.index('def run(job):'):]
        self.assertNotIn('subprocess.Popen(docker_command', source)
        (video / 'veda_worker.py').write_text(source)

    def finish(self, url=URL):
        with worker.dispatcher(self.root):
            for _ in range(25):
                worker.step(self.root, self.image)
                state = self.request(url)
                if state['status'] in ('failed', 'completed'):
                    return state
                time.sleep(.05)
        self.fail('Veda fixture did not finish')

    def test_text_recovery_and_verified_streaming(self):
        with ThreadPoolExecutor(4) as pool:
            replies = list(pool.map(lambda _: self.put(VIDEO, path=URL), range(4)))
        self.assertEqual(replies, [replies[0]] * 4)
        self.assertEqual(replies[0]['id'], ID)
        self.assertEqual(replies[0]['memory_limit_gib'], 64)
        self.assertEqual(replies[0]['promptSha256'], store.digest(VIDEO['prompt'].encode()))
        self.assertEqual(replies[0]['seed'], 1101)
        self.put(dict(VIDEO, seed=1102), path=URL, status=409)
        self.request(URL + '/outputs/0', status=404)
        with worker.dispatcher(self.root):
            worker.step(self.root, self.image)
        # A new dispatcher reconciles the same supervisor.
        receipt = self.finish()
        self.assertEqual(receipt['id'], ID)
        self.assertEqual(receipt['status'], 'completed')
        self.assertEqual(receipt['request_id'], str(uuid.UUID(ID[5:])))
        self.assertEqual(receipt['bytes'], len(MP4))
        self.assertEqual(receipt['sha256'], store.digest(MP4))
        self.assertEqual(receipt['memory_peak_bytes'], 123)
        self.assertEqual(receipt['veda_runs'][0]['calls']['sparse'], 200)
        self.assertEqual(receipt, self.put(VIDEO, path=URL))
        folder, = (self.root / 'work').iterdir()
        self.assertNotEqual(folder.name, ID)
        self.assertEqual((folder / 'starts').read_text(), 'x')
        graph = json.loads((folder / 'workflow.json').read_text())
        self.assertNotIn('first_frame', graph)
        self.assertNotIn('first_frame', graph['conditioning']['inputs'])
        self.assertEqual(graph['conditioning']['inputs']['length'], 107)
        self.assertEqual(graph['summary']['inputs']['frames'], 107)
        self.assertNotIn('ratio', receipt)
        for node in ('conditioning', 'summary'):
            self.assertEqual([graph[node]['inputs'][k] for k in ('width', 'height')], [576, 1024])
        self.assertEqual(graph['noise']['inputs']['noise_seed'], 1101)
        output = URL + '/outputs/0'
        self.request(output, token=fixtures.OTHER, status=404)
        self.request(URL + '/outputs/1', status=404)
        self.assertEqual(self.request(output)[0], MP4)
        data, headers = self.request(output, headers={'Range': 'bytes=1048575-'}, status=206)
        self.assertEqual(data, MP4[1048575:])
        self.assertEqual(headers['Content-Type'], 'video/mp4')
        self.assertEqual(headers['X-Content-Sha256'], store.digest(MP4))
        self.assertEqual(headers['Content-Range'], f'bytes 1048575-{len(MP4)-1}/{len(MP4)}')
        with store.database(self.root, write=True) as db:
            db.execute("UPDATE outputs SET data=?", (b'corrupt',))
        self.request(output, status=503)
        worker.collect(self.root, int(time.time()) + store.RETENTION + 5)
        self.put(VIDEO, path=URL, status=410)

    def test_landscape_text_and_frame_use_matching_geometry_and_immutable_receipts(self):
        self.upload(JPEG)
        for suffix, refs in [('a', []), ('b', [store.digest(JPEG)])]:
            path = '/v1/jobs/veda_' + suffix * 32
            request = dict(VIDEO, ratio='16:9', references=refs)
            self.assertEqual(self.put(request, path=path)['ratio'], '16:9')
            self.put(dict(request, ratio='9:16'), path=path, status=409)
            self.put(dict(VIDEO, references=refs), path=path, status=409)
            receipt = self.finish(path)
            self.assertEqual((receipt['status'], receipt['ratio']), ('completed', '16:9'))
            self.assertEqual(self.put(request, path=path), receipt)
            with store.database(self.root) as db:
                folder = self.root / 'work' / store.job_row(db, 'owner', receipt['id'])['internal']
            graph = json.loads((folder / 'workflow.json').read_text())
            self.assertEqual('first_frame' in graph, bool(refs))
            for node in ('conditioning', 'summary'):
                self.assertEqual([graph[node]['inputs'][k] for k in ('width', 'height')], [1024, 576])
            self.assertEqual((folder / 'starts').read_text(), 'x')

    def test_jpeg_first_frame_and_input_isolation(self):
        key = store.digest(JPEG)
        request = dict(VIDEO, seconds=15, seed=0, references=[key])
        self.put(request, path=URL, status=409)
        self.upload(JPEG)
        self.put(request, path=URL, token=fixtures.OTHER, status=409)
        self.put(dict(fixtures.CREATE, mode='edit', references=[key]), status=422)
        self.assertEqual(self.put(request, path=URL)['first_frame_sha256'], key)
        result = self.finish()
        self.assertEqual(result['first_frame_sha256'], key)
        self.assertEqual(result['status'], 'completed')
        folder, = (self.root / 'work').iterdir()
        self.assertEqual((folder / 'input/frame.jpg').read_bytes(), JPEG)
        graph = json.loads((folder / 'workflow.json').read_text())
        self.assertEqual(graph['first_frame']['inputs']['image'], 'frame.jpg')
        self.assertEqual(graph['summary']['inputs']['frames'], 362)
        self.assertEqual(graph['noise']['inputs']['noise_seed'], 0)
        self.assertEqual(json.loads((folder / 'job.json').read_text()), dict(
            id=folder.name, memory_limit_gib=64, first_frame_sha256=key))

    def test_desktop_api_recovers_upload_and_download(self):
        def local_https(host, port, timeout):
            self.assertEqual((host, port), ('spark.example.ts.net', 9443))
            return http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=timeout)

        transport = fixtures.Client(dict(endpoint='https://spark.example.ts.net:9443', token=fixtures.OWNER,
                                         instanceId=self.auth['instanceId'], userId='owner'))
        frame = fixtures.png(level=0)
        fields = dict(VIDEO, prompt='  保留前后空白  ')
        origin = spark_veda.api_origin(transport.binding, ID, frame, fields)
        with patch.object(http.client, 'HTTPSConnection', local_https), patch.object(
                fixtures.Client, 'from_fd', return_value=transport):
            client = spark_veda.Api()
            self.upload(frame)
            self.assertEqual(client.submit(origin, frame, fields)['status'], 'staged')
            self.request(URL, status=404)
            saved = []
            queued = client.submit(origin, frame, fields, before_put=lambda: saved.append(ID))
            self.assertEqual(saved, [ID])
            self.assertEqual(queued['status'], 'queued')
            self.assertEqual(self.finish()['status'], 'completed')
            result = client.status(queued)
            self.assertEqual(result['sha256'], store.digest(MP4))
            destination = self.root / 'clip.tmp'
            destination.write_bytes(MP4[:5])
            client.download(result, destination)
            self.assertEqual(destination.read_bytes(), MP4)

    def test_large_png_resumes_from_verified_prefix(self):
        data = fixtures.png(3000, 2500, level=0)
        self.assertGreater(len(data), store.MAX_IMAGE)
        key = store.digest(data)
        self.upload(data)
        self.upload(data, 1)
        info = self.request('/v1/uploads/' + key)
        self.assertEqual(info, dict(complete=False, offset=2 * store.PART,
                                    prefix=store.digest(data[:2 * store.PART])))
        for i in range(2, (len(data) + store.PART - 1) // store.PART):
            info = self.upload(data, i)
        self.assertEqual(info, dict(offset=len(data), complete=True))
        self.put(dict(VIDEO, references=[key]), path=URL)
        self.assertEqual(self.finish()['status'], 'completed')
        folder, = (self.root / 'work').iterdir()
        self.assertEqual((folder / 'input/frame.png').read_bytes(), data)

    def test_no_untrusted_paths_code_or_policy(self):
        for fields in [dict(prompt=''), dict(prompt='a' * 30001), dict(seconds=3), dict(seconds=16),
                       dict(seconds=4.0), dict(seed=False), dict(seed=-1), dict(seed=2147483648),
                       dict(references=['../outside']), dict(references=['1' * 64] * 2),
                       dict(ratio='1:1'), dict(ratio=['16:9']), dict(ratio=None), dict(width=1024, height=576),
                       dict(workflow={'arbitrary': 1}), dict(memory_limit_gib=48), dict(worker='script')]:
            self.put(dict(VIDEO, **fields), path=URL, status=400)
        self.put(dict(VIDEO, model='minimax-h3-spark'), path=URL, status=403)
        self.put(fixtures.CREATE, path=URL, status=400)
        self.put(VIDEO, status=400)
        self.upload(JPEG[:-2], status=422)
        self.upload(JPEG + b'not media', status=422)
        self.request('/v1/uploads/' + '1' * 64 + '/parts/0', 'PUT', JPEG, status=400,
                     headers={'X-Part-Sha256': store.digest(JPEG), 'X-Total-Bytes': str(store.MAX_FRAME + 1)})
        self.assertIsNone(worker.claim(self.root)[0])

    def test_failed_oom_kill_and_private_log(self):
        for i, (prompt, code) in enumerate([('oom', 'spark_veda_oom'), ('killed', 'spark_veda_killed'),
                                            ('fail', 'spark_veda_failed')]):
            path = URL[:-1] + str(i)
            self.put(dict(VIDEO, prompt=prompt), path=path)
            result = self.finish(path)
            self.assertEqual(result['status'], 'failed')
            self.assertEqual(result['error_code'], code)
            self.assertEqual(result['memory_limit_gib'], 64)
            self.assertNotIn('log', result['error'])
            if prompt != 'fail':
                self.assertEqual(result['exit_code'], 137)
                self.assertEqual(result['memory_peak_bytes'], 63 * 1024**3)
                self.assertEqual(result['container_id'], 'd' * 64)
            if prompt == 'oom':
                self.assertTrue(result['oom_killed'])
                self.assertEqual(result['oom_source'], 'docker_events')
            else:
                self.assertNotIn('oom_killed', result)
            self.request(path + '/outputs/0', status=404)

    def test_image_and_video_serialize_even_when_start_ack_lost(self):
        self.put(VIDEO, path=URL)
        self.put()
        original = worker.invoke

        def lost(*args):
            original(*args)
            raise TimeoutError

        with worker.dispatcher(self.root), patch.object(worker, 'invoke', side_effect=lost):
            worker.step(self.root, self.image)
        self.assertEqual(self.request(URL)['phase'], 'manual_check')
        self.assertEqual(self.request()['status'], 'queued')
        self.assertEqual(self.finish()['status'], 'completed')
        self.assertEqual(self.request()['status'], 'queued')
        self.assertEqual(self.complete()['status'], 'succeeded')
        for folder in (self.root / 'work').iterdir():
            self.assertEqual((folder / 'starts').read_text(), 'x')
        self.put(VIDEO, path=URL, token=fixtures.OTHER)
        self.assertEqual(self.request(URL + '/cancel', 'POST', token=fixtures.OTHER)['status'], 'cancelled')
        self.assertEqual(self.request(URL)['status'], 'completed')
        self.assertIsNone(worker.claim(self.root)[0])
