"""Exercise the real scheduler and receipt transactions with a synthetic H3 pool."""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import signal
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

import test_api as fixtures
import test_resident_pool as host
import resident
import store
import worker


SETTING = 'OPENNOVA_H3_RESIDENT_SECONDS'
SIZES = 'OPENNOVA_H3_RESIDENT_SIZES'
SIZE = '960x1280'
SPEC = dict(fixtures.CREATE, size=SIZE)
MUSIC = 'music_' + '2' * 32
SONG = dict(model=store.MUSIC_MODEL, prompt='test', lyrics='', seconds=10, seed=0)
VEDA = 'veda_' + '3' * 32
VIDEO = dict(model=store.VEDA_MODEL, prompt='test', references=[], seconds=4, seed=1101)


class DispatchTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.image = self.root / 'image'
        (self.image / 'spark_profile').mkdir(parents=True)
        self.enterContext(patch.dict(os.environ, HOME=str(self.root), OPENNOVA_SPARK_DATA=str(self.root),
                                     OPENNOVA_H3_IMAGE=store.encode(dict(version=1, create=[SIZE], edit=[], multi=[]))))
        os.environ.pop(SIZES, None)
        store.initialize(self.root)
        (self.root / 'work').mkdir()
        self.pool = Mock(spec=['poll', 'close', 'run', 'compatible'])
        self.pool.session = None
        self.pool.compatible.return_value = True
        self.constructor = self.enterContext(patch.object(resident, 'Pool', return_value=self.pool))
        self.eligible = self.enterContext(patch.object(resident, 'eligible', wraps=resident.eligible))
        self.invoke = self.enterContext(patch.object(worker, 'invoke'))
        self.process_music = self.enterContext(patch.object(worker, 'process_music'))

    def put(self, job=fixtures.ID, spec=SPEC, owner='owner'):
        with store.database(self.root, write=True) as db:
            return store.submit(db, owner, job, spec, self.root)

    def row(self, job=fixtures.ID, owner='owner'):
        with store.database(self.root) as db:
            return store.job_row(db, owner, job)

    def step(self, **kwargs):
        return worker.step(self.root, self.image, pool=self.pool, **kwargs)

    def result(self, row, folder):
        current = self.row(row['id'], row['owner'])
        self.assertEqual(current['status'], 'running')
        job = json.loads((folder / 'job.json').read_text())
        self.assertEqual(job['id'], row['internal'])
        data = fixtures.png(*map(int, job['size'].split('x')))
        (folder / 'output.png').write_bytes(data)
        return dict(job, status='succeeded', samplingSize=job['size'], bytes=len(data), sha256=store.digest(data))

    def test_opt_in_limits_and_default_detached_path(self):
        for seconds in ('', '0', '-1', '01', '1.2', '120 ', '241', '5000', 'true'):
            with patch.dict(os.environ, {SETTING: seconds}):
                self.assertIsNone(worker.resident_pool(self.image))
        self.constructor.assert_not_called()
        for seconds in ('1', '60', '120', '210', '240'):
            with patch.dict(os.environ, {SETTING: seconds}):
                self.assertIs(worker.resident_pool(self.image), self.pool)
                self.constructor.assert_called_with(self.image, int(seconds))
        self.put()
        self.invoke.side_effect = lambda _, folder, action: self.result(self.row(), folder)
        worker.step(self.root, self.image)
        self.assertEqual(self.invoke.call_args.args[-1], 'start')
        self.assertFalse(self.pool.mock_calls)

    def test_size_allowlist_defaults_to_portrait_and_rejects_entire_invalid_lists(self):
        rows = {size: dict(request=json.dumps(dict(SPEC, size=size))) for size in store.H3_SIZES}

        def enabled():
            return {size for size, row in rows.items() if resident.enabled_size(row)}

        self.assertEqual(enabled(), {SIZE})
        os.environ[SIZES] = '1024x1024,1280x960'
        self.assertEqual(enabled(), {'1024x1024', '1280x960'})
        for value in ['', '960X1280', '960x1280,', '960x1280, 1280x960', '960x1280,1x1',
                      '960x1280,960x1280', '960x1280\n', '*']:
            with self.subTest(value=value), patch.dict(os.environ, {SIZES: value}):
                self.assertEqual(enabled(), set())

    def test_size_gate_routes_to_detached_runner_unless_explicitly_enabled(self):
        landscape = '1280x960'
        os.environ['OPENNOVA_H3_IMAGE'] = store.encode(dict(version=1, create=[SIZE, landscape], edit=[], multi=[]))
        self.pool.run.side_effect = self.result
        for n, (sizes, size, reuse) in enumerate([(None, landscape, False), (landscape, landscape, True),
                                                  ('960x1280,bad', SIZE, False)]):
            if sizes is not None:
                os.environ[SIZES] = sizes
            job = f'h3-image-{n:032x}'
            self.put(job, dict(SPEC, size=size))
            self.invoke.side_effect = lambda _, folder, action: self.result(self.row(job), folder)
            self.pool.reset_mock()
            self.invoke.reset_mock()
            self.assertTrue(self.step())
            self.assertEqual(self.row(job)['status'], 'succeeded')
            if reuse:
                self.pool.compatible.assert_called_once()
                self.pool.run.assert_called_once()
                self.invoke.assert_not_called()
            else:
                self.pool.compatible.assert_not_called()
                self.pool.close.assert_called_once()
                self.pool.run.assert_not_called()
                self.assertEqual(self.invoke.call_args.args[-1], 'start')

    def test_fair_dispatch_and_exactly_once_publication(self):
        self.assertFalse(self.step())
        self.pool.poll.assert_called_once()
        later = fixtures.ID[:-1] + '9'
        self.put()
        self.put(later)
        self.put(owner='z')
        self.pool.run.side_effect = self.result
        for job, owner in [(fixtures.ID, 'owner'), (fixtures.ID, 'z'), (later, 'owner')]:
            self.assertTrue(self.step())
            row = self.row(job, owner)
            self.assertEqual(row['status'], 'succeeded')
            self.assertEqual(json.loads(row['receipt'])['samplingSize'], SIZE)
            self.assertEqual(self.put(job, owner=owner)['status'], 'succeeded')
        self.assertFalse(self.step())
        self.assertEqual(self.pool.run.call_count, 3)
        self.invoke.assert_not_called()
        with store.database(self.root) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM outputs').fetchone()[0], 3)

    def test_bad_sampling_receipt_is_never_served(self):
        self.put()
        self.pool.run.side_effect = lambda *args: dict(self.result(*args), samplingSize='1280x960')
        self.assertTrue(self.step())
        self.assertEqual(self.row()['status'], 'failed')
        self.assertFalse(self.step())
        with store.database(self.root) as db:
            self.assertFalse(db.execute('SELECT 1 FROM outputs').fetchone())

    def test_lost_result_only_reconciles_the_original_supervisor(self):
        self.put()
        self.pool.run.side_effect = RuntimeError('transport failure')
        self.assertTrue(self.step())
        row = self.row()
        self.assertEqual(json.loads(row['receipt'])['phase'], 'manual_check')
        self.invoke.assert_not_called()

        def status(image, folder, action):
            self.pool.close.assert_called_once()
            self.assertEqual(action, 'status')
            return self.result(row, folder)

        self.invoke.side_effect = status
        self.assertTrue(self.step())
        self.assertEqual(self.row()['status'], 'succeeded')
        self.pool.run.assert_called_once()
        self.assertFalse(self.step())

    def test_video_release_is_outside_transaction_and_failed_release_never_claims(self):
        self.put(VEDA, VIDEO)
        self.pool.close.side_effect = OSError('busy')
        with self.assertRaises(OSError):
            self.step()
        self.assertEqual(self.row(VEDA)['status'], 'queued')
        self.assertIsNone(self.row(VEDA)['started'])
        self.assertFalse(list((self.root / 'work').iterdir()))

        def close():
            with sqlite3.connect(self.root / 'jobs.sqlite3', timeout=0) as db:
                db.execute('BEGIN IMMEDIATE')
                self.assertEqual(db.execute('SELECT status FROM jobs').fetchone()[0], 'queued')

        self.pool.close.side_effect = close
        self.invoke.side_effect = lambda _, folder, action: {'id': folder.name}
        with patch.object(worker, 'prepare_veda'):
            self.assertTrue(self.step())
        self.assertEqual(self.pool.close.call_count, 2)
        self.assertEqual(self.invoke.call_args.args[-1], 'start')
        self.assertEqual(self.row(VEDA)['status'], 'running')
        self.eligible.assert_not_called()
        self.pool.run.assert_not_called()

    def test_incompatible_image_release_failure_keeps_next_job_unclaimed_and_rechecks_permission(self):
        self.put(owner='other')
        self.pool.compatible.return_value = False
        self.pool.close.side_effect = OSError('cleanup pending')
        with self.assertRaises(OSError):
            self.step()
        self.pool.compatible.assert_called_once()
        self.assertEqual(self.pool.compatible.call_args.args[0]['owner'], 'other')
        row = self.row(owner='other')
        self.assertEqual(row['status'], 'queued')
        self.assertEqual(json.loads(row['receipt'])['status'], 'queued')
        self.assertIsNone(row['started'])
        self.assertFalse(list((self.root / 'work').iterdir()))

        def release():
            with sqlite3.connect(self.root / 'jobs.sqlite3', timeout=0) as db:
                db.execute('BEGIN IMMEDIATE')
                self.assertEqual(db.execute('SELECT status FROM jobs').fetchone()[0], 'queued')

        self.pool.close.side_effect = release
        with patch.object(worker.access, 'can_dispatch', side_effect=[True, False]):
            self.assertFalse(self.step())
        self.assertEqual(self.pool.close.call_count, 2)
        self.assertEqual(self.row(owner='other')['status'], 'cancelled')
        self.pool.run.assert_not_called()
        self.invoke.assert_not_called()

    def test_incompatible_image_can_start_new_session_only_after_confirmed_release(self):
        self.put()
        self.pool.compatible.return_value = False
        self.pool.run.side_effect = self.result
        self.assertTrue(self.step())
        self.assertEqual([call[0] for call in self.pool.mock_calls], ['compatible', 'close', 'run'])
        self.assertEqual(self.row()['status'], 'succeeded')
        self.invoke.assert_not_called()

    def test_music_gets_gpu_before_idle_timeout_and_before_another_image(self):
        self.put()
        self.put(MUSIC, SONG)
        self.put(fixtures.ID[:-1] + '9')
        self.pool.run.side_effect = self.result
        self.assertTrue(self.step())

        def music(root, row, fresh):
            self.pool.close.assert_called_once()
            self.assertEqual(row['id'], MUSIC)
            self.assertTrue(fresh)
            self.assertEqual(self.row(MUSIC)['status'], 'running')

        self.process_music.side_effect = music
        self.assertTrue(self.step())
        self.process_music.assert_called_once()
        self.pool.run.assert_called_once()
        self.pool.poll.assert_not_called()

    def test_authorization_rechecked_after_release_and_before_claim(self):
        self.put(MUSIC, SONG)
        with patch.object(worker.access, 'can_dispatch', side_effect=[True, False]):
            self.assertFalse(self.step())
        self.assertEqual(self.row(MUSIC)['status'], 'cancelled')
        self.process_music.assert_not_called()
        self.pool.close.assert_called_once()

    def test_unsupported_image_closes_then_uses_ordinary_runner(self):
        self.put(spec=fixtures.CREATE)

        def start(image, folder, action):
            self.pool.close.assert_called_once()
            self.assertEqual(action, 'start')
            return dict(json.loads((folder / 'job.json').read_text()), status='queued')

        self.invoke.side_effect = start
        self.assertTrue(self.step())
        self.invoke.assert_called_once()
        self.pool.run.assert_not_called()

    def test_stop_during_release_keeps_next_job_queued(self):
        self.put(MUSIC, SONG)
        self.assertFalse(self.step(stopping=lambda: self.pool.close.called))
        self.assertEqual(self.row(MUSIC)['status'], 'queued')
        self.process_music.assert_not_called()
        self.pool.poll.assert_not_called()

    def test_term_defers_close_until_result_committed_and_does_not_claim_more(self):
        self.put()
        self.put(MUSIC, SONG)
        previous = signal.getsignal(signal.SIGTERM)

        def run(row, folder):
            handler = signal.getsignal(signal.SIGTERM)
            self.assertTrue(callable(handler))
            handler(signal.SIGTERM, None)
            self.pool.close.assert_not_called()
            return self.result(row, folder)

        self.pool.run.side_effect = run
        self.pool.close.side_effect = lambda: self.assertEqual(self.row()['status'], 'succeeded')
        with patch.dict(os.environ, {SETTING: '60'}), patch.object(worker.os, 'umask'), \
                patch.object(worker, 'IMAGE', self.image), \
                patch.object(worker.time, 'sleep', side_effect=AssertionError('loop continued')):
            worker.main()
        self.pool.close.assert_called_once()
        self.assertEqual(signal.getsignal(signal.SIGTERM), previous)
        self.assertEqual(self.row(MUSIC)['status'], 'queued')
        self.process_music.assert_not_called()


class HandoffTests(unittest.TestCase):
    """Real SQLite, lease, queue and monitor thread. Only the hardware is simulated."""
    second = fixtures.ID[:-1] + '2'

    def setUp(self):
        self.host = host.PoolTests()
        self.host.setUp()
        self.dispatch = DispatchTests()
        self.dispatch.setUp()
        self.addCleanup(self.dispatch.doCleanups)
        self.addCleanup(self.host.doCleanups)
        self.dispatch.pool = self.pool = self.host.pool
        self.work = self.dispatch.root / 'work'
        self.host.marker = self.work / resident.MARKER
        self.dispatch.put()
        self.assertTrue(self.dispatch.step())
        self.assertEqual(self.dispatch.row()['status'], 'succeeded')
        self.session = self.pool.session
        self.dispatch.put(self.second)
        self.initial = dict(self.dispatch.row(self.second))
        self.target = self.work / self.initial['internal']
        with store.database(self.dispatch.root, write=True) as db:
            db.execute("UPDATE scheduler SET previous='previous-account'")

    def assert_waiting(self):
        self.assertEqual(dict(self.dispatch.row(self.second)), self.initial)
        with store.database(self.dispatch.root) as db:
            self.assertEqual(db.execute('SELECT previous FROM scheduler').fetchone()[0], 'previous-account')
        self.assertFalse((self.session.inbox / '1/ready').exists())
        self.assertFalse(self.target.exists())
        self.assertFalse(list(self.work.glob('.prepare-*')))
        self.assertEqual(len(self.host.starts), 1)
        self.dispatch.invoke.assert_not_called()

    def test_retirement_during_prepare_never_claims_or_fails_the_followup(self):
        prepare = worker.prepare

        def expire(*args, **kwargs):
            prepare(*args, **kwargs)
            self.assertEqual(dict(self.dispatch.row(self.second)), self.initial)
            self.session.retire()
            self.session.thread.join(timeout=3)
            self.assertFalse(self.session.thread.is_alive())
            (self.session.out / 'cleanup.json').unlink()

        self.dispatch.put(MUSIC, SONG)
        with patch.object(worker, 'prepare', side_effect=expire), self.assertRaises(OSError):
            self.dispatch.step()
        self.assert_waiting()
        self.assertTrue(self.host.marker.exists())
        with self.assertRaises(OSError):
            self.dispatch.step()
        self.assert_waiting()
        host.save(self.session.out / 'cleanup.json', dict(cid=host.CID))
        self.assertTrue(self.dispatch.step())
        self.assertEqual(self.dispatch.row(self.second)['status'], 'succeeded')
        self.assertEqual(self.host.starts[1], self.initial['internal'])
        self.assertEqual(self.dispatch.row(MUSIC)['status'], 'queued')
        self.assertTrue(self.dispatch.step())
        self.dispatch.process_music.assert_called_once()

    def test_retirement_after_admission_before_ready_preserves_unsent_job(self):
        send = self.session.send

        def retire(ticket):
            self.session.retire()
            return send(ticket)

        with patch.object(self.session, 'send', side_effect=retire):
            self.assertFalse(self.dispatch.step())
        self.assert_waiting()
        with patch.object(worker.access, 'can_dispatch', return_value=False):
            self.assertFalse(self.dispatch.step())
        self.assertEqual(self.dispatch.row(self.second)['status'], 'cancelled')
        self.assertFalse(self.target.exists())

    def test_recheck_permission_immediately_before_ready(self):
        with patch.object(worker.access, 'can_dispatch', side_effect=[True, False]):
            self.assertFalse(self.dispatch.step())
        self.assertEqual(self.dispatch.row(self.second)['status'], 'cancelled')
        self.assertFalse((self.session.inbox / '1/ready').exists())
        self.assertFalse(self.target.exists())

    def test_rename_failure_rolls_back_claim_and_keeps_queue_order(self):
        original = Path.rename
        errors = []

        def refuse(source, target):
            if target == self.target:
                errors.append(source)
                with (source / 'supervisor.lock').open() as lease, self.assertRaises(BlockingIOError):
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                raise OSError('simulated rename failure')
            return original(source, target)

        with patch.object(Path, 'rename', new=refuse):
            self.assertFalse(self.dispatch.step())
        self.assertEqual(len(errors), 1)
        self.assert_waiting()
        self.assertTrue(self.dispatch.step())
        self.assertEqual(self.dispatch.row(self.second)['status'], 'succeeded')
        self.assertEqual(self.host.starts[1], self.initial['internal'])

    def test_transaction_rollback_after_rename_removes_only_our_unsent_staging(self):
        errors = []

        @contextmanager
        def fail_commit(root, *, write=False):
            with store.database(root, write=write) as db:
                yield db
                if write and self.target.exists() and not errors:
                    errors.append(True)
                    raise sqlite3.OperationalError('simulated commit failure')

        with patch.object(worker, 'database', fail_commit):
            self.assertFalse(self.dispatch.step())
        self.assertEqual(errors, [True])
        self.assert_waiting()
        self.assertTrue(self.dispatch.step())
        self.assertEqual(self.dispatch.row(self.second)['status'], 'succeeded')

    def test_cancel_while_preparing_never_publishes_ready(self):
        prepare = worker.prepare

        def cancel(*args, **kwargs):
            prepare(*args, **kwargs)
            with store.database(self.dispatch.root, write=True) as db:
                store.cancel(db, self.initial['owner'], self.second)

        with patch.object(worker, 'prepare', side_effect=cancel):
            self.assertFalse(self.dispatch.step())
        self.assertEqual(self.dispatch.row(self.second)['status'], 'cancelled')
        self.assertFalse((self.session.inbox / '1/ready').exists())
        self.assertFalse(self.target.exists())
        self.assertFalse(self.host.marker.exists())

    def test_reused_output_lost_after_commit_only_queries_the_original_supervisor(self):
        handoff = self.pool.handoff

        def lost(*args):
            self.assertEqual(handoff(*args)['status'], 'succeeded')
            raise RuntimeError('lost response')

        with patch.object(self.pool, 'handoff', side_effect=lost) as called, self.assertRaises(OSError):
            self.dispatch.step()
        called.assert_called_once()
        self.assertEqual(self.dispatch.row(self.second)['status'], 'running')
        self.assertTrue((self.session.inbox / '1/ready').is_file())
        self.dispatch.invoke.side_effect = lambda *args: resident.read(self.target / 'state.json')
        self.assertTrue(self.dispatch.step())
        self.dispatch.invoke.assert_called_once_with(self.dispatch.image, self.target, 'status')
        self.assertEqual(self.dispatch.row(self.second)['status'], 'succeeded')
        self.assertFalse(self.dispatch.step())
        self.assertEqual(len(self.host.starts), 1)

    def test_music_waits_for_warmup_cleanup_even_when_image_cleanup_passed(self):
        self.session.retire()
        self.session.thread.join(timeout=3)
        warm = self.session.out.parent / 'warm'
        warm.mkdir()
        (warm / 'cid').write_text('a' * 64)
        with store.database(self.dispatch.root, write=True) as db:
            store.cancel(db, self.initial['owner'], self.second)
        self.dispatch.put(MUSIC, SONG)
        with self.assertRaises(OSError):
            self.dispatch.step()
        self.assertEqual(self.dispatch.row(MUSIC)['status'], 'queued')
        self.dispatch.process_music.assert_not_called()
        self.assertTrue(self.host.marker.exists())
        worker.collect(self.dispatch.root, 10**11)
        self.assertTrue((self.work / self.session.first_id / 'job.json').is_file())
        host.save(warm / 'cleanup.json', dict(cid='a' * 64))
        self.assertTrue(self.dispatch.step())
        self.dispatch.process_music.assert_called_once()
        self.assertFalse(self.host.marker.exists())


class ReconcileTests(unittest.TestCase):
    """A restart has no live Session object and must rely on the persisted job identity."""
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, HOME=str(self.root), OPENNOVA_H3_RESIDENT_SECONDS=''))
        self.enterContext(patch.object(resident.subprocess, 'Popen', side_effect=AssertionError('external process')))
        self.command = self.enterContext(patch.object(resident.subprocess, 'check_output'))
        work = self.root / 'work'
        (work / fixtures.ID).mkdir(parents=True)
        self.job = work / fixtures.ID / 'job.json'
        self.job.write_text(store.encode(store.image_job(fixtures.ID, SPEC)))
        self.marker = work / '.h3-resident'
        self.marker.write_text(fixtures.ID)
        runs = self.root / 'h3-image-deploy/runs'
        self.inbox = runs / fixtures.ID / 'resident-in'
        self.other = runs / (fixtures.ID[:-1] + 'a') / 'resident-in'
        for inbox in [self.inbox, self.other]:
            inbox.mkdir(parents=True)

    def test_lease_required_and_orphan_must_finish_even_if_feature_is_now_disabled(self):
        with (self.root / 'worker.lock').open('a') as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError), worker.dispatcher(self.root):
                self.fail('two dispatchers')
        self.command.assert_not_called()
        self.assertFalse((self.inbox / 'stop').exists())
        replies = iter([b'container-id\n', b'', b'123\n', b'', b''])

        def query(command, *, timeout):
            with (self.root / 'worker.lock').open() as lease, self.assertRaises(BlockingIOError):
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertTrue((self.inbox / 'stop').exists())
            self.assertFalse((self.other / 'stop').exists())
            self.assertIn(command, [['docker', 'ps', '-q', '--filter', f'name=^/{fixtures.ID}-'],
                                    ['nvidia-smi', '--query-compute-apps=pid', '--format=csv,noheader']])
            return next(replies)

        self.command.side_effect = query
        for _ in range(2):
            with self.assertRaisesRegex(OSError, 'waiting'), worker.dispatcher(self.root):
                self.fail('orphan still active')
            self.assertEqual(self.marker.read_text(), fixtures.ID)
        with worker.dispatcher(self.root):
            self.assertFalse(self.marker.exists())
        self.assertEqual([call.args[0][0] for call in self.command.call_args_list],
                         ['docker', 'docker', 'nvidia-smi', 'docker', 'nvidia-smi'])
        self.command.reset_mock()
        with worker.dispatcher(self.root):
            self.command.assert_not_called()

    def test_unrecognized_marker_or_mismatched_job_never_signals_or_queries_gpu(self):
        for value in ['../' + fixtures.ID, MUSIC, fixtures.ID + '\n', fixtures.ID.upper(), '']:
            self.marker.write_text(value)
            with self.subTest(value=value), self.assertRaises((ValueError, OSError)), worker.dispatcher(self.root):
                self.fail('invalid marker accepted')
            self.assertEqual(self.marker.read_text(), value)
        self.marker.write_text(fixtures.ID)
        self.job.write_text(store.encode(store.image_job(fixtures.ID[:-1] + 'a', SPEC)))
        with self.assertRaises(OSError), worker.dispatcher(self.root):
            self.fail('unrelated job accepted')
        self.command.assert_not_called()
        self.assertFalse((self.inbox / 'stop').exists())
        self.assertFalse((self.other / 'stop').exists())
        self.assertTrue(self.marker.exists())

    def test_restart_requires_all_stage_proofs_even_when_hardware_is_idle(self):
        self.command.return_value = b''
        for index, stage in enumerate(('geometry', 'warm', 'image')):
            path = self.inbox.parent / stage
            path.mkdir()
            cid = str(index) * 64
            (path / 'cid').write_text(cid)
            for proof in (None, 'b' * 64):
                if proof:
                    host.save(path / 'cleanup.json', dict(cid=proof))
                with self.assertRaisesRegex(OSError, stage), worker.dispatcher(self.root):
                    self.fail('unverified release')
                self.assertTrue(self.marker.exists())
                self.assertTrue((self.inbox / 'stop').exists())
            host.save(path / 'cleanup.json', dict(cid=cid))
        with worker.dispatcher(self.root):
            self.assertFalse(self.marker.exists())

    def test_inbox_symlink_must_not_signal_another_task(self):
        self.inbox.rmdir()
        self.inbox.symlink_to(self.other, target_is_directory=True)
        self.command.return_value = b'busy'
        with self.assertRaises(OSError), worker.dispatcher(self.root):
            self.fail('unexpected restart')
        self.assertFalse((self.other / 'stop').exists())
        self.assertTrue(self.marker.exists())


class DispatchApiTests(fixtures.Fixture):
    def test_running_visible_during_inference_and_replay_gets_the_same_job(self):
        enabled = dict(version=1, create=[SIZE], edit=[], multi=[])
        self.enterContext(patch.dict(os.environ, OPENNOVA_H3_IMAGE=store.encode(enabled)))
        os.environ.pop(SIZES, None)
        queued = self.put(SPEC)
        running = dict(queued, status='running')
        pool = Mock()
        pool.session = None

        def run(row, folder):
            self.assertEqual(self.request(), running)
            self.assertEqual(self.put(SPEC), running)
            self.request(token=fixtures.OTHER, status=404)
            data = fixtures.png(960, 1280)
            (folder / 'output.png').write_bytes(data)
            return dict(json.loads((folder / 'job.json').read_text()), status='succeeded',
                        samplingSize=SIZE, bytes=len(data), sha256=store.digest(data))

        pool.run.side_effect = run
        with worker.dispatcher(self.root), patch.object(worker, 'invoke') as invoke:
            self.assertTrue(worker.step(self.root, self.image, pool))
            self.assertEqual(self.request()['status'], 'succeeded')
            self.assertFalse(worker.step(self.root, self.image, pool))
            pool.run.assert_called_once()
            invoke.assert_not_called()
