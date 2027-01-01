"""Host-side H3 sessions with real locks, receipts and PNGs, but no Docker or GPU."""
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import chdir
import fcntl
import json
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import test_api as fixtures
import resident
import store
from tools.image.providers import spark_worker as supervisor


SIZE = '960x1280'
CID = 'd' * 64
OBJECT = 'model/fwd/test.o'
HEALTHY = dict(available_gib=100, memory_current=45 << 30)


def save(path, value):
    path.write_text(json.dumps(value))


class PoolTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.marker = self.root / '.h3-resident'
        self.starts, self.stops = [], []
        self.sequence = 0
        self.mutate = lambda meta: None
        self.logs = self.enterContext(patch.object(resident.subprocess, 'run'))
        self.logs.return_value.stdout = f'FA4_CACHE phase=image event=disk-hit object={OBJECT}\n'.encode()
        runner = SimpleNamespace(UNSET_SEED=object(), series_output=lambda out, *a, **k: out / 'smoke.png')
        self.profile = SimpleNamespace(ROOT=self.root, edit_runner=runner, run=self.generate,
                                       check_native_base=Mock())
        probe = SimpleNamespace(validate_geometry=lambda spec: None,
                                sampling_size=lambda proof, seed, spec: proof['size'])
        self.modules = (supervisor, self.profile, probe)
        self.loader = self.enterContext(patch.object(resident, 'load_profile', return_value=self.modules))
        self.pool = resident.Pool(self.root, 60)
        self.addCleanup(self.pool.close)

    def stage(self, owner='alice', size=SIZE, *, edit=False):
        self.sequence += 1
        name = f'h3-image-{self.sequence:032x}'
        folder = self.root / name
        folder.mkdir()
        spec = dict(fixtures.CREATE, size=size, prompt=f'合成测试图 {self.sequence}')
        if edit:
            data = fixtures.png(*store.H3_INPUTS[size])
            (folder / 'reference.png').write_bytes(data)
            spec.update(mode='edit', references=[store.digest(data)], seed=19)
        save(folder / 'job.json', store.image_job(name, spec))
        (folder / 'prompt.txt').write_text(spec['prompt'])
        return dict(internal=name, owner=owner, request=json.dumps(spec)), folder

    def generate(self, name, prompt, reference, on_running, *, resident, size, seed, on_sampling):
        """Model the container's ready/stop protocol from the real host monitor thread."""
        self.assertEqual(self.starts, self.stops)
        self.assertEqual(self.marker.read_text(), name)
        self.starts.append(name)
        out = self.root / 'runs' / name / 'image'
        out.mkdir(parents=True)
        cache = out.parent / 'cache'
        (cache / OBJECT).parent.mkdir(parents=True)
        (cache / OBJECT).write_bytes(b'warm')
        refs = [store.digest(reference.read_bytes())] if reference else []
        spec = self.geometry(prompt, refs)
        save(out / 'fa4-warm.json', dict(geometry=spec, objects={OBJECT: dict(bytes=4, sha256=store.digest(b'warm'))}))
        (out / 'cid').write_text(CID)
        inbox, results = resident.mounts(out, cache, time.monotonic() + 900)
        png = fixtures.png(*map(int, size.split('x')))
        try:
            self.draw(resident, out, spec, 42 if seed is self.profile.edit_runner.UNSET_SEED else seed, png)
            limit = time.monotonic() + 5
            while not (inbox / 'stop').exists():
                if time.monotonic() > limit:
                    raise RuntimeError('simulated monitor stalled')
                source = inbox / str(resident.index)
                target = results / str(resident.index)
                if (source / 'ready').exists() and not target.exists():
                    request = json.loads((source / 'request.json').read_text())
                    ref = source / 'reference.png'
                    refs = [store.digest(ref.read_bytes())] if ref.exists() else []
                    self.assertEqual(request['referenceSha256'], refs[0] if refs else None)
                    target.mkdir()
                    spec = self.geometry(request['prompt'], refs)
                    save(target / 'fa4-geometry.json', spec)
                    self.draw(resident, target, spec, request['seed'], png)
                resident.tick(CID, HEALTHY, False)
                time.sleep(.002)
        finally:
            save(out / 'cleanup.json', dict(cid=CID))
            self.stops.append(name)

    @staticmethod
    def geometry(prompt, refs):
        return dict(native=True, task='edit' if refs else 'create',
                    prompt_sha256=store.digest(prompt.encode()), references_sha256=refs)

    def draw(self, session, out, spec, seed, png):
        folder = session.active.folder
        self.assertEqual(self.marker.read_text(), session.first_id)
        with (folder / 'supervisor.lock').open() as lease, self.assertRaises(BlockingIOError):
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assertEqual(resident.read(folder / 'state.json')['status'], 'running')
        index, refs = session.index, spec['references_sha256']
        proof = dict(residentIndex=index, requestId=f'{index:032x}', size=session.size,
                     seed=seed, references_sha256=refs)
        meta = dict(promptSha256=spec['prompt_sha256'], referenceSha256=refs[0] if refs else None,
                    residentIndex=index, cacheHits=[OBJECT], sha256=store.digest(png), bytes=len(png),
                    seconds=.01, sampling=proof)
        self.mutate(meta)
        (out / 'smoke.png').write_bytes(png)
        save(out / f'sampling-{seed}.json', proof)
        save(out / 'smoke.json', meta)

    def complete(self, *args, **kwargs):
        row, folder = self.stage(*args, **kwargs)
        result = self.pool.run(row, folder)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(result, resident.read(folder / 'state.json'))
        self.assertEqual(result['samplingSize'], result['size'])
        self.assertEqual(result['sha256'], store.digest((folder / 'output.png').read_bytes()))
        with (folder / 'supervisor.lock').open() as lease:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with self.assertRaises(FileExistsError):
            self.pool.run(row, folder)
        return resident.read(folder / 'resident.json')

    def test_shared_session_distinct_receipts_and_four_job_limit(self):
        receipts = [self.complete(edit=edit) for edit in [False, True, False, True, False]]
        self.assertEqual([r['index'] for r in receipts], [0, 1, 2, 3, 0])
        self.assertEqual([r['reused'] for r in receipts], [False, True, True, True, False])
        self.assertEqual(len({r['requestId'] for r in receipts[:4]}), 4)
        self.assertEqual(len(self.starts), 2)
        self.assertEqual([r['session'] for r in receipts], [self.starts[0]] * 4 + [self.starts[1]])
        self.assertEqual(self.logs.call_count, 2)
        self.assertEqual(self.loader.call_count, 1)
        runs = sorted((self.root / 'runs').iterdir())
        self.assertEqual(len(runs), len(receipts))
        for run, receipt in zip(runs, receipts):
            proof = resident.read(run / 'image/smoke.json')['sampling']
            self.assertEqual(proof['requestId'], receipt['requestId'])
            self.assertEqual(proof['residentIndex'], receipt['index'])

    def test_owner_canvas_and_idle_expiry_release_before_new_start(self):
        def row(owner='alice', size=SIZE):
            return dict(owner=owner, request=json.dumps(dict(fixtures.CREATE, size=size)))

        self.assertTrue(self.pool.compatible(row()))
        self.complete(edit=True)
        self.assertTrue(self.pool.compatible(row()))
        self.assertFalse(self.pool.compatible(row(owner='bob')))
        self.assertFalse(self.pool.compatible(row(size='1024x1024')))
        self.complete(owner='bob')
        self.complete(owner='bob', size='1024x1024')
        self.assertEqual(len(self.starts), 3)
        self.assertEqual(self.marker.read_text(), self.starts[-1])
        self.pool.poll()
        self.assertEqual(self.stops, self.starts[:2])
        self.pool.session.expires = 0
        self.assertFalse(self.pool.compatible(row(owner='bob', size='1024x1024')))
        self.pool.poll()
        self.assertIsNone(self.pool.session)
        self.assertEqual(self.starts, self.stops)
        self.assertFalse(self.marker.exists())

    def test_uncleared_marker_cannot_be_overwritten_or_restart_old_profile(self):
        self.marker.write_text(fixtures.ID)
        result = self.pool.run(*self.stage())
        self.assertEqual(result['reason'], 'spark_image_deployment_unavailable')
        self.assertFalse(self.starts)
        self.assertIsNone(self.pool.session)
        self.pool.close()
        self.assertEqual(self.marker.read_text(), fixtures.ID)

    def test_orientation_failure_on_staged_edit_never_signals_ready(self):
        self.complete()
        session = self.pool.session
        self.profile.check_native_base.side_effect = ValueError('non-identity EXIF orientation')
        row, folder = self.stage(edit=True)
        result = self.pool.run(row, folder)
        self.assertEqual(result['reason'], 'spark_image_output_publish_failed')
        inbox = session.inbox / '1'
        self.profile.check_native_base.assert_called_once_with(inbox / 'reference.png', store.H3_INPUTS[SIZE])
        self.assertEqual((inbox / 'reference.png').read_bytes(), (folder / 'reference.png').read_bytes())
        self.assertFalse((inbox / 'ready').exists())
        self.assertFalse((session.results / '1').exists())
        self.assertFalse((folder / 'output.png').exists())
        self.assertTrue(session.closing)
        self.pool.close()
        self.assertEqual(self.stops, self.starts)
        self.assertFalse(self.marker.exists())

    def test_bad_prompt_or_reference_never_enters_profile(self):
        for file in ['prompt.txt', 'reference.png', 'job.json']:
            row, folder = self.stage(edit=True)
            (folder / file).write_bytes(b'changed')
            state = self.pool.run(row, folder)
            self.assertEqual(state['reason'], 'spark_image_deployment_unavailable')
        self.assertFalse(self.starts)

    def test_only_explicit_single_create_or_edit_can_acquire_a_lease(self):
        for ttl in [0, -1, 241, 1.0, True]:
            with self.assertRaises(ValueError):
                resident.Pool(self.root, ttl)
        row, folder = self.stage(edit=True)
        spec = json.loads(row['request'])
        for invalid in [fixtures.CREATE, dict(spec, mode='reference'), dict(spec, count=2),
                        dict(spec, references=spec['references'] * 2), dict(spec, model='other')]:
            with self.assertRaises(ValueError):
                self.pool.run(dict(row, request=json.dumps(invalid)), folder)
        self.assertFalse((folder / 'supervisor.lock').exists())
        self.loader.assert_not_called()

    def test_initial_disk_hit_is_required_even_when_receipt_claims_it(self):
        self.logs.return_value.stdout = b''
        state = self.pool.run(*self.stage())
        self.assertEqual(state['reason'], 'spark_image_output_publish_failed')
        self.assertTrue(self.pool.session.closing)

    def test_cache_tampering_blocks_next_send(self):
        self.complete()
        session = self.pool.session
        (session.cache / OBJECT).write_bytes(b'cold')
        state = self.pool.run(*self.stage())
        self.assertEqual(state['reason'], 'spark_image_output_publish_failed')
        self.assertFalse((session.inbox / '1').exists())
        self.assertTrue(session.closing)

    def test_reused_result_requires_fresh_request_size_digest_and_cache_hits(self):
        mutations = [lambda m: m['sampling'].update(requestId='0' * 32),
                     lambda m: m['sampling'].update(size='1280x960'),
                     lambda m: m['sampling'].update(references_sha256=[]),
                     lambda m: m.update(cacheHits=[]),
                     lambda m: m.update(promptSha256='a' * 64),
                     lambda m: m.update(sha256='b' * 64)]
        for mutate in mutations:
            self.complete()
            self.mutate = mutate
            row, folder = self.stage(edit=True)
            state = self.pool.run(row, folder)
            self.assertEqual(state['reason'], 'spark_image_output_publish_failed')
            self.assertFalse((folder / 'resident.json').exists())
            self.assertNotIn('samplingSize', state)
            self.pool.close()
            self.mutate = lambda meta: None

    def test_profile_failures_resolve_waiter_and_retire_without_retry(self):
        for error, reason in [(RuntimeError('PSI stop'), 'memory_pressure'),
                              (RuntimeError('GiB startup threshold'), 'memory_pressure'),
                              (BlockingIOError(), 'gpu_reserved'), (RuntimeError(), 'generation_failed')]:
            self.profile.run = Mock(side_effect=error)
            state = self.pool.run(*self.stage())
            self.assertEqual(state['reason'], 'spark_image_' + reason)
            self.profile.run.assert_called_once()
            self.pool.poll()
            self.assertIsNone(self.pool.session)

    def test_import_failure_is_recoverable_by_status_without_manual_replay(self):
        for error in [ImportError('missing profile'), RuntimeError('source revision changed')]:
            self.loader.side_effect = error
            row, folder = self.stage()
            state = self.pool.run(row, folder)
            job = supervisor.read_job(folder)
            expected = dict(job, status='failed', reason='spark_image_deployment_unavailable')
            self.assertEqual(state, expected)
            with chdir(folder):
                self.assertEqual(supervisor.status(job), expected)
            self.assertIsNone(self.pool.session)
            self.assertFalse(self.starts)
        self.loader.side_effect = None
        self.complete()

    def test_thread_start_failure_does_not_leave_unjoinable_session(self):
        with patch.object(threading.Thread, 'start', side_effect=RuntimeError('thread unavailable')):
            state = self.pool.run(*self.stage())
        self.assertEqual(state['status'], 'failed')
        self.assertIsNone(self.pool.session)
        self.assertFalse(self.marker.exists())
        self.pool.close()
        self.complete()

    def idle(self):
        ticket = resident.Ticket(self.root / fixtures.ID, dict(id=fixtures.ID, size=SIZE), 'stub', None, Future())
        session = resident.Session(self.modules, 'alice', 30, ticket)
        session.inbox = self.root
        session.active = None
        session.expires = time.monotonic() + 30
        session.deadline = time.monotonic() + 900
        return session, ticket

    def test_concurrent_admission_has_one_winner_and_no_expired_reuse(self):
        session, ticket = self.idle()
        barrier = threading.Barrier(2, timeout=2)

        def admit(prompt):
            barrier.wait()
            return session.admit('alice', ticket._replace(prompt=prompt))

        with ThreadPoolExecutor(max_workers=2) as workers:
            wins = list(workers.map(admit, ['one', 'two']))
        self.assertEqual(sum(wins), 1)
        self.assertEqual(session.active.prompt, ['one', 'two'][wins.index(True)])
        session.active = None
        session.expires = time.monotonic() - 1
        self.assertFalse(session.admit('alice', ticket))

    def test_pressure_or_short_remaining_lifetime_blocks_unsent_followup(self):
        for sample, pending in [(HEALTHY, True), (dict(HEALTHY, available_gib=79), False),
                                (dict(HEALTHY, memory_current=90 << 30), False),
                                (dict(available_gib=100), False), (HEALTHY, False)]:
            session, ticket = self.idle()
            self.assertTrue(session.admit('alice', ticket))
            if sample is HEALTHY and not pending:
                session.deadline = time.monotonic() + resident.RESERVE_SECONDS
            with self.assertRaisesRegex(RuntimeError, 'PSI'):
                session.tick(CID, sample, pending)
            self.assertTrue(session.closing)
            self.assertFalse(session.sent)
            self.assertFalse(list(self.root.iterdir()))

    def test_pending_psi_holds_output_and_idle_shutdown_has_a_deadline(self):
        session, ticket = self.idle()
        session.active, session.out = ticket, self.root
        save(self.root / 'smoke.json', {})
        session.validate = Mock(return_value={'samplingSize': SIZE})
        session.tick(CID, HEALTHY, True)
        session.validate.assert_not_called()
        self.assertFalse(ticket.result.done())
        session.tick(CID, HEALTHY, False)
        self.assertEqual(ticket.result.result(timeout=1)['samplingSize'], SIZE)
        self.assertFalse(session.admit('alice', ticket))
        session.tick(CID, HEALTHY, False)
        self.assertTrue((self.root / 'stop').exists())
        session.stop_time -= 16
        with self.assertRaisesRegex(RuntimeError, 'shutdown timeout'):
            session.tick(CID, HEALTHY, False)

    def test_unconfirmed_release_keeps_dispatch_fence(self):
        session, _ = self.idle()
        session.thread = Mock()
        self.pool.session = session
        self.pool.marker = self.marker
        self.marker.write_text(fixtures.ID)
        with self.assertRaises(OSError):
            self.pool.close()
        session.thread.join.assert_called_once_with(timeout=45)
        session.thread.is_alive.return_value = False
        session.out = self.root / 'runs' / fixtures.ID / 'image'
        session.out.mkdir(parents=True)
        (session.out / 'cid').write_text(CID)
        with self.assertRaises(OSError):
            self.pool.close()
        self.assertIs(self.pool.session, session)
        save(session.out / 'cleanup.json', dict(cid='c' * 64))
        with self.assertRaises(OSError):
            self.pool.close()
        (session.out / 'cleanup.json').write_text('{')
        with self.assertRaises(OSError):
            self.pool.close()
        self.assertIs(self.pool.session, session)
        self.assertEqual(self.marker.read_text(), fixtures.ID)
        save(session.out / 'cleanup.json', dict(cid=CID))
        self.pool.close()
        self.assertIsNone(self.pool.session)
        self.assertFalse(self.marker.exists())

    def test_prepared_but_unstarted_containers_need_no_cleanup_proof(self):
        def prepare_only(name, *args, **kwargs):
            for stage in ('geometry', 'warm', 'image'):
                path = self.profile.ROOT / 'runs' / name / stage
                path.mkdir(parents=True)
                save(path / 'request.json', {})
            raise RuntimeError('creation did not start')

        self.profile.run = prepare_only
        result = self.pool.run(*self.stage())
        self.assertEqual(result['status'], 'failed')
        self.assertTrue(self.marker.is_file())
        self.pool.close()
        self.assertIsNone(self.pool.session)
        self.assertFalse(self.marker.exists())

    def test_incomplete_cleanup_before_image_mounts_still_holds_session(self):
        for name in ('geometry', 'warm'):
            with self.subTest(stage=name):
                row, folder = self.stage()
                stage = self.profile.ROOT / 'runs' / folder.name / name

                def interrupted(*args, **kwargs):
                    stage.mkdir(parents=True)
                    (stage / 'cid').write_text(CID)
                    raise RuntimeError('interrupted stage')

                self.profile.run = interrupted
                self.assertEqual(self.pool.run(row, folder)['status'], 'failed')
                session = self.pool.session
                self.assertIsNone(session.out)
                with self.assertRaises(OSError):
                    self.pool.close()
                self.assertIs(self.pool.session, session)
                self.assertEqual(self.marker.read_text(), folder.name)
                save(stage / 'cleanup.json', dict(cid=CID))
                self.pool.close()
                self.assertIsNone(self.pool.session)
                self.assertFalse(self.marker.exists())

    def test_reused_session_needs_independent_cleanup_for_every_first_job_container(self):
        first = self.complete()['session']
        self.assertTrue(self.complete(edit=True)['reused'])
        session = self.pool.session
        session.retire()
        session.thread.join(timeout=3)
        self.assertFalse(session.thread.is_alive())
        run = self.profile.ROOT / 'runs' / first
        stages = {'geometry': 'a' * 64, 'warm': 'b' * 64, 'image': CID}
        for name, identity in stages.items():
            if name != 'image':
                (run / name).mkdir()
                (run / name / 'cid').write_text(identity)
                save(run / name / 'cleanup.json', dict(cid=identity))

        def blocked():
            with self.assertRaises(OSError):
                self.pool.close()
            self.assertIs(self.pool.session, session)
            self.assertEqual(self.pool.marker, self.marker)
            self.assertEqual(self.marker.read_text(), first)

        for name, identity in stages.items():
            cid, proof = run / name / 'cid', run / name / 'cleanup.json'
            other = next(value for value in stages.values() if value != identity)
            for artifact in (cid, proof):
                original = artifact.read_bytes()
                artifact.unlink()
                with self.subTest(stage=name, missing=artifact.name):
                    blocked()
                artifact.symlink_to(run / 'nonexistent')
                with self.subTest(stage=name, dangling=artifact.name):
                    blocked()
                artifact.unlink()
                artifact.write_bytes(original)
            for value in ['{', '[]', json.dumps(dict(cid=other)),
                          '{"cid":"' + other + '","cid":"' + identity + '"}']:
                with self.subTest(stage=name, malformed=value):
                    proof.write_text(value)
                    blocked()
            with self.subTest(stage=name, malformed='matching invalid container ID'):
                cid.write_text(identity.upper())
                save(proof, dict(cid=identity.upper()))
                blocked()
            cid.write_text(identity)
            save(proof, dict(cid=identity))
        self.pool.close()
        self.assertIsNone(self.pool.session)
        self.assertFalse(self.marker.exists())
