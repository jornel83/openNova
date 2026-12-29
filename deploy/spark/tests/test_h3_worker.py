"""Local H3 worker and recovery contracts with synthetic PNGs and a stub profile."""
from contextlib import chdir
import fcntl
import json
import os
from pathlib import Path
from unittest.mock import patch

import test_api as fixtures
import store
import worker
from tools.image.providers import spark_worker as supervisor


STUB = """
from pathlib import Path

def run(run_id, prompt, reference_path, on_running, *, size, on_sampling, seed=42, count=1, on_image=None):
    with Path('starts').open('x') as log:
        log.write(size)
    base = Path.cwd() / 'reference.png'
    others = sorted(Path.cwd().glob('reference-*.png'))
    assert reference_path == ([base, *others] if others else base if base.exists() else None)
    on_running()
    output = Path('profile/test.png')
    for index in range(count):
        on_sampling(size)
        if on_image:
            on_image(index, Path('profile/bad.png') if index == 1 else output)
    return output
"""
SIZE = '1536x2048'


class H3WorkerTests(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        self.profile = self.image / 'spark_profile'
        (self.profile / 'generate.py').write_text(STUB)
        enabled = dict(version=1, create=[SIZE], edit=[SIZE, '864x1536'], multi=[SIZE])
        self.enterContext(patch.dict(os.environ, OPENNOVA_H3_IMAGE=json.dumps(enabled)))

    def edit(self, size=SIZE, *, series=False):
        first = fixtures.png(*store.H3_INPUTS[size])
        self.upload(first)
        spec = dict(fixtures.CREATE, mode='edit', size=size, references=[store.digest(first)])
        if series:
            other = fixtures.png(1024, 576)
            self.upload(other)
            spec.update(seed=89, count=3)
            spec['references'].append(store.digest(other))
        self.put(spec)

    def test_new_jobs_use_exact_sizes_and_legacy_jobs_cannot_gain_one(self):
        folder = self.root / fixtures.ID
        folder.mkdir()
        self.assertEqual(supervisor.EDIT_INPUTS, store.H3_INPUTS)
        create = store.image_job(fixtures.ID, fixtures.CREATE)
        with chdir(folder):
            for size in [None, True, [], '888x1184', '1536X2048', '1536x2048 ', '768x1024']:
                Path('job.json').write_text(json.dumps(dict(create, size=size)))
                with self.subTest(size=size), self.assertRaises(ValueError):
                    supervisor.read_job()
            for size in store.H3_SIZES:
                job = dict(create, size=size)
                Path('job.json').write_text(json.dumps(job))
                self.assertEqual(supervisor.read_job(), job)
            Path('state.json').write_text(json.dumps(dict(create, size=SIZE, status='running')))
            with self.assertRaises(ValueError):
                supervisor.read_state(create)

    def test_create_recovers_once_after_configuration_changes(self):
        raw = fixtures.png(1536, 2048)
        (self.profile / 'test.png').write_bytes(raw)
        spec = dict(fixtures.CREATE, size=SIZE)
        queued = self.put(spec)
        self.assertEqual(queued['size'], SIZE)
        self.assertNotIn('samplingSize', queued)
        os.environ.pop('OPENNOVA_H3_IMAGE')
        with worker.dispatcher(self.root):
            worker.step(self.root, self.image)
        result = self.complete()
        self.assertEqual(result['status'], 'succeeded')
        self.assertEqual(result['size'], SIZE)
        self.assertEqual(result['samplingSize'], SIZE)
        self.assertEqual(result['sha256'], store.digest(raw))
        self.assertEqual(result, self.put(spec))
        self.assertEqual(self.request(fixtures.URL + '/outputs/0')[0], raw)
        folder, = (self.root / 'work').iterdir()
        self.assertEqual((folder / 'starts').read_text(), SIZE)
        for name in ('job.json', 'state.json'):
            self.assertEqual(json.loads((folder / name).read_text())['size'], SIZE)

    def test_old_profile_must_not_run_reference_as_an_edit(self):
        # This fixture uses the original run() signature without reference_mode.
        os.environ['OPENNOVA_H3_IMAGE_REFERENCE'] = store.encode(dict(version=1, sizes=[SIZE]))
        raw = fixtures.png(512, 512)
        self.upload(raw)
        spec = dict(fixtures.CREATE, mode='reference', size=SIZE, references=[store.digest(raw)])
        self.put(spec)
        result = self.complete()
        self.assertEqual(result['status'], 'failed')
        self.assertNotIn('samplingSize', result)
        folder, = (self.root / 'work').iterdir()
        self.assertFalse((folder / 'starts').exists())
        self.assertEqual(self.put(spec), result)

    def test_detached_supervisor_preserves_every_canvas_with_zero_one_or_two_references(self):
        auxiliary = fixtures.png(512, 512)
        self.assertEqual(len(store.H3_SIZES), 10)
        for index, size in enumerate(store.H3_SIZES, 1):
            raw = fixtures.png(*map(int, size.split('x')))
            (self.profile / 'test.png').write_bytes(raw)
            base = fixtures.png(*store.H3_INPUTS[size])
            for count in range(3):
                with self.subTest(size=size, references=count):
                    folder = self.root / f'h3-image-{index*3+count:032x}'
                    folder.mkdir()
                    (folder / 'profile').symlink_to(self.profile, target_is_directory=True)
                    refs = [base, auxiliary][:count]
                    for name, data in zip(('reference.png', 'reference-02.png'), refs):
                        (folder / name).write_bytes(data)
                    spec = dict(fixtures.CREATE, mode='edit' if refs else 'create', size=size,
                                references=[store.digest(data) for data in refs])
                    job = store.image_job(folder.name, spec)
                    (folder / 'job.json').write_text(json.dumps(job))
                    (folder / 'prompt.txt').write_text(spec['prompt'])
                    result = worker.invoke(self.image, folder, 'run')
                    self.assertEqual(result, dict(job, status='succeeded', samplingSize=size,
                                                  bytes=len(raw), sha256=store.digest(raw)))
                    self.assertEqual((folder / 'starts').read_text(), size)
                    self.assertEqual((folder / 'output.png').read_bytes(), raw)

    def test_portrait_creation_has_no_legacy_edit_input(self):
        os.environ['OPENNOVA_H3_IMAGE'] = json.dumps(dict(version=1, create=['864x1536'], edit=[], multi=[]))
        spec = dict(fixtures.CREATE, size='864x1536')
        self.put(spec)
        raw = fixtures.png(864, 1536)
        (self.profile / 'test.png').write_bytes(raw)
        receipt = self.complete()
        self.assertEqual(receipt['samplingSize'], '864x1536')
        self.assertIsNone(receipt['referenceSha256'])
        self.assertEqual(self.request(fixtures.URL + '/outputs/0')[0], raw)
        self.assertEqual(self.put(spec), receipt)
        folder, = (self.root / 'work').iterdir()
        self.assertFalse(list(folder.glob('reference*.png')))

    def test_same_base_cannot_substitute_2k_output_for_1k_request(self):
        os.environ['OPENNOVA_H3_IMAGE'] = json.dumps(dict(version=1, create=[], edit=['960x1280', SIZE], multi=[]))
        self.assertEqual(store.H3_INPUTS['960x1280'], store.H3_INPUTS[SIZE])
        self.edit('960x1280')
        base = fixtures.png(768, 1024)
        self.put(dict(fixtures.CREATE, mode='edit', size=SIZE, references=[store.digest(base)]), status=409)
        (self.profile / 'test.png').write_bytes(fixtures.png(1536, 2048))
        receipt = self.complete()
        self.assertEqual(receipt['reason'], 'spark_image_output_publish_failed')
        self.assertNotIn('samplingSize', receipt)
        self.request(fixtures.URL + '/outputs/0', status=404)

    def test_explicit_legacy_portrait_edit_keeps_720_input(self):
        self.edit('864x1536')
        (self.profile / 'test.png').write_bytes(fixtures.png(864, 1536))
        self.assertEqual(self.complete()['status'], 'succeeded')

    def test_same_ratio_wrong_pixels_never_linked_or_published(self):
        self.edit()
        (self.profile / 'test.png').write_bytes(fixtures.png(768, 1024))
        result = self.complete()
        self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
        self.assertNotIn('samplingSize', result)
        folder, = (self.root / 'work').iterdir()
        self.assertFalse((folder / 'output.png').exists())
        self.request(fixtures.URL + '/outputs/0', status=404)

    def test_multi_series_keeps_only_valid_prefix(self):
        self.edit(series=True)
        raw = fixtures.png(1536, 2048)
        (self.profile / 'test.png').write_bytes(raw)
        (self.profile / 'bad.png').write_bytes(fixtures.png(2048, 1536))
        result = self.complete()
        self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
        self.assertEqual(result['size'], SIZE)
        self.assertEqual(result['samplingSize'], SIZE)
        self.assertEqual(result['outputs'], [dict(index=0, seed=89, bytes=len(raw), sha256=store.digest(raw))])
        self.assertEqual(self.request(fixtures.URL + '/outputs/0')[0], raw)
        self.request(fixtures.URL + '/outputs/1', status=404)
        folder, = (self.root / 'work').iterdir()
        self.assertFalse((folder / 'output-1.png').exists())

    def test_matching_png_needs_matching_sampling_evidence(self):
        (self.profile / 'test.png').write_bytes(fixtures.png(1536, 2048))
        for index, callback in enumerate(('pass', 'on_sampling("2048x1536")',
                                          'on_sampling(size); on_sampling(size)'), 1):
            with self.subTest(callback=callback):
                folder = self.root / f'h3-image-{index:032x}'
                folder.mkdir()
                (folder / 'profile').symlink_to(self.profile, target_is_directory=True)
                (self.profile / 'generate.py').write_text(STUB.replace('on_sampling(size)', callback))
                spec = dict(fixtures.CREATE, size=SIZE)
                job = store.image_job(folder.name, spec)
                (folder / 'job.json').write_text(json.dumps(job))
                (folder / 'prompt.txt').write_text(spec['prompt'])
                result = worker.invoke(self.image, folder, 'run')
                self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
                self.assertNotIn('samplingSize', result)
                self.assertFalse((folder / 'output.png').exists())

    def test_first_sampling_callback_cannot_be_reused(self):
        self.edit(series=True)
        (self.profile / 'generate.py').write_text(STUB.replace('on_sampling(size)', 'if index == 0: on_sampling(size)'))
        raw = fixtures.png(1536, 2048)
        (self.profile / 'test.png').write_bytes(raw)
        (self.profile / 'bad.png').write_bytes(raw)
        result = self.complete()
        self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
        self.assertEqual(result['samplingSize'], SIZE)
        self.assertEqual(len(result['outputs']), 1)
        self.assertEqual(self.request(fixtures.URL + '/outputs/0')[0], raw)
        self.request(fixtures.URL + '/outputs/1', status=404)

    def test_series_completion_has_one_top_level_sampling_size(self):
        self.edit(series=True)
        raw = fixtures.png(1536, 2048)
        (self.profile / 'test.png').write_bytes(raw)
        (self.profile / 'bad.png').write_bytes(raw)
        result = self.complete()
        self.assertEqual(result['status'], 'succeeded')
        self.assertEqual(result['samplingSize'], SIZE)
        self.assertEqual(result['outputs'], [dict(index=i, seed=89 + i, bytes=len(raw), sha256=store.digest(raw))
                                             for i in range(3)])

    def test_interrupted_series_retains_evidence_for_published_prefix(self):
        self.edit(series=True)
        with worker.dispatcher(self.root):
            row, _ = worker.claim(self.root)
            worker.prepare(self.root, row, self.image)
        folder = worker.work_dir(self.root, row['internal'])
        job = json.loads((folder / 'job.json').read_text())
        raw = fixtures.png(1536, 2048)
        (folder / 'output-0.png').write_bytes(raw)
        item = dict(index=0, seed=89, bytes=len(raw), sha256=store.digest(raw))
        state = dict(job, status='running', samplingSize=SIZE, outputs=[item])
        (folder / 'state.json').write_text(json.dumps(state))
        with (folder / 'supervisor.lock').open('w') as lease, worker.dispatcher(self.root):
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            worker.step(self.root, self.image)
            running = self.request()
            self.assertEqual(running['status'], 'running')
            self.assertEqual(running['samplingSize'], SIZE)
            self.assertEqual(running['outputs'], [item])
        interrupted = self.complete()
        self.assertEqual(interrupted['reason'], 'spark_image_worker_interrupted')
        self.assertEqual(interrupted['samplingSize'], SIZE)
        self.assertEqual(interrupted['outputs'], [item])

    def prepare_recovery(self):
        self.put(dict(fixtures.CREATE, size=SIZE))
        with worker.dispatcher(self.root):
            row, _ = worker.claim(self.root)
            worker.prepare(self.root, row, self.image)
        folder = worker.work_dir(self.root, row['internal'])
        job = json.loads((folder / 'job.json').read_text())
        (folder / 'supervisor.lock').touch()
        return folder, job

    def test_recovered_valid_digest_wrong_png_is_terminal(self):
        folder, job = self.prepare_recovery()
        wrong = fixtures.png(2048, 1536)
        (folder / 'output.png').write_bytes(wrong)
        state = dict(job, status='succeeded', samplingSize=SIZE, bytes=len(wrong), sha256=store.digest(wrong))
        (folder / 'state.json').write_text(json.dumps(state))
        self.assertEqual(self.complete()['reason'], 'spark_image_output_publish_failed')
        self.request(fixtures.URL + '/outputs/0', status=404)
        self.assertFalse((folder / 'starts').exists())
        self.assertIsNone(worker.claim(self.root)[0])

    def test_recovered_correct_canvas_corrupt_digest_is_not_published(self):
        folder, job = self.prepare_recovery()
        raw = fixtures.png(1536, 2048)
        (folder / 'output.png').write_bytes(raw)
        state = dict(job, status='succeeded', samplingSize=SIZE, bytes=len(raw), sha256='0' * 64)
        (folder / 'state.json').write_text(json.dumps(state))
        self.assertEqual(self.complete()['reason'], 'spark_image_output_publish_failed')
        self.request(fixtures.URL + '/outputs/0', status=404)
        self.assertIsNone(worker.claim(self.root)[0])

    def test_unproven_terminal_state_is_rejected_even_if_png_matches(self):
        folder, job = self.prepare_recovery()
        raw = fixtures.png(1536, 2048)
        (folder / 'output.png').write_bytes(raw)
        state = dict(job, status='succeeded', bytes=len(raw), sha256=store.digest(raw))
        with patch('worker.invoke', return_value=state):
            result = self.complete()
        self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
        self.assertNotIn('samplingSize', result)
        self.request(fixtures.URL + '/outputs/0', status=404)

    def test_missing_size_pauses_until_lease_release_and_never_restarts(self):
        folder, job = self.prepare_recovery()
        del job['size']
        state = dict(job, status='running')
        (folder / 'state.json').write_text(json.dumps(state))
        with (folder / 'supervisor.lock').open() as lease, worker.dispatcher(self.root):
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            worker.step(self.root, self.image)
            self.assertEqual(self.request()['phase'], 'manual_check')
        result = self.complete()
        self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
        self.assertEqual(result['size'], SIZE)
        self.assertFalse((folder / 'starts').exists())
        self.assertEqual(json.loads((folder / 'state.json').read_text()), state)
