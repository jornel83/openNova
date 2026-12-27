"""Local-only re-pairing exercise. All paths, account discovery, probes and SSH are replaced."""
from contextlib import ExitStack, redirect_stdout
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import pairing_host as host
import repair_pairing as local


class RepairTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.spark = root / 'spark'
        self.config = root / 'mac' / 'spark-api.json'
        self.first = root / 'private' / 'pending.json'
        self.pending = self.first.with_name('reconnect.json')
        self.auth = self.spark / 'data/auth.json'
        self.jobs = self.auth.with_name('jobs.sqlite3')
        for directory in (self.spark, self.auth.parent, self.config.parent, self.first.parent):
            directory.mkdir(mode=0o700)
        self.jobs.write_bytes(b'unchanged job history')
        self.owner = {'instanceId': '2' * 32, 'tokens': {'1' * 64: 'owner'}, 'loginSha256': 'a' * 64}
        self.endpoint = 'https://unit.example.ts.net:9443'
        self.identity = self.endpoint, self.owner['loginSha256']
        self.disabled = {'disabled': True}
        self.save(self.auth, self.owner)
        self.save(self.config, self.disabled)
        self.log = io.StringIO()
        stack.enter_context(redirect_stdout(self.log))
        stack.enter_context(patch.object(local.provision, 'CONFIG', self.config))
        stack.enter_context(patch.object(local.provision, 'PENDING', self.first))
        stack.enter_context(patch.object(local.provision, 'identity', return_value=self.identity))
        self.probe = stack.enter_context(patch.object(local.provision, 'probe'))
        self.identity_mock = stack.enter_context(patch.object(host, 'machine_identity', return_value=self.identity))
        self.requests = []

        def fake_ssh(args, **kwargs):
            self.assertEqual(args[:-1], local.provision.SSH)
            self.assertTrue(kwargs['capture_output'])
            self.requests.append((args, kwargs['input'].decode()))
            result = host.handle(self.spark, json.loads(kwargs['input']))
            return local.subprocess.CompletedProcess(args, 0, stdout=json.dumps(result).encode())

        self.ssh = stack.enter_context(patch.object(local.subprocess, 'run', side_effect=fake_ssh))
        self.addCleanup(self.check_history)

    def check_history(self):
        self.assertEqual(self.jobs.read_bytes(), b'unchanged job history')

    @staticmethod
    def save(path, content):
        path.write_text(json.dumps(content))
        path.chmod(0o600)

    def successful(self):
        current = host.read_private(self.config)
        self.assertEqual(current['endpoint'], self.endpoint)
        self.assertEqual(current['userId'], 'owner')
        self.assertEqual(current['instanceId'], self.owner['instanceId'])
        self.assertNotIn(current['token'], self.log.getvalue() + repr(self.requests))
        self.assertEqual(host.read_private(self.auth), local.provision.auth_record(current, self.identity[1]))
        self.assertNotIn('1' * 64, host.read_private(self.auth)['tokens'])
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.probe.assert_called_with(current)

    def test_replaces_only_owner_token_after_explicit_disconnect(self):
        local.repair('reconnect')
        self.successful()
        before = self.config.read_bytes()
        self.ssh.reset_mock()
        for action in ('reconnect', 'revoke'):
            with self.assertRaises(host.Refused):
                local.repair(action)
        self.ssh.assert_not_called()
        self.assertEqual(before, self.config.read_bytes())

    def test_revoked_then_reconnect_missing_local_profile(self):
        self.config.unlink()
        local.repair('revoke')
        self.assertEqual(host.read_private(self.auth), dict(self.owner, tokens={}))
        self.assertFalse(self.config.exists())
        self.probe.assert_not_called()
        local.repair('reconnect')
        self.successful()

    def test_lost_ssh_reply_does_not_issue_another_token(self):
        original = self.ssh.side_effect

        def interrupted(*args, **kwargs):
            reply = original(*args, **kwargs)
            if len(self.requests) == 2:
                raise TimeoutError
            return reply

        self.ssh.side_effect = interrupted
        with self.assertRaises(TimeoutError):
            local.repair('reconnect')
        self.assertEqual(host.read_private(self.config), self.disabled)
        waiting = host.read_private(self.pending)['config']
        saved = self.auth.read_bytes()
        local.repair('reconnect')
        self.assertEqual(self.auth.read_bytes(), saved)
        self.assertEqual(waiting, host.read_private(self.config))
        self.successful()

    def test_failed_https_check_keeps_recovery_file(self):
        self.probe.side_effect = ConnectionError()
        with self.assertRaises(ConnectionError):
            local.repair('reconnect')
        waiting = host.read_private(self.pending)['config']
        self.assertEqual(host.read_private(self.config), self.disabled)
        self.probe.side_effect = None
        local.repair('reconnect')
        self.assertEqual(waiting, host.read_private(self.config))
        self.successful()

    def test_revoke_abandons_staged_candidate(self):
        self.probe.side_effect = ConnectionError()
        with self.assertRaises(ConnectionError):
            local.repair('reconnect')
        self.assertTrue(self.pending.exists())
        local.repair('revoke')
        self.assertEqual(host.read_private(self.auth)['tokens'], {})
        self.assertEqual(host.read_private(self.config), self.disabled)
        self.assertFalse(self.pending.exists())

    def test_interrupted_after_commit_only_cleans_up(self):
        original = Path.unlink

        def interrupt(path, **kwargs):
            if path == self.pending:
                raise InterruptedError
            return original(path, **kwargs)

        with patch.object(Path, 'unlink', interrupt), self.assertRaises(InterruptedError):
            local.repair('reconnect')
        before = self.config.stat().st_ino
        self.ssh.reset_mock()
        local.repair('reconnect')
        self.assertEqual(self.ssh.call_count, 1)
        self.assertEqual(self.config.stat().st_ino, before)
        self.successful()

    def test_wrong_login_host_and_shared_auth_fail_closed(self):
        for identity in [(self.endpoint, 'b' * 64), ('https://wrong.example.ts.net:9443', self.identity[1])]:
            self.identity_mock.return_value = identity
            with self.assertRaises(host.Refused):
                local.repair('reconnect')
        self.identity_mock.return_value = self.identity
        for bad in [dict(self.owner, loginSha256='b' * 64), dict(self.owner, tokens={'3' * 64: 'other'}),
                    dict(self.owner, tokens={'1' * 64: 'owner', '2' * 64: 'owner'}), dict(self.owner, extra=0)]:
            self.save(self.auth, bad)
            for action in ('reconnect', 'revoke'):
                with self.assertRaises(host.Refused):
                    local.repair(action)
                self.assertEqual(host.read_private(self.auth), bad)
        self.assertFalse(self.pending.exists())
        self.probe.assert_not_called()

    def test_concurrent_host_rotation_is_never_overwritten(self):
        original = self.ssh.side_effect
        changed = dict(self.owner, tokens={'a' * 64: 'owner'})

        def rotate(*args, **kwargs):
            if len(self.requests) == 1:
                self.save(self.auth, changed)
            return original(*args, **kwargs)

        self.ssh.side_effect = rotate
        for action in ('reconnect', 'reconnect', 'revoke'):
            with self.assertRaises(host.Refused):
                local.repair(action)
            self.assertEqual(host.read_private(self.auth), changed)
            self.assertEqual(host.read_private(self.config), self.disabled)

    def test_concurrent_mac_change_blocks_local_activation(self):
        changed = {'configured': True}
        self.probe.side_effect = lambda config: self.save(self.config, changed)
        with self.assertRaises(host.Refused):
            local.repair('reconnect')
        self.assertEqual(host.read_private(self.config), changed)
        self.assertTrue(self.pending.exists())

    def test_insecure_or_ambiguous_local_state_aborts_before_ssh(self):
        for bad in [{'disabled': 1}, {'disabled': True, 'token': 'x'}, {}, {'disabled': False}]:
            self.save(self.config, bad)
            with self.assertRaises(host.Refused):
                local.repair('reconnect')
        self.save(self.config, self.disabled)
        self.config.chmod(0o644)
        with self.assertRaises(host.Refused):
            local.repair('reconnect')
        self.config.unlink()
        self.config.symlink_to(self.root_file())
        with self.assertRaises(OSError):
            local.repair('reconnect')
        self.config.unlink()
        self.save(self.first, {'initial': True})
        with self.assertRaises(host.Refused):
            local.repair('reconnect')
        self.ssh.assert_not_called()

    def root_file(self):
        path = self.config.parent / 'other.json'
        self.save(path, self.disabled)
        return path


if __name__ == '__main__':
    unittest.main()
