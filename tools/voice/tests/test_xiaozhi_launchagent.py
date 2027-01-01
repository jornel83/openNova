"""No launchd, user configuration, actual Node, Codex or devices."""
from contextlib import redirect_stderr, redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
import io
import os
from pathlib import Path
import plistlib
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / 'xiaozhi-launchagent.py'
spec = spec_from_file_location('xiaozhi_launchagent', script)
agent = module_from_spec(spec)
spec.loader.exec_module(agent)


class LaunchAgentTests(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.home = Path(tmp) / 'test user'
        self.root = self.home / 'test project'
        self.service = self.root / 'tools/voice/xiaozhi-service.mjs'
        self.node = self.home / 'node binary/node'
        self.codex = self.home / '.local/bin/codex'
        self.secrets = self.home / 'credentials.json'
        for path in (self.service, self.node, self.codex, self.secrets):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('private-example')
        self.node.chmod(0o700)
        self.codex.chmod(0o700)
        self.file = self.home / 'Library/LaunchAgents' / (agent.LABEL + '.plist')
        self.target = 'gui/501/' + agent.LABEL
        self.enterContext(patch.object(agent, 'ROOT', self.root))
        self.enterContext(patch.object(agent, 'SERVICE', self.service))
        self.enterContext(patch.object(agent.sys, 'platform', 'darwin'))
        self.enterContext(patch.object(os, 'getuid', return_value=501))
        self.enterContext(patch.dict(os.environ, {
            'HOME': str(self.home), 'PATH': str(self.node.parent) + ':.:relative',
            'OPENNOVA_SECRETS_FILE': str(self.secrets),
            'DOUBAO_TTS_API_KEY': 'private-example', 'NODE_OPTIONS': 'private-example',
            'OPENNOVA_M0_RESUME': 'private-example', 'DOUBAO_ASR_API_KEY': 'private-example',
        }, clear=True))
        self.enterContext(patch.object(subprocess, 'run', side_effect=self.fake_command))
        self.version = b'v24.24.0'
        self.validation = (str(self.node), str(self.service), '--candidate', 'validate', '--voice')
        self.loaded_path = None
        self.fail = None
        self.calls = []

    def fake_command(self, args, **kwargs):
        self.calls.append(args)
        if args == self.validation:
            self.assertEqual(kwargs['timeout'], 22)
            self.assertEqual(kwargs['cwd'], str(self.root))
            env = {'HOME': str(self.home), 'PATH': f'{self.codex.parent}:{self.node.parent}:{agent.SYSTEM_PATH}'}
            if 'OPENNOVA_SECRETS_FILE' in os.environ:
                env['OPENNOVA_SECRETS_FILE'] = str(self.secrets)
            self.assertEqual(kwargs['env'], env)
            for stream in ('stdin', 'stdout', 'stderr'):
                self.assertEqual(kwargs[stream], subprocess.DEVNULL)
            if self.fail == 'timeout':
                raise subprocess.TimeoutExpired(args, kwargs['timeout'], output=b'private-example')
            return subprocess.CompletedProcess(args, int(self.fail == 'validate'),
                                               b'private-example', b'private-example')
        self.assertEqual(kwargs['env'], {'PATH': agent.SYSTEM_PATH})
        self.assertTrue(kwargs['capture_output'])
        if args == (str(self.node), '--version'):
            return subprocess.CompletedProcess(args, 0, self.version)
        self.assertEqual(args[0], '/bin/launchctl')
        if args[1] == self.fail:
            return subprocess.CompletedProcess(args, 1, b'private-example', b'private-example')
        if args[1] == 'print':
            self.assertEqual(args[2:], (self.target,))
            if not self.loaded_path:
                return subprocess.CompletedProcess(args, 113)
            output = f'\tpath = {self.loaded_path}\n\tstate = running\n\tkey = private-example'
            return subprocess.CompletedProcess(args, 0, output.encode())
        if args[1] == 'bootstrap':
            self.assertEqual(args[2:], ('gui/501', str(self.file)))
            self.assertTrue(self.file.is_file())
            if self.fail == 'timeout-before-load':
                raise subprocess.TimeoutExpired(args, kwargs['timeout'], output=b'private-example')
            self.loaded_path = self.file
            if self.fail == 'timeout-after-load':
                raise subprocess.TimeoutExpired(args, kwargs['timeout'], output=b'private-example')
        else:
            self.assertEqual(args[1:], ('bootout', self.target))
            self.loaded_path = None
        return subprocess.CompletedProcess(args, 0)

    def invoke(self, *args, code=0):
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            result = agent.main(args)
        self.assertNotIn('private-example', output.getvalue())
        self.assertEqual(result, code, output.getvalue())
        return output.getvalue()

    def test_explicit_install_only(self):
        for args in [(), ('install',), ('--trial', 'install'), ('--candidate', 'install', 'private-example')]:
            self.invoke(*args, code=2)
        self.assertEqual(self.calls, [])
        self.assertIn('未安装', self.invoke('--candidate', 'status'))
        self.assertFalse(self.file.parent.exists())
        self.assertEqual(len(self.calls), 1)

    def test_login_restart_private_environment_and_idempotent_lifecycle(self):
        self.invoke('--candidate', 'install')
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)
        self.assertNotIn(b'private-example', self.file.read_bytes())
        job = plistlib.loads(self.file.read_bytes())
        self.assertEqual(job['Label'], agent.LABEL)
        self.assertEqual(job['WorkingDirectory'], str(self.root))
        self.assertEqual(job['ProgramArguments'], [str(self.node), str(self.service), '--candidate', 'run'])
        self.assertEqual(job['EnvironmentVariables'], {
            'HOME': str(self.home), 'OPENNOVA_SECRETS_FILE': str(self.secrets),
            'PATH': f'{self.codex.parent}:{self.node.parent}:{agent.SYSTEM_PATH}',
        })
        self.assertTrue(job['KeepAlive'] and job['RunAtLoad'])
        self.assertGreaterEqual(job['ThrottleInterval'], 10)
        self.assertEqual(job['StandardOutPath'], '/dev/null')
        self.assertEqual(job['StandardErrorPath'], '/dev/null')
        self.invoke('--candidate', 'install')
        self.assertIn('正在运行', self.invoke('--candidate', 'status'))
        self.node.unlink()
        self.secrets.unlink()
        self.invoke('--candidate', 'uninstall')
        self.invoke('--candidate', 'uninstall')
        self.assertFalse(self.file.exists())
        self.assertEqual([args[1] for args in self.calls if args[1] in ('bootout', 'bootstrap')],
                         ['bootstrap', 'bootout'])

    def test_failed_validation_never_writes_or_bootstraps(self):
        for self.fail in ('validate', 'timeout'):
            message = self.invoke('--candidate', 'install', code=1)
            self.assertIn('OPENNOVA_SECRETS_FILE', message)
            self.assertIn('语音依赖', message)
            self.assertFalse(self.file.parent.exists())
            self.assertEqual(self.calls[-1], self.validation)
            self.assertIsNone(self.loaded_path)

    def test_validation_skips_loaded_job_but_rechecks_before_reload(self):
        self.invoke('--candidate', 'install')
        before = self.file.read_bytes()
        self.assertEqual(self.calls.count(self.validation), 1)
        self.calls.clear()
        self.fail = 'validate'
        self.invoke('--candidate', 'install')
        self.assertNotIn(self.validation, self.calls)
        self.loaded_path = None
        self.invoke('--candidate', 'install', code=1)
        self.assertEqual(self.calls[-1], self.validation)
        self.assertEqual(self.file.read_bytes(), before)
        self.assertIsNone(self.loaded_path)

    def test_wrong_node_or_relative_secrets_never_registers(self):
        os.environ['OPENNOVA_NODE'] = str(self.node)
        self.version = b'v22.15.1'
        self.invoke('--candidate', 'install', code=1)
        self.version = b'v24.24.0'
        os.environ['OPENNOVA_SECRETS_FILE'] = 'private-example'
        self.invoke('--candidate', 'install', code=1)
        self.assertFalse(self.file.exists())
        del os.environ['OPENNOVA_SECRETS_FILE']
        self.invoke('--candidate', 'install')
        self.assertNotIn('OPENNOVA_SECRETS_FILE', plistlib.loads(self.file.read_bytes())['EnvironmentVariables'])

    def test_foreign_jobs_and_symlinks_are_untouched(self):
        self.file.parent.mkdir(parents=True)
        for foreign in (True, False):
            if foreign:
                self.file.write_bytes(plistlib.dumps({'Label': agent.LABEL, 'ProgramArguments': ['other']}))
            else:
                self.file.symlink_to(self.secrets)
            before = self.file.read_bytes()
            for action in ('install', 'uninstall'):
                self.invoke('--candidate', action, code=1)
                self.assertEqual(self.file.read_bytes(), before)
            self.file.unlink()
        self.assertEqual(self.calls, [])
        self.loaded_path = self.home / 'other.plist'
        self.invoke('--candidate', 'install', code=1)
        self.invoke('--candidate', 'uninstall', code=1)
        self.assertEqual([args[1] for args in self.calls], ['print', 'print'])

    def test_corrupt_or_replaced_plist_is_not_removed(self):
        self.file.parent.mkdir(parents=True)
        self.file.write_bytes(b'<?xml version="1.0"?><plist><private-example>')
        self.invoke('--candidate', 'uninstall', code=1)
        self.assertEqual(self.calls, [])
        self.file.unlink()
        self.invoke('--candidate', 'install')
        original = agent.installed(self.file)
        self.file.write_bytes(plistlib.dumps({'Label': 'another'}))
        with self.assertRaises(agent.AgentError):
            agent.remove_job(self.file, original)
        self.assertEqual(plistlib.loads(self.file.read_bytes()), {'Label': 'another'})

    def test_bootstrap_timeout_preserves_job_for_status_and_uninstall(self):
        for self.fail, expected in (('timeout-before-load', '尚未加载'), ('timeout-after-load', '正在运行')):
            with self.subTest(outcome=self.fail):
                self.calls.clear()
                message = self.invoke('--candidate', 'install', code=1)
                self.assertIn('status', message)
                self.assertIn('uninstall', message)
                self.assertTrue(self.file.is_file())
                self.assertIn(expected, self.invoke('--candidate', 'status'))
                self.invoke('--candidate', 'uninstall')
                self.assertFalse(self.file.exists())
                self.assertIsNone(self.loaded_path)
                self.assertEqual(any(args[1] == 'bootout' for args in self.calls), expected == '正在运行')

    def test_launchctl_failures_do_not_leave_new_job_or_remove_existing_job(self):
        for self.fail in ('print', 'bootstrap'):
            self.invoke('--candidate', 'install', code=1)
            self.assertFalse(self.file.exists())
        self.fail = 'bootout'
        self.invoke('--candidate', 'install')
        before = self.file.read_bytes()
        self.invoke('--candidate', 'uninstall', code=1)
        self.assertEqual(self.file.read_bytes(), before)
        self.loaded_path = self.home / 'other.plist'
        self.invoke('--candidate', 'uninstall', code=1)
        self.assertEqual(self.file.read_bytes(), before)
        self.loaded_path = None
        self.assertIn('尚未加载', self.invoke('--candidate', 'status'))
        self.fail = 'bootstrap'
        self.invoke('--candidate', 'install', code=1)
        self.assertEqual(self.file.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
