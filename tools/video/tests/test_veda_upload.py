"""Local SSH double: no remote access, models or real frames."""
import fcntl
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools import spark_transport as transport
from tools.video import spark_h3, spark_veda


class VedaUploadTest(unittest.TestCase):
    job = 'veda_' + 'b' * 32
    image = b'\x89PNG\r\n\x1a\n' + b'A' * 170000 + b'B' * 250000
    fields = {'prompt': 'test-prompt-never-in-argv', 'seed': 2, 'memory_limit_gib': 64, 'frames': 107}

    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.home = Path(tmp).resolve()
        self.remote = self.home / spark_veda.job_directory(self.job)
        self.frame = self.remote / 'input/frame.png'
        self.lock = self.remote / 'dispatch.lock'
        self.starts = self.remote / 'starts'
        module = self.home / 'tools'
        module.mkdir()
        for name in ['veda_upload.py', 'veda_workflow.json']:
            shutil.copyfile(spark_veda.ROOT / name, module / name)
        self.worker = module / 'veda_worker.py'
        self.worker.write_text("""import json,sys
from pathlib import Path
assert sys.argv[1:] == ['start']
with open('starts','a') as f: f.write('1')
job = json.loads(Path('job.json').read_text())
Path('state.json').write_text(json.dumps({**job, 'status':'in_progress'}))
""")
        self.enterContext(patch.object(spark_veda, 'ROOT', module))
        self.enterContext(patch.object(transport.time, 'sleep'))
        self.enterContext(patch.object(spark_h3, 'run_ssh', side_effect=self.local))
        self.attempts = []
        self.events = io.StringIO()
        self.enterContext(patch('sys.stderr', self.events))
        self.enterContext(patch.object(transport, '_BRIDGE', True))
        self.before = self.after = None

    def local(self, host, command, *, body=None):
        self.assertEqual(host, 'offline')
        self.assertNotIn(self.fields['prompt'], command)
        op, _, offset, _, count, _ = shlex.split(command)[-6:]
        self.attempts.append((op, int(offset), int(count)))
        if self.before:
            body = self.before(op, body)
        answer = subprocess.run(['sh', '-c', command], cwd=self.home, input=body or b'',
                                capture_output=True, check=True, timeout=8,
                                env={'PATH': str(Path(sys.executable).parent) + os.pathsep + os.environ['PATH'],
                                     'HOME': str(self.home)})
        if self.after:
            self.after(op)
        return json.loads(answer.stdout)

    def legacy(self):
        for name in ['input', 'output', 'user', 'temp']:
            (self.remote / name).mkdir(mode=0o700, parents=True)
        self.lock.touch(mode=0o600)
        shutil.copyfile(self.worker, self.remote / 'worker.py')
        self.frame.write_bytes(self.image[:150000])

    def resume(self, *, stage_only=True, fields=None):
        return spark_veda.resume_upload('offline', self.job, self.image, fields or self.fields, stage_only=stage_only)

    def test_resume_only_sends_verified_suffix_and_reconciles_lost_commit(self):
        self.legacy()
        self.assertEqual(self.resume(), {'id': self.job, 'status': 'staged'})
        writes = [p for p in self.attempts if p[2]]
        self.assertEqual(writes[0][1], 150000)
        self.assertEqual(sum(t[2] for t in writes), len(self.image) - 150000)
        self.assertEqual(self.frame.read_bytes(), self.image)
        self.assertEqual(self.resume()['status'], 'staged')
        self.assertFalse(self.starts.exists())
        self.assertEqual(self.attempts[-1][0], 'probe')
        with self.assertRaisesRegex(transport.SparkError, 'spark_upload_conflict'):
            self.resume(fields={**self.fields, 'prompt': 'changed motion'})
        events = [json.loads(line.removeprefix('OPENNOVA_SPARK ')) for line in self.events.getvalue().splitlines()]
        progress = [event for event in events if event['phase'] in ('uploading', 'verifying')]
        self.assertEqual((progress[0]['phase'], progress[0]['uploadedBytes']), ('verifying', 0))
        self.assertEqual(progress[1]['uploadedBytes'], 150000)
        self.assertTrue(any(e['phase'] == 'verifying' and e['uploadedBytes'] == len(self.image) for e in progress))
        self.assertTrue(any(event['bytesPerSecond'] > 0 for event in progress))
        self.assertNotIn(self.fields['prompt'], self.events.getvalue())
        self.assertNotIn(self.job, self.events.getvalue())

        def lost(op):
            if op == 'start':
                raise OSError('lost commit response')

        self.after = lost
        for _ in range(2):
            self.assertEqual(self.resume(stage_only=False)['status'], 'in_progress')
        self.assertEqual(self.starts.read_text(), '1')
        self.assertEqual(sum(p[0] == 'start' for p in self.attempts), 1)
        self.assertEqual([p for p in self.attempts if p[2]], writes)

    def test_failed_connection_during_chunk_reopens_original_directory(self):
        def outage(op, body):
            if op == 'append':
                return body[:128]
            return body
        self.before = outage
        with self.assertRaisesRegex(transport.SparkError, 'spark_upload_interrupted') as error:
            spark_veda.submit('offline', self.job, self.image, self.fields)
        self.assertFalse(error.exception.before_dispatch)
        self.assertEqual(self.frame.read_bytes(), self.image[:128 * 1024])
        self.assertFalse(self.starts.exists())
        self.before = None
        self.assertEqual(self.resume(stage_only=False)['status'], 'queued')
        self.assertEqual(self.frame.read_bytes(), self.image)
        self.assertEqual(sum(op == 'new' for op, _, _ in self.attempts), 1)

    def test_legacy_recovery_is_fail_closed(self):
        with self.assertRaisesRegex(transport.SparkError, 'spark_upload_conflict'):
            self.resume(stage_only=False)
        self.assertFalse(self.remote.exists())
        for bad in ['supervisor.lock', 'container.id', 'runner.log', '.dispatching', 'output/clip.mp4',
                    'unexpected', 'state.json', 'changed worker', 'wrong prefix', 'link', 'hardlink', 'directory link']:
            with self.subTest(bad=bad):
                self.legacy()
                if bad == 'changed worker':
                    (self.remote / 'worker.py').write_text('pass')
                elif bad == 'wrong prefix':
                    self.frame.write_bytes(b'Z' * 150000)
                elif bad in ('link', 'hardlink', 'directory link'):
                    source = self.frame.parent if bad == 'directory link' else self.frame
                    other = self.home / bad
                    source.rename(other)
                    if bad == 'hardlink':
                        source.hardlink_to(other)
                    else:
                        source.symlink_to(other)
                else:
                    (self.remote / bad).touch()
                prior = self.frame.read_bytes()
                with self.assertRaisesRegex(transport.SparkError, 'spark_upload_conflict'):
                    self.resume(stage_only=False)
                self.assertEqual(self.frame.read_bytes(), prior)
                self.assertFalse(self.starts.exists())
                self.assertFalse((self.remote / 'job.json').exists())
                shutil.rmtree(self.remote)

    def test_foreign_lock_and_changes_after_probe_prevent_dispatch(self):
        self.legacy()
        with self.lock.open('rb') as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            with self.assertRaisesRegex(transport.SparkError, 'spark_upload_interrupted'):
                self.resume(stage_only=False)
        self.assertTrue(all(op == 'probe' for op, _, _ in self.attempts))

        def replace_frame(op, body):
            if op == 'append':
                self.frame.write_bytes(b'B' * 150000)
            return body
        self.before = replace_frame
        with self.assertRaisesRegex(transport.SparkError, 'spark_upload_conflict'):
            self.resume(stage_only=False)
        self.assertEqual(self.frame.read_bytes(), b'B' * 150000)
        self.assertFalse(self.starts.exists())

    def test_corrupt_body_and_late_worker_changes_never_launch(self):
        self.legacy()
        self.before = lambda op, body: body[:-1] + b'x' if op == 'append' else body
        with self.assertRaisesRegex(transport.SparkError, 'spark_upload_conflict'):
            self.resume(stage_only=False)
        self.assertEqual(self.frame.read_bytes(), self.image[:150000])

        def corrupt_worker(op, body):
            if op == 'start':
                (self.remote / 'worker.py').write_text('pass')
            return body
        self.before = corrupt_worker
        with self.assertRaisesRegex(transport.SparkError, 'spark_upload_conflict'):
            self.resume(stage_only=False)
        self.assertFalse(self.starts.exists())
        self.assertFalse((self.remote / '.dispatching').exists())

    def test_budgets_apply_to_packets_and_remain_bounded(self):
        self.assertGreater(spark_veda._packet_timeout(131072, 2400), spark_veda._packet_timeout(131072, 9000))
        self.assertGreater(spark_veda._packet_size(13000), spark_veda._packet_size(3000))
        self.assertLessEqual(spark_veda._packet_timeout(30000000, 1), 240)
        with patch.object(transport, '_DEADLINE', 999), patch.object(transport.time, 'monotonic', return_value=980):
            with transport.upload_window(1100):
                self.assertEqual(transport._remaining(), 120)
            self.assertEqual(transport._remaining(), 19)
        now = [1000.0]

        def advance(op):
            now[0] += 881
        self.after = advance
        self.legacy()
        with patch.object(transport.time, 'monotonic', side_effect=lambda: now[0]):
            with self.assertRaisesRegex(transport.SparkError, 'spark_upload_interrupted'):
                self.resume(stage_only=False)
        self.assertEqual(len(self.attempts), 1)
