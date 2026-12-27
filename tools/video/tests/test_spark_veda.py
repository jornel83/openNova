"""Exercise the real SSH job protocol in a temporary Spark home with a CPU test double."""
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

from tools.video import spark_h3, spark_veda, tool, veda_worker


class VedaVideoTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.frame = self.root / 'reference.jpg'
        self.frame.write_bytes(b'\xff\xd8\xff' + b'first frame')
        self.config = {'model': spark_veda.MODEL, 'prompt': '眨眼，然后回正。', 'first_frame_path': self.frame.name}
        self.args = {'config': self.config, 'output_dir': 'local'}

    def test_profile_accepts_only_its_local_frame_contract(self):
        with patch.object(spark_h3, 'run_ssh', side_effect=AssertionError('offline validation called SSH')):
            result = tool.invoke('video_validate', {'config': self.config}, self.root)
            self.assertEqual(result['settings']['frames'], 107)
            self.assertEqual(result['settings']['model'], spark_veda.MODEL)
            for invalid in [{'ratio': 'adaptive'}, {'seed': -1},
                            {'first_frame_path': 'asset://asset-a'}, {'first_frame': 'asset://asset-a'}]:
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    tool.invoke('video_validate', {'config': {**self.config, **invalid}}, self.root)

    def test_landscape_only_for_veda_and_both_workflow_nodes(self):
        for config in (self.config, dict(model=spark_veda.MODEL, prompt='远山')):
            for ratio, size in [('16:9', (1024, 576)), ('9:16', (576, 1024))]:
                frame, fields = spark_veda.prepare(dict(config, ratio=ratio), self.root)
                self.assertEqual((fields['width'], fields['height']), size)
                files = dict(spark_veda._files('veda_' + 'a' * 32, frame, fields))
                graph = json.loads(files['workflow.json'])
                self.assertEqual(json.loads(files['job.json']).get('ratio', '9:16'), ratio)
                for node in ('conditioning', 'summary'):
                    args = graph[node]['inputs']
                    self.assertEqual((args['width'], args['height']), size)
            for bad in ('adaptive', '1:1', '4:3', None, ['16:9']):
                with self.assertRaises(ValueError):
                    spark_veda.prepare(dict(config, ratio=bad), self.root)
        with self.assertRaisesRegex(ValueError, '9:16'):
            spark_h3.prepare(dict(self.config, model=spark_h3.MODEL, ratio='16:9'), self.root)

    def test_rejects_invalid_duration_before_submit_in_both_modes(self):
        text = {'prompt': self.config['prompt'], 'model': spark_veda.MODEL}
        with patch.object(spark_h3, 'run_ssh', side_effect=AssertionError('invalid duration reached Spark')):
            for config in (self.config, text):
                for duration in (3, 16, 4.5, True, '8'):
                    with self.subTest(config=config, duration=duration), self.assertRaisesRegex(ValueError, 'duration'):
                        tool.invoke('video_submit', {**self.args, 'config': {**config, 'duration': duration}}, self.root)

    def test_memory_limit_is_trusted_executor_policy(self):
        with patch.dict(os.environ), patch.object(spark_h3, 'run_ssh', side_effect=AssertionError('unexpected SSH')):
            os.environ.pop(spark_veda.MEMORY_ENV, None)
            self.assertEqual(tool.invoke('video_validate', {'config': self.config}, self.root)
                             ['settings']['memory_limit_gib'], 64)
            for limit in (48, 72, 80):
                os.environ[spark_veda.MEMORY_ENV] = str(limit)
                self.assertEqual(spark_veda.prepare(self.config, self.root)[1]['memory_limit_gib'], limit)
            for key in ('memory_limit_gib', spark_veda.MEMORY_ENV, 'memory_swap'):
                with self.subTest(key=key), self.assertRaises(ValueError):
                    tool.invoke('video_submit', {**self.args, 'config': {**self.config, key: 64}}, self.root)
            for value in ('47', '81', '64g', ' 64', '', '64.0', '64 --privileged'):
                os.environ[spark_veda.MEMORY_ENV] = value
                with self.subTest(value=value), self.assertRaisesRegex(ValueError, spark_veda.MEMORY_ENV):
                    tool.invoke('video_submit', self.args, self.root)
            self.assertFalse((self.root / 'local/task.json').exists())
        for value in (47, 81, '64', True):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, 'memory limit'):
                veda_worker.docker_command({'id': 'test', 'memory_limit_gib': value})

    def test_generate_wait_and_status_retain_resource_diagnostics(self):
        cid = 'b' * 64
        metrics = {'error_code': 'spark_veda_oom', 'memory_limit_gib': 64, 'memory_peak_bytes': 63 * 1024**3,
                   'exit_code': 137, 'oom_killed': True, 'oom_source': 'docker_events'}

        def failed(_host, task_id):
            return {'id': task_id, 'status': 'failed', 'error': 'Spark Veda 内存不足（上限 64 GiB）',
                    'container_id': cid, **metrics}

        with patch.object(spark_veda, 'submit', side_effect=lambda host, job, frame, fields: {'id': job}) as submit, \
                patch.object(spark_veda, 'status', side_effect=failed) as status, \
                patch.dict(os.environ, {spark_veda.MEMORY_ENV: '64'}):
            result = tool.invoke('video_generate', {**self.args, 'timeout_seconds': 0}, self.root)
            self.assertEqual(result['status'], 'failed')
            self.assertTrue(result['error'].startswith('Spark Veda 内存不足'))
            os.environ[spark_veda.MEMORY_ENV] = '72'
            for value in (result, tool.invoke('video_status', {'output_dir': 'local'}, self.root),
                          tool.invoke('video_wait', {'output_dir': 'local'}, self.root)):
                self.assertEqual({key: value[key] for key in metrics}, metrics)
            self.assertEqual(json.loads((self.root/'local/task.json').read_text())['container_id'], cid)
            status.side_effect = None
            status.return_value = {'id': result['task_id'], 'status': 'failed', 'error': 'Spark Veda exited 137: log'}
            legacy = tool.invoke('video_generate', {**self.args, 'timeout_seconds': 0}, self.root)
            self.assertEqual(legacy['error_code'], 'spark_veda_killed')
            self.assertNotIn('memory_limit_gib', legacy)
            self.assertNotIn('oom_killed', legacy)
            submit.assert_called_once()

    def test_detached_job_keeps_identity_across_lost_ack_and_downloads_verified_clip(self):
        host = self.root / 'spark'
        for folder in ['bin', 'h3-deploy', 'h3-veda/data/models', 'h3-veda/control-t6-s90-20261122a']:
            (host/folder).mkdir(parents=True)
        (host/'bin/nvidia-smi').write_text('#!/bin/sh\nexit 0\n')
        if not shutil.which('flock'):
            # macOS test hosts do not ship the Linux flock command.
            (host/'bin/flock').write_text("""#!/usr/bin/env python3
import fcntl,sys
if sys.argv[1] == '-x':
    fcntl.flock(int(sys.argv[2]), fcntl.LOCK_EX)
else:
    with open(sys.argv[2]) as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: sys.exit(1)
""")
        (host/'bin/docker').write_text("""#!/usr/bin/env python3
import json,sys
from pathlib import Path
assert 'run' in sys.argv and sys.argv[-1] == 'generate'
assert sys.argv[sys.argv.index('--memory')+1] == sys.argv[sys.argv.index('--memory-swap')+1] == '72g'
assert sys.argv[sys.argv.index('--cidfile')+1] == 'container.id' and '--rm' in sys.argv
jit_mount = next(arg for arg in sys.argv if arg.startswith('/run/veda-jit:'))
assert 'size=2g' in jit_mount.split(':')[1].split(',')
assert 'CUDA_CACHE_MAXSIZE=536870912' in sys.argv
graph = json.loads(Path('workflow.json').read_text())
assert graph['conditioning']['class_type'] == 'MiniMaxH3ImageToVideo'
assert graph['conditioning']['inputs']['first_frame'] == ['first_frame',0]
assert graph['guider']['inputs']['model'] == ['veda',0]
assert graph['veda']['inputs']['generated_sparsity'] == graph['veda']['inputs']['reference_sparsity'] == '90%'
Path('output/clip_00001_.mp4').write_bytes(b'test clip bytes')
job = json.loads(Path('job.json').read_text())
assert job['memory_limit_gib'] == 72
Path('output/receipt.json').write_text(json.dumps({'first_frame_sha256':job['first_frame_sha256']}))
""")
        for binary in (host/'bin').iterdir():
            binary.chmod(0o700)

        def local_ssh(_host, command, *, body=None, output=None):
            result = subprocess.run(['sh', '-c', command], cwd=host, input=body or b'',
                env={**os.environ, 'HOME': str(host), 'PATH': str(host/'bin') + os.pathsep + os.environ['PATH']},
                stdout=output or subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=10)
            if body is not None:
                raise OSError('simulated lost SSH response after accepting the job')
            return json.loads(result.stdout) if output is None else None

        with patch.dict(os.environ, {spark_veda.MEMORY_ENV: '72'}), \
                patch.object(spark_h3, 'run_ssh', side_effect=local_ssh) as calls, patch.object(tool, 'credential',
                side_effect=AssertionError('Veda requested Ark credentials')):
            result = tool.invoke('video_submit', self.args, self.root)
            state = json.loads((self.root/'local/task.json').read_text())
            job = state['id']
            self.assertRegex(job, r'^veda_[0-9a-f]{32}$')
            self.assertEqual(result['task_id'], job)
            self.assertEqual(state['status'], 'submitted')
            self.assertEqual(sum(call.kwargs.get('body') is not None for call in calls.call_args_list), 1)
            self.assertEqual(state['memory_limit_gib'], 72)
            with self.assertRaisesRegex(tool.VideoError, 'already exists'):
                tool.invoke('video_submit', self.args, self.root)
            completed = tool.invoke('video_wait', {'output_dir': 'local', 'poll_seconds': 1, 'timeout_seconds': 10}, self.root)
            self.assertEqual((completed['task_id'], completed['status']), (job, 'succeeded'))
            self.assertEqual((completed['memory_limit_gib'], completed['exit_code']), (72, 0))
            remote = host / spark_veda.job_directory(job)
            graph = json.loads((remote/'workflow.json').read_text())
            self.assertEqual(graph['conditioning']['inputs']['prompt'], self.config['prompt'])
            self.assertEqual((remote/'input/frame.jpg').read_bytes(), self.frame.read_bytes())
            self.assertEqual(completed['task']['first_frame_sha256'], hashlib.sha256(self.frame.read_bytes()).hexdigest())
            with patch.object(tool, 'probe_video', return_value={'fps': 24}):
                downloaded = tool.invoke('video_download', {'output_dir': 'local'}, self.root)
                self.assertEqual(Path(downloaded['path']).read_bytes(), b'test clip bytes')
                (remote/'output/clip_00001_.mp4').write_bytes(b'incomplete')
                with self.assertRaisesRegex(tool.VideoError, 'digest mismatch'):
                    tool.invoke('video_download', {'output_dir': 'local', 'filename':'retry.mp4'}, self.root)
                self.assertFalse((self.root/'local/retry.mp4').exists())
            absent = spark_veda.status('test', 'veda_' + '0' * 32)
            self.assertEqual(absent, {'id': 'veda_' + '0' * 32, 'status': 'missing', 'absent': True})
            incomplete = 'veda_' + '1' * 32
            (host / spark_veda.job_directory(incomplete)).mkdir()
            self.assertEqual(spark_veda.status('test', incomplete), {'id': incomplete, 'status': 'missing'})


class VedaWorkerTest(unittest.TestCase):
    job = {'id': 'veda_' + 'a' * 32, 'memory_limit_gib': 64}
    name = 'nova-' + job['id']
    cid = 'b' * 64

    def run_killed(self, events, cgroup='oom 0\noom_kill 0\n'):
        with patch.object(veda_worker, 'docker_command', return_value=['docker', 'run']), \
                patch.object(subprocess, 'Popen') as docker, patch.object(subprocess, 'check_output') as history, \
                patch.object(Path, 'read_text', side_effect=[self.cid, str(63 * 1024**3), cgroup]):
            docker.return_value.__enter__.return_value.wait.side_effect = [subprocess.TimeoutExpired('docker', 1), 137]
            if isinstance(events, Exception):
                history.side_effect = events
            else:
                history.return_value = events
            result = veda_worker.run_container(self.job, Mock(), Mock())
            self.assertEqual(result['memory_peak_bytes'], 63 * 1024**3)
            self.assertEqual(result['exit_code'], 137)
            if history.called:
                self.assertIn('event=oom', history.call_args.args[0])
                self.assertIn('container=' + self.name, history.call_args.args[0])
            return result

    def test_oom_needs_evidence_from_this_container(self):
        from_docker = self.run_killed(f'oom {self.cid} {self.name}\n')
        self.assertEqual(from_docker['oom_source'], 'docker_events')
        self.assertTrue(from_docker['oom_killed'])
        self.assertEqual(from_docker['error_code'], 'spark_veda_oom')
        self.assertTrue(from_docker['error'].startswith('Spark Veda 内存不足（上限 64 GiB）'))
        from_cgroup = self.run_killed(AssertionError('already confirmed'), 'oom 1\noom_kill 1\n')
        self.assertEqual(from_cgroup['oom_source'], 'cgroup_memory_events')
        self.assertEqual(from_cgroup['error_code'], 'spark_veda_oom')
        for events in ('', f'die {self.cid} {self.name}', f'oom {self.cid} {self.name}2',
                       f'oom {"c" * 64} {self.name}', subprocess.TimeoutExpired('docker events', 8)):
            with self.subTest(events=events):
                unknown = self.run_killed(events, 'oom 1\noom_kill 0\n')
                self.assertEqual(unknown['error_code'], 'spark_veda_killed')
                self.assertTrue(unknown['error'].startswith('Spark Veda 进程被终止（退出码 137）'))
                self.assertNotIn('oom_killed', unknown)

    def test_peak_is_monotone_and_missing_counters_are_optional(self):
        with patch.object(Path, 'read_text', side_effect=[FileNotFoundError(), self.cid, '42', '',
                                                         '13', '', PermissionError()]):
            metrics = {}
            veda_worker.sample_memory(metrics)
            self.assertEqual(metrics, {})
            for _ in range(3):
                veda_worker.sample_memory(metrics)
                self.assertEqual(metrics['memory_peak_bytes'], 42)
