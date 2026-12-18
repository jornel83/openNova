"""Use private, inert fixtures. Never register an app or access the real installation."""
import contextlib
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('installer', Path(__file__).parents[1] / 'install.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
MAIN, TRIAL = installer.CANDIDATE, installer.TRIAL


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(suffix='.noindex'))).resolve()
        self.stage = self.root / 'build'
        self.stage.mkdir()
        self.support = self.root / 'Library/Application Support'
        self.backups = self.support / 'OpenNova Upgrades.noindex'
        self.backups.mkdir(parents=True)
        self.main = self.root / 'Applications/OpenNova.app'
        self.trial = self.root / 'home/Applications/OpenNova 试用版.app'
        self.trial.parent.parent.mkdir()
        self.targets = {MAIN: self.main, TRIAL: self.trial}
        self.registered = {MAIN: set(), TRIAL: set(), 'internal': set()}
        self.indexed = set()
        self.running = set()
        self.register = Mock(side_effect=self.change_registration)
        self.check = Mock()
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.enterContext(contextlib.redirect_stderr(io.StringIO()))
        self.enterContext(patch.multiple(installer, STAGING=self.stage, SUPPORT=self.support,
                                        BACKUPS=self.backups, TARGETS=self.targets,
                                        indexed_apps=lambda ids: self.indexed,
                                        workspace=lambda: (self.registered, self.running),
                                        register=self.register))
        self.enterContext(patch.dict(installer.PREFLIGHT, check=self.check))
        self.enterContext(patch.dict(installer.BUILD, verify_application=Mock()))
        # On macOS the tests exercise actual clone, RENAME_EXCL and RENAME_SWAP.
        if sys.platform != 'darwin':
            self.enterContext(patch.object(installer, 'publish', self.portable_publish))
            self.enterContext(patch.object(installer.subprocess, 'run',
                                           lambda args, **kwargs: shutil.copytree(*args[-2:])))
            self.enterContext(patch.object(installer.subprocess, 'check_output', return_value=''))

    def portable_publish(self, source, target, replace):
        if replace:
            temporary = self.root / 'swap.payload'
            target.rename(temporary)
            source.rename(target)
            temporary.rename(source)
        else:
            self.assertFalse(target.exists())
            source.rename(target)

    def change_registration(self, path, remove=False):
        self.assertIn(path, self.targets.values())
        paths = self.registered[MAIN if path == self.main else TRIAL]
        if remove:
            paths.discard(path)
        else:
            paths.add(path)

    def stage_build(self, channel, version, marker=''):
        bundle = self.stage / channel / installer.BUILD['STAGE']
        contents = bundle / 'Contents'
        code = contents / 'Resources/app'
        code.mkdir(parents=True, exist_ok=True)
        (contents / 'MacOS').mkdir(exist_ok=True)
        (contents / 'MacOS/OpenNova').write_text(f'inert fixture {channel} {version} {marker}')
        info = installer.BUILD['bundle_info'](channel)
        info.update(CFBundleVersion=str(version))
        (contents / 'Info.plist').write_bytes(plistlib.dumps(info))
        data = dict(channel=channel, version=info['CFBundleShortVersionString'], product='OpenNova',
                    build=str(version), bundleIdentifier=info['CFBundleIdentifier'],
                    minimumMacOS='15.0', architecture='arm64')
        (code / 'package.json').write_text(json.dumps(dict(version=data['version'])))
        (contents / 'Resources/release.json').write_text(json.dumps(data))
        return bundle

    def update(self, channel, version):
        self.stage_build(channel, version)
        installer.install(channel)

    def test_two_installations_repeated_upgrades_and_no_op(self):
        marker = self.support / 'OpenNova Workbench Candidate/user.txt'
        marker.parent.mkdir()
        marker.write_text('unchanged')
        self.update(MAIN, 45)
        self.update(TRIAL, 44)
        self.running.add(TRIAL)
        for version in (46, 47, 47):
            self.update(MAIN, version)
            installer.audit()
            self.assertEqual(set(self.root.rglob('*.app')), {self.main, self.trial})
            self.assertEqual(installer.installed(TRIAL), 44)
        self.running.clear()
        self.update(TRIAL, 48)
        self.assertEqual(self.register.call_count, 5)
        self.assertEqual(installer.installed(MAIN), 47)
        self.assertEqual(installer.installed(TRIAL), 48)
        self.assertEqual(marker.read_text(), 'unchanged')
        for channel, versions in [(MAIN, ['45', '46']), (TRIAL, ['44'])]:
            payloads = (self.backups / channel).glob('*/OpenNova.payload')
            self.assertEqual(sorted(installer.PREFLIGHT['metadata'](p, channel)[1] for p in payloads), versions)

    def test_dry_run_and_same_build_different_signature(self):
        self.update(MAIN, 45)
        self.stage_build(MAIN, 45, 'rebuilt')
        original = installer.fingerprint(self.main)
        installer.install(MAIN, dry_run=True)
        self.assertEqual(original, installer.fingerprint(self.main))
        self.assertEqual(self.register.call_count, 1)
        self.assertFalse(list(self.backups.rglob('*.payload')))
        installer.install(MAIN)
        self.assertNotEqual(original, installer.fingerprint(self.main))

    def test_failed_first_install_and_post_swap_validation_restore_old_state(self):
        def fail_final(path):
            if path == self.trial:
                raise ValueError('post-install failure')
        self.check.side_effect = fail_final
        with self.assertRaisesRegex(ValueError, 'post-install'):
            self.update(TRIAL, 44)
        self.assertFalse(self.trial.exists())
        self.assertEqual(self.registered[TRIAL], set())
        self.check.side_effect = None
        self.update(TRIAL, 44)
        self.check.side_effect = fail_final
        with self.assertRaisesRegex(ValueError, 'post-install'):
            self.update(TRIAL, 45)
        self.assertEqual(installer.installed(TRIAL), 44)
        self.assertEqual(list(self.root.rglob('*.app')), [self.trial])

    def test_registration_failure_restores_old_program(self):
        self.update(MAIN, 45)
        self.register.side_effect = [RuntimeError('register failed'), None]
        with self.assertRaisesRegex(RuntimeError, 'register failed'):
            self.update(MAIN, 46)
        self.assertEqual(installer.installed(MAIN), 45)
        self.assertEqual(self.register.call_count, 3)

    def test_launch_during_registration_cannot_write_before_rollback(self):
        self.update(MAIN, 45)
        self.update(TRIAL, 44)
        marker = self.root / 'profile-version'
        marker.write_text('45')
        attempts = []

        def launch(channel):
            fd = os.open(self.backups / channel, os.O_RDONLY | os.O_DIRECTORY)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except BlockingIOError:
                    return False
                if channel == MAIN and installer.installed(MAIN) == 46:
                    marker.write_text('46')
                return True
            finally:
                os.close(fd)

        publish = installer.publish

        def exchange(*args):
            attempts.append(('exchange', installer.installed(MAIN), launch(MAIN), launch(TRIAL)))
            publish(*args)

        def register(path):
            attempts.append(('register', installer.installed(MAIN), launch(MAIN), launch(TRIAL)))
            if installer.installed(MAIN) == 46:
                raise RuntimeError('register failed')
            self.change_registration(path)

        self.register.side_effect = register
        with patch.object(installer, 'publish', exchange):
            with self.assertRaisesRegex(RuntimeError, 'register failed'):
                self.update(MAIN, 46)
        self.assertEqual(installer.installed(MAIN), 45)
        self.assertEqual(marker.read_text(), '45')
        self.assertEqual(attempts, [
            ('exchange', 45, False, True), ('register', 46, False, True),
            ('exchange', 46, False, True), ('register', 45, False, True),
        ])
        self.assertTrue(launch(MAIN))

    def test_controller_starting_during_copy_blocks_only_its_own_channel(self):
        self.update(MAIN, 45)
        archive = self.backups / MAIN
        fd = os.open(archive, os.O_RDONLY | os.O_DIRECTORY)
        try:
            def launch(path):
                if path.is_relative_to(archive):
                    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)

            self.check.side_effect = launch
            with self.assertRaisesRegex(ValueError, '完全退出'):
                self.update(MAIN, 46)
            self.assertEqual(installer.installed(MAIN), 45)
            self.assertFalse(list(archive.iterdir()))
            self.update(TRIAL, 44)
            self.assertEqual(installer.installed(TRIAL), 44)
        finally:
            os.close(fd)
        self.check.side_effect = None
        installer.install(MAIN)
        self.assertEqual(installer.installed(MAIN), 46)

    def test_foreign_or_misplaced_target_and_downgrade_are_never_replaced(self):
        self.update(TRIAL, 46)
        with self.assertRaisesRegex(ValueError, '降级'):
            self.update(TRIAL, 45)
        # Even if the other slot is unregistered, it cannot hide a second trial.
        self.main.parent.mkdir()
        shutil.copytree(self.trial, self.main)
        with self.assertRaisesRegex(ValueError, '通道'):
            self.update(TRIAL, 47)
        with self.assertRaisesRegex(ValueError, '通道'):
            self.update(MAIN, 47)
        self.assertEqual(installer.installed(TRIAL), 46)
        self.assertEqual(self.register.call_count, 1)

    def test_extra_copies_are_reported_without_deletion_or_registration(self):
        source = self.stage_build(MAIN, 45)
        for duplicate in (self.trial.parent / 'Renamed.app', self.stage / MAIN / 'stage/OpenNova.app',
                          self.root / 'arbitrary/Other.app', self.root / 'Documents/Old.app'):
            with self.subTest(duplicate=duplicate):
                shutil.copytree(source, duplicate)
                if duplicate.name == 'Other.app':
                    self.registered[MAIN].add(duplicate)
                if duplicate.name == 'Old.app':
                    self.indexed.add(duplicate)
                with self.assertRaisesRegex(ValueError, duplicate.name):
                    installer.install(MAIN)
                self.assertTrue(duplicate.exists())
                self.register.assert_not_called()
                shutil.rmtree(duplicate)
        self.assertFalse(self.main.exists())

    def test_symlinked_destination_and_legacy_or_channel_mismatch(self):
        source = self.stage_build(TRIAL, 45)
        self.main.parent.mkdir()
        self.main.symlink_to(source)
        with self.assertRaisesRegex(ValueError, '符号链接'):
            self.update(MAIN, 45)
        self.main.unlink()
        self.trial.parent.mkdir()
        self.trial.symlink_to(self.root / 'missing')
        with self.assertRaisesRegex(ValueError, '符号链接'):
            installer.install(TRIAL)
        self.trial.unlink()
        release = source / 'Contents/Resources/release.json'
        release.write_text(json.dumps(dict(channel='internal')))
        with self.assertRaisesRegex(ValueError, '通道'):
            installer.install(TRIAL)
        self.register.assert_not_called()

    def test_live_controller_malformed_lock_and_relaunch_before_swap(self):
        self.update(MAIN, 45)
        lock = self.support / 'OpenNova Workbench Candidate/application.lock'
        lock.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, '应用锁'):
            self.update(MAIN, 46)
        owner = lock / 'owner.json'
        owner.write_text(json.dumps(dict(pid=os.getpid())))
        with self.assertRaisesRegex(ValueError, '完全退出'):
            installer.install(MAIN)
        self.assertTrue(owner.exists())
        owner.unlink()
        lock.rmdir()
        self.check.side_effect = lambda path: self.running.add(MAIN) if path.is_relative_to(self.backups) else None
        with self.assertRaisesRegex(ValueError, '完全退出'):
            installer.install(MAIN)
        self.assertEqual(installer.installed(MAIN), 45)
        self.assertFalse(list(self.backups.rglob('*.payload')))

    def test_newly_opened_app_is_not_moved_during_rollback(self):
        self.update(TRIAL, 44)
        def start_then_fail(path):
            if path == self.trial:
                self.running.add(TRIAL)
                raise RuntimeError('interrupted')
        self.check.side_effect = start_then_fail
        with self.assertRaisesRegex(RuntimeError, '回退未能.*完全退出'):
            self.update(TRIAL, 45)
        self.assertEqual(installer.installed(TRIAL), 45)
        previous, = self.backups.rglob('*.payload')
        self.assertEqual(installer.PREFLIGHT['metadata'](previous)[1], '44')

    def test_no_op_repairs_only_a_missing_registration(self):
        self.update(MAIN, 45)
        self.registered[MAIN].clear()
        with self.assertRaisesRegex(ValueError, '尚未注册'):
            installer.audit()
        installer.install(MAIN, dry_run=True)
        self.assertFalse(self.registered[MAIN])
        installer.install(MAIN)
        self.assertEqual(self.registered[MAIN], {self.main})
        self.assertFalse(list(self.backups.rglob('*.payload')))

    def test_lock_blocks_concurrent_build_or_install(self):
        with installer.BUILD['exclusive'](self.stage):
            with self.assertRaisesRegex(RuntimeError, '已有打包或安装任务'):
                with installer.BUILD['exclusive'](self.stage):
                    self.fail('acquired twice')
        with installer.BUILD['exclusive'](self.stage):
            self.assertEqual(list(self.stage.iterdir()), [])

    def test_replaced_target_is_not_overwritten_by_rollback(self):
        self.update(MAIN, 45)

        def replace_then_fail(path):
            if path == self.main:
                path.rename(self.root / 'displaced.payload')
                path.mkdir()
                (path / 'user-file').touch()
                raise ValueError('changed elsewhere')

        self.check.side_effect = replace_then_fail
        with self.assertRaisesRegex(RuntimeError, '已被其他程序替换'):
            self.update(MAIN, 46)
        self.assertTrue((self.main / 'user-file').exists())
        previous, = self.backups.rglob('*.payload')
        self.assertEqual(installer.PREFLIGHT['metadata'](previous)[1], '45')
