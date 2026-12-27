"""Isolated Build 42 receipts, with the Spark transport and worker fully mocked."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools.video import spark_h3, spark_veda, tool


class VedaResumeTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(patch.stopall)
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.output = self.root / 'S03'
        self.frame = self.root / 'frame.png'
        self.frame.write_bytes(b'\x89PNG\r\n\x1a\n' + b'original image bytes')
        self.original = {'config': {'model': spark_veda.MODEL, 'prompt': '轻轻抬头。', 'duration': 4,
                                    'first_frame_path': self.frame.name, 'ratio': '9:16'},
                         'output_dir': self.output.name, 'timeout_seconds': 0}
        patch.dict(os.environ, {'OPENNOVA_SPARK_SSH_HOST': 'offline', 'OPENNOVA_SPARK_BRIDGE': '1',
                                spark_veda.MEMORY_ENV: '64'}).start()
        os.environ.pop(tool.VEDA_RESUME_ENV, None)
        patch.object(spark_h3.transport, 'run_ssh', side_effect=AssertionError('unexpected SSH')).start()
        patch.object(tool, 'credential', side_effect=AssertionError('unexpected Ark credential request')).start()
        self.submit = patch.object(spark_veda, 'submit', side_effect=tool.SparkError('spark_submit_unconfirmed')).start()
        self.remote = patch.object(spark_veda, 'resume_upload').start()
        result = tool.invoke('video_generate', self.original, self.root)
        self.task_id = result['task_id']
        self.args = {'task_id': self.task_id, 'output_dir': self.output.name, 'timeout_seconds': 0}
        self.hashes = {'frame_sha256': tool.digest_file(self.frame),
                       'config_sha256': tool.digest_file(self.output / 'config.json')}
        self.binding = {tool.VEDA_RESUME_ENV: self.task_id,
                        'OPENNOVA_VEDA_RESUME_FRAME_SHA256': self.hashes['frame_sha256'],
                        'OPENNOVA_VEDA_RESUME_CONFIG_SHA256': self.hashes['config_sha256']}
        self.state = self.output / 'task.json'
        self.remote.return_value = {'id': self.task_id}

    def snapshot(self):
        return {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.output.iterdir()}

    def resume(self, **overrides):
        with patch.dict(os.environ, self.binding):
            return tool.invoke('video_generate', {**self.args, **overrides}, self.root)

    def test_offline_verify_then_stage_only_leaves_receipts_and_worker_untouched(self):
        before = self.snapshot()
        result = tool.verify_veda_upload(self.output, self.task_id, **self.hashes)
        self.assertEqual(result, {'id': self.task_id, 'status': 'verified', 'size_bytes': self.frame.stat().st_size})
        self.remote.assert_not_called()
        self.remote.return_value = {'id': self.task_id, 'status': 'staged'}
        staged = tool.stage_veda_upload(self.output, self.task_id, **self.hashes)
        self.assertEqual(staged, self.remote.return_value)
        _, fields = spark_veda.prepare(self.original['config'], self.root)
        self.remote.assert_called_once_with('offline', self.task_id, self.frame.read_bytes(), fields, stage_only=True)
        self.remote.return_value = {'id': self.task_id, 'status': 'queued'}
        with self.assertRaises(tool.VideoRecoveryError):
            tool.stage_veda_upload(self.output, self.task_id, **self.hashes)
        self.assertEqual(before, self.snapshot())
        self.submit.assert_called_once()

    def test_archived_cli_repairs_legacy_prefix_then_starts_and_follows_one_original_worker(self):
        # Exercise the packaged, standalone import path. No executable other than
        # the fake SSH and our Python is reachable from the test's PATH.
        bin_dir = self.root / 'bin'
        bin_dir.mkdir(mode=0o700)
        (bin_dir / 'python3').symlink_to(sys.executable)
        fake = bin_dir / 'ssh'
        fake.write_text("""#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
[ "$1" = offline ] || exit 13
cd "$TEST_SPARK" || exit 13
exec /bin/sh -c "$2"
""")
        fake.chmod(0o700)
        cli = self.root / 'tools/video'
        cli.mkdir(parents=True)
        for name in ('tool.py', 'aesthetic_edit.py', 'happywan.py', 'spark_h3.py', 'spark_veda.py', 'veda_upload.py', 'veda_workflow.json'):
            shutil.copyfile(Path(tool.__file__).parent / name, cli / name)
        shutil.copyfile(spark_h3.transport.__file__, cli.parent / 'spark_transport.py')
        (cli / 'veda_worker.py').write_text("""import json,sys
from pathlib import Path
if sys.argv[1] == 'start':
    Path('one-start').touch(exist_ok=False)
    job = json.loads(Path('job.json').read_text())
    Path('state.json').write_text(json.dumps({**job, 'status':'in_progress'}))
elif sys.argv[1] == 'status':
    print(Path('state.json').read_text())
else:
    raise AssertionError('Unexpected worker command')
""")
        pixels = b'\x89PNG\r\n\x1a\n' + b'A' * (2_063_826 - 8)
        self.frame.write_bytes(pixels)
        shot = self.root / 'legacy'
        result = tool.invoke('video_generate', {**self.original, 'output_dir': str(shot)}, self.root)
        job = result['task_id']
        host = self.root / 'spark'
        remote = host / spark_veda.job_directory(job)
        remote.mkdir(parents=True, mode=0o700)
        (host / 'opennova-video').chmod(0o700)
        for name in ('input', 'temp', 'output', 'user'):
            (remote / name).mkdir(mode=0o700)
        (remote / 'dispatch.lock').touch(mode=0o600)
        shutil.copyfile(cli / 'veda_worker.py', remote / 'worker.py')
        (remote / 'worker.py').chmod(0o600)
        partial = remote / 'input/frame.png'
        partial.write_bytes(pixels[:637_440])
        partial.chmod(0o600)
        env = {'PATH': str(bin_dir), 'TEST_SPARK': str(host), 'OPENNOVA_SPARK_SSH_HOST': 'offline',
               'OPENNOVA_SPARK_BRIDGE': '1', spark_veda.MEMORY_ENV: '64'}
        hashes = {'frame_sha256': tool.digest_file(self.frame), 'config_sha256': tool.digest_file(shot / 'config.json')}
        old = (shot / 'task.json').read_bytes()
        stage = [sys.executable, '-I', '-B', '-c',
                 'import sys,json;sys.path.insert(0,sys.argv[1]);import tool;'
                 'print(json.dumps(tool.stage_veda_upload(sys.argv[2],sys.argv[3],**json.loads(sys.argv[4]))))',
                 str(cli), str(shot), job, json.dumps(hashes)]
        for attempt in range(2):
            staged = subprocess.run(stage, cwd=self.root, text=True, capture_output=True, env=env, timeout=12)
            self.assertEqual(staged.returncode, 0, staged.stderr)
            self.assertEqual(json.loads(staged.stdout), {'id': job, 'status': 'staged'})
            events = [json.loads(s.split(' ', 1)[1]) for s in staged.stderr.splitlines() if s.startswith('OPENNOVA_SPARK ')]
            offsets = [e['uploadedBytes'] for e in events if e['phase'] == 'uploading']
            if not attempt:
                self.assertEqual(offsets[0], 637_440)
            else:
                self.assertFalse(offsets)
            self.assertEqual(partial.read_bytes(), pixels)
            self.assertFalse((remote / 'one-start').exists())
            self.assertEqual((shot / 'task.json').read_bytes(), old)
        request = json.dumps({'action': 'generate', 'task_id': job, 'output_dir': str(shot), 'timeout_seconds': 0})
        binding = {tool.VEDA_RESUME_ENV: job, 'OPENNOVA_VEDA_RESUME_FRAME_SHA256': hashes['frame_sha256'],
                   'OPENNOVA_VEDA_RESUME_CONFIG_SHA256': hashes['config_sha256']}
        for options, expected in ((binding, 'submitted'), ({}, 'running')):
            proc = subprocess.run([sys.executable, '-B', str(cli / 'tool.py'), '--request', '-'],
                                  input=request, text=True, capture_output=True, cwd=self.root,
                                  env={**env, **options}, timeout=12)
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            reply = json.loads(proc.stdout)['result']
            self.assertEqual((reply['task_id'], reply['status']), (job, expected))
            self.assertTrue((remote / 'one-start').exists())
        self.assertEqual(list(remote.parent.iterdir()), [remote])
        self.remote.assert_not_called()

    def test_only_the_explicit_resume_reuses_the_upload_and_original_id_once(self):
        missing = {'id': self.task_id, 'status': 'missing'}
        with patch.object(spark_veda, 'status', return_value=missing) as lookup:
            for request in (self.args, self.original):
                result = tool.invoke('video_generate', request, self.root)
                self.assertEqual((result['status'], result['error_code']), ('running', 'spark_submit_unconfirmed'))
            with self.assertRaises(tool.SparkError):
                tool.invoke('video_status', {'task_id': self.task_id, 'output_dir': 'S03'}, self.root)
            with self.assertRaises(tool.VideoError):
                tool.invoke('video_generate', {**self.args, 'resume_upload': True}, self.root)
            self.remote.assert_not_called()
            result = self.resume()
            self.assertEqual((result['status'], result['task_id']), ('submitted', self.task_id))
            with self.assertRaises(tool.VideoRecoveryError):
                self.resume()
            lookup.return_value = {'id': self.task_id, 'status': 'in_progress'}
            self.assertEqual(tool.invoke('video_generate', self.args, self.root)['status'], 'running')
        self.submit.assert_called_once()
        self.remote.assert_called_once()
        self.assertEqual(self.remote.call_args.args[:3], ('offline', self.task_id, self.frame.read_bytes()))

    def test_mismatching_bound_operation_does_not_read_or_regenerate_other_shots(self):
        before = self.snapshot()
        for edits in ({'task_id': 'veda_' + 'a' * 32}, {'filename': 'other.mp4'}, {'output_dir': 'new'}):
            with self.subTest(edits=edits), self.assertRaises(tool.VideoRecoveryError):
                self.resume(**edits)
        with patch.dict(os.environ, self.binding):
            for command in ('video_status', 'video_submit', 'video_generate'):
                with self.subTest(command=command), self.assertRaises(tool.VideoRecoveryError):
                    tool.invoke(command, self.original, self.root)
        for key in self.binding:
            with self.subTest(key=key), patch.dict(self.binding, {key: 'wrong'}), self.assertRaises(tool.VideoRecoveryError):
                self.resume()
        with patch.dict(os.environ, {spark_veda.MEMORY_ENV: '72'}), self.assertRaises(tool.VideoRecoveryError) as caught:
            self.resume()
        self.assertEqual(caught.exception.code, 'spark_upload_memory_changed')
        with patch.dict(os.environ, {'OPENNOVA_SPARK_SSH_HOST': 'other'}), self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.remote.assert_not_called()
        self.submit.assert_called_once()
        self.assertFalse((self.root / 'new').exists())
        self.assertEqual(before, self.snapshot())

    def test_original_binding_and_every_local_receipt_are_checked_before_ssh(self):
        for name, edits in [
                ('request.json', {'seed': 17}), ('config.json', {'prompt': 'altered'}),
                ('task.json', {'status': 'queued'}), ('task.json', {'not_accepted': True}),
                ('task.json', {'provider': spark_h3.MODEL}), ('task.json', {'error_code': 'spark_upload_conflict'}),
                ('task.json', {'id': 'veda_' + 'b' * 32}),
                ('generate.json', {'fingerprint': '0' * 64}), ('generate.json', {'artifact': {}}),
                ('generate.json', {'task_id': 'veda_' + 'c' * 32})]:
            file = self.output / name
            original = file.read_bytes()
            file.write_text(json.dumps({**json.loads(original), **edits}))
            with self.subTest(name=name, edits=edits), self.assertRaises(tool.VideoRecoveryError) as caught:
                self.resume()
            self.assertEqual(caught.exception.code, 'spark_upload_conflict')
            file.write_bytes(original)
        self.frame.write_bytes(self.frame.read_bytes() + b'changed')
        with self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.remote.assert_not_called()

    def test_never_claim_a_live_lock_or_follow_redirected_inputs_and_receipts(self):
        with (self.output / '.generate.lock').open('rb') as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            with self.assertRaises(tool.VideoRecoveryError):
                self.resume()
        for path in [self.frame, *list(self.output.iterdir())]:
            old = path.with_suffix('.old')
            path.rename(old)
            with self.subTest(missing=path.name), self.assertRaises(tool.VideoRecoveryError):
                self.resume()
            self.assertFalse(path.exists())
            path.symlink_to(old)
            with self.subTest(link=path.name), self.assertRaises(tool.VideoRecoveryError):
                self.resume()
            path.unlink()
            old.rename(path)
        (self.output / 'base.mp4').symlink_to(self.root / 'unknown')
        with self.assertRaises(tool.VideoRecoveryError):
            self.resume()
        self.remote.assert_not_called()

    def test_ambiguous_reply_or_conflict_never_creates_a_fresh_submission(self):
        saved = json.loads(self.state.read_text())
        saved.update(error_code='spark_upload_interrupted', error='spark_upload_interrupted')
        self.state.write_text(json.dumps(saved))
        before = self.snapshot()
        for reply in ({'id': self.task_id, 'status': 'missing'}, {'id': 'other'}):
            self.remote.return_value = reply
            result = self.resume()
            self.assertEqual((result['status'], result['error_code']), ('running', 'spark_submit_unconfirmed'))
        self.remote.side_effect = tool.SparkError('spark_upload_interrupted')
        result = self.resume()
        self.assertEqual((result['status'], result['task_id'], result['error_code']),
                         ('running', self.task_id, 'spark_upload_interrupted'))
        self.remote.side_effect = tool.SparkError('spark_upload_conflict')
        with self.assertRaises(tool.VideoRecoveryError) as caught:
            self.resume()
        self.assertEqual(caught.exception.code, 'spark_upload_conflict')
        self.assertEqual(before, self.snapshot())
        self.submit.assert_called_once()

    def test_successful_bridge_upload_yields_id_before_expired_poll_budget(self):
        self.submit.side_effect = lambda host, job, frame, fields: {'id': job}
        result = tool.invoke('video_generate', {**self.original, 'output_dir': 'S04'}, self.root)
        journal = json.loads((self.root / 'S04/generate.json').read_text())
        self.assertEqual((result['status'], result['task_id']), ('submitted', journal['task_id']))
        self.remote.assert_not_called()

    def test_interrupted_or_conflicting_upload_never_permits_new_dispatch(self):
        for code in ('spark_upload_interrupted', 'spark_upload_conflict'):
            self.submit.side_effect = tool.SparkError(code, before_dispatch=True)
            result = tool.invoke('video_generate', {**self.original, 'output_dir': code}, self.root)
            task = json.loads((self.root / code / 'task.json').read_text())
            self.assertEqual((result['status'], result['phase'], result['error_code']), ('running', 'uploading', code))
            self.assertEqual((task['not_accepted'], task['id']), (False, result['task_id']))
            self.assertEqual(task['status'], 'submission_not_confirmed')

    def test_changed_receipt_during_upload_is_not_overwritten(self):
        updated = {**json.loads(self.state.read_text()), 'status': 'running'}

        def in_progress(*_):
            self.state.write_text(json.dumps(updated))
            return {'id': self.task_id, 'status': 'in_progress'}

        self.remote.side_effect = in_progress
        with self.assertRaises(tool.VideoRecoveryError) as caught:
            self.resume()
        self.assertEqual(caught.exception.code, 'spark_upload_conflict')
        self.assertEqual(json.loads(self.state.read_text()), updated)
        self.remote.assert_called_once()


if __name__ == '__main__':
    unittest.main()
