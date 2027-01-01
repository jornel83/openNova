"""Exercise dispatch ambiguity and durable video receipts without any real SSH."""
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

from tools import spark_transport
from tools.video import spark_h3, spark_veda, tool


class SparkVideoRecoveryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.state = self.root / 'shot/task.json'
        self.start = {'config': {'model': spark_veda.MODEL, 'prompt': 'A single blink.'},
                      'output_dir': 'shot', 'timeout_seconds': 0}
        (self.root / 'frame.png').write_bytes(b'\x89PNG\r\n\x1a\n')
        self.addCleanup(patch.stopall)
        self.ssh = patch.object(spark_transport, 'run_ssh', side_effect=AssertionError('unexpected SSH')).start()
        self.sleep = patch.object(spark_transport.time, 'sleep').start()
        patch.dict(os.environ, {'OPENNOVA_SPARK_SSH_HOST': 'offline', spark_veda.MEMORY_ENV: '64'}).start()

    def generate(self, request=None):
        return tool.invoke('video_generate', request or self.start, self.root)

    def job(self):
        return json.loads(self.state.read_text())['id']

    def resume(self):
        return self.generate({'task_id': self.job(), 'output_dir': 'shot', 'timeout_seconds': 0})

    def test_safe_retry_same_job_same_bytes_after_confirmed_absence(self):
        sent = []

        def remote(host, command, *, body=None, output=None):
            if command.startswith('printf'):
                return {}
            job = self.job()
            self.assertIn(job, command)
            if body:
                sent.append((job, body))
                if len(sent) == 1:
                    raise spark_transport.SparkError('spark_connection_timeout', retryable=True, before_dispatch=True)
                return {'id': job}
            if len(sent) == 1:
                return {'id': job, 'status': 'missing', 'absent': True}
            return {'id': job, 'status': 'in_progress'}

        self.ssh.side_effect = remote
        result = self.generate()
        self.assertEqual(result['status'], 'running')
        self.assertEqual(len(sent), 2)
        self.assertEqual(sent[0], sent[1])
        self.assertEqual(result['task_id'], sent[0][0])
        self.assertEqual(self.resume()['task_id'], sent[0][0])
        self.assertEqual(len(sent), 2)

    def test_confirmed_missing_after_connection_failure_keeps_cause_and_replays_locally(self):
        sent = []

        def remote(host, command, *, body=None, output=None):
            if command.startswith('printf'):
                return {}
            if body:
                sent.append(self.job())
                raise spark_transport.SparkError('spark_connection_timeout', retryable=True, before_dispatch=True)
            return {'id': self.job(), 'status': 'missing', 'absent': True}

        self.ssh.side_effect = remote
        first = self.generate()
        self.assertEqual(sent, [first['task_id']] * 4)
        self.ssh.side_effect = AssertionError('terminal non-admission reconnected')
        saved = json.loads(self.state.read_text())
        self.assertTrue(saved['not_accepted'])
        for result in (first, self.resume(), self.generate(), saved):
            self.assertEqual(result['status'], 'failed')
            self.assertEqual(result['error_code'], 'spark_connection_timeout')

    def test_failed_probe_never_posts(self):
        self.ssh.side_effect = spark_transport.SparkError('spark_auth_failed')
        result = self.generate()
        self.assertEqual((result['status'], result['error_code']), ('failed', 'spark_auth_failed'))
        self.assertTrue(json.loads(self.state.read_text())['not_accepted'])
        self.ssh.assert_called_once()
        self.assertTrue(self.ssh.call_args.args[1].startswith('printf'))

    def test_incomplete_upload_directory_never_reposts_or_turns_into_a_failed_job(self):
        sent = []

        def remote(host, command, *, body=None, output=None):
            if command.startswith('printf'):
                return {}
            if body:
                sent.append(self.job())
                raise OSError('lost upload response')
            return {'id': self.job(), 'status': 'missing'}

        self.ssh.side_effect = remote
        for result in (self.generate(), self.resume(), self.generate()):
            self.assertEqual((result['status'], result['error_code']), ('running', 'spark_submit_unconfirmed'))
            self.assertEqual(result['task_id'], self.job())
            self.assertEqual(result['phase'], 'polling')
        self.assertEqual(sent, [self.job()])
        self.assertFalse(json.loads(self.state.read_text())['not_accepted'])
        self.ssh.side_effect = None
        self.ssh.return_value = {'id': self.job(), 'status': 'queued'}
        self.assertEqual(self.resume()['status'], 'queued')

    def test_later_missing_status_cannot_revoke_a_recorded_acceptance(self):
        self.ssh.side_effect = lambda *args, **kw: {'id': self.job(), 'status': 'queued'}
        self.assertEqual(self.generate()['status'], 'queued')
        saved = self.state.read_bytes()
        self.ssh.side_effect = None
        self.ssh.return_value = {'id': self.job(), 'status': 'missing', 'absent': True}
        result = self.resume()
        self.assertEqual((result['status'], result['error_code']), ('running', 'spark_submit_unconfirmed'))
        self.assertEqual(self.state.read_bytes(), saved)
        old = {'id': self.job(), 'provider': spark_veda.MODEL, 'host': 'offline',
               'status': 'failed', 'error': 'Spark has no accepted job for this ID.'}
        self.state.write_text(json.dumps(old))
        self.assertEqual(self.resume()['status'], 'failed')
        self.assertEqual(json.loads(self.state.read_text()), old)

    def test_lost_ack_with_real_worker_failure_retains_oom_evidence(self):
        sent = []

        def remote(host, command, *, body=None, output=None):
            if command.startswith('printf'):
                return {}
            if body:
                sent.append(self.job())
                raise OSError('lost acknowledgement')
            return {'id': self.job(), 'status': 'failed', 'error_code': 'spark_veda_oom',
                    'memory_limit_gib': 64, 'oom_killed': True, 'exit_code': 137}

        self.ssh.side_effect = remote
        for result in (self.generate(), self.resume()):
            self.assertEqual((result['status'], result['error_code']), ('failed', 'spark_veda_oom'))
            self.assertTrue(result['oom_killed'])
            self.assertEqual(result['exit_code'], 137)
        self.assertEqual(sent, [self.job()])
        self.assertNotIn('not_accepted', json.loads(self.state.read_text()))

    def test_p2_remote_curl_ignores_proxy_settings_and_does_not_follow_redirects(self):
        self.ssh.side_effect = [{}, {'id': 'job'}, {'status': 'completed'}, None]
        frame, fields = spark_h3.prepare({'first_frame_path': 'frame.png', 'prompt': 'blink'}, self.root)
        spark_h3.submit('offline', frame, fields)
        spark_h3.status('offline', 'job')
        spark_h3.download('offline', 'job', io.BytesIO())
        # The first SSH call is the pre-submit probe. The remaining commands
        # execute on Spark, where neither the environment nor .curlrc is ours.
        commands = [shlex.split(c.args[1]) for c in self.ssh.call_args_list[1:]]
        base = 'http://127.0.0.1:8000/v1/videos'
        self.assertEqual([args[-1] for args in commands], [base, base + '/job', base + '/job/content'])
        for args in commands:
            self.assertEqual(args[:2], ['curl', '--disable'])
            self.assertEqual(args[args.index('--noproxy') + 1], '*')
            self.assertFalse({'--location', '--location-trusted', '-L'}.intersection(args))

    def test_p2_ambiguous_post_never_replayed(self):
        frame, fields = spark_h3.prepare({'first_frame_path': 'frame.png', 'prompt': 'blink'}, self.root)
        self.ssh.side_effect = [{}, OSError('POST response lost')]
        with self.assertRaisesRegex(spark_transport.SparkError, 'spark_submit_unconfirmed') as cm:
            spark_h3.submit('offline', frame, fields)
        self.assertFalse(cm.exception.before_dispatch)
        self.assertEqual(self.ssh.call_count, 2)
        self.sleep.assert_not_called()
        self.ssh.side_effect = [{}, spark_transport.SparkError('spark_connection_timeout',
                                retryable=True, before_dispatch=True), {}, {'id': 'accepted'}]
        self.assertEqual(spark_h3.submit('offline', frame, fields)['id'], 'accepted')
        self.sleep.assert_called_once()

    def test_read_retries_never_append_to_an_incomplete_download(self):
        for provider, job in ((spark_h3, 'video_gen_' + '0' * 32), (spark_veda, 'veda_' + '1' * 32)):
            with self.subTest(model=provider.MODEL):
                destination = io.BytesIO()
                attempts = []

                def remote(host, command, *, body=None, output=None):
                    self.assertIsNone(body)
                    attempts.append(command)
                    if len(attempts) == 1:
                        output.write(b'partial bytes')
                        raise OSError('connection lost')
                    output.write(b'clip')

                self.ssh.side_effect = remote
                provider.download('offline', job, destination)
                self.assertEqual(attempts, [attempts[0]] * 2)
                self.assertEqual(destination.getvalue(), b'clip')

    def test_standalone_snapshot_without_package_initializers_loads_its_local_transport(self):
        target = self.root / 'tools/video'
        target.mkdir(parents=True)
        for name in ('tool.py', 'spark_h3.py', 'spark_veda.py', 'veda_upload.py', 'aesthetic_edit.py', 'happywan.py'):
            shutil.copy2(Path(tool.__file__).parent / name, target / name)
        shutil.copy2(spark_transport.__file__, target.parent)
        launcher = self.root / 'ssh'
        launcher.write_text('#!/bin/sh\nexit 255\n')
        launcher.chmod(0o700)
        request = {'action': 'validate', 'config': self.start['config']}
        proc = subprocess.run([sys.executable, '-B', str(target / 'tool.py'), '--request', '-'],
                              text=True, capture_output=True, cwd=self.root, input=json.dumps(request),
                              env={**os.environ, 'PATH': str(self.root), 'PYTHONPATH': ''})
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout)['result']['settings']['model'], spark_veda.MODEL)


if __name__ == '__main__':
    unittest.main()
