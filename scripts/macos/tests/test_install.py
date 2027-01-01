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
        self.stdout = self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.stderr = self.enterContext(contextlib.redirect_stderr(io.StringIO()))
        self.enterContext(patch.multiple(installer, STAGING=self.stage, SUPPORT=self.support,
                                        BACKUPS=self.backups, TARGETS=self.targets,
                                        indexed_apps=lambda ids: self.indexed,
                                        workspace=self.workspace,
                                        register=self.register))
        self.enterContext(patch.dict(installer.PREFLIGHT, check=self.check))
        self.checkout = self.root / '源码 checkout'
        self.checkout.mkdir()
        self.hint = self.support / 'OpenNova Workbench Candidate/config/development-source.json'
        self.enterContext(patch.dict(installer.BUILD, verify_application=Mock(), ROOT=self.checkout))
        # On macOS the tests exercise actual clone, RENAME_EXCL and RENAME_SWAP.
        if sys.platform != 'darwin':
            self.enterContext(patch.object(installer, 'publish', self.portable_publish))
            self.enterContext(patch.object(installer.subprocess, 'run',
                                           lambda args, **kwargs: shutil.copytree(*args[-2:])))
            self.enterContext(patch.object(installer.subprocess, 'check_output', return_value=''))

    def workspace(self, *channels):
        selected = channels or self.registered
        return {k: self.registered[k] for k in selected}, self.running.intersection(selected)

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
        if channel == MAIN and version >= 85:
            info['OpenNovaReleaseDate'] = '2026-01-09'
            info['CFBundleShortVersionString'] = installer.BUILD['public_version']('2026-01-09', version)
        else:
            info.pop('OpenNovaReleaseDate', None)
            info['CFBundleShortVersionString'] = '0.1.0'
        (contents / 'Info.plist').write_bytes(plistlib.dumps(info))
        data = dict(channel=channel, version=info['CFBundleShortVersionString'], product='OpenNova',
                    build=str(version), bundleIdentifier=info['CFBundleIdentifier'],
                    minimumMacOS='15.0', architecture='arm64')
        if 'OpenNovaReleaseDate' in info:
            data.update(releaseDate=info['OpenNovaReleaseDate'], packageVersion='0.1.0')
        (code / 'package.json').write_text(json.dumps(dict(version='0.1.0')))
        (contents / 'Resources/release.json').write_text(json.dumps(data))
        return bundle

    def test_public_version_preserves_legacy_rollback_and_rejects_mismatched_release(self):
        metadata = installer.PREFLIGHT['metadata']
        self.assertEqual(metadata(self.stage_build(MAIN, 84), MAIN)[0]['version'], '0.1.0')
        bundle = self.stage_build(MAIN, 85)
        release, build = metadata(bundle, MAIN)
        self.assertEqual((release['version'], build), ('26.0109.85', '85'))
        for key, wrong in [('version', '26.0109.86'), ('releaseDate', '2026-01-10'), ('packageVersion', '0.2.0')]:
            (bundle / 'Contents/Resources/release.json').write_text(json.dumps({**release, key: wrong}))
            with self.assertRaises(ValueError):
                metadata(bundle, MAIN)

    def update(self, channel, version):
        self.stage_build(channel, version)
        installer.install(channel)

    def prepare_checkout(self):
        (self.checkout / '.git').mkdir()
        (self.checkout / 'package.json').write_text('{"name":"opennova"}')
        (self.checkout / 'pnpm-lock.yaml').touch()
        (self.checkout / 'services/bot/web').mkdir(parents=True)
        (self.checkout / 'services/bot/web/workbench.jsx').touch()

    def test_candidate_dry_run_and_install_enforce_space_before_copy(self):
        self.update(MAIN, 67)
        payload = self.stage_build(MAIN, 68)
        with patch.object(installer, 'candidate_space', side_effect=ValueError('磁盘空间不足')) as space, \
                patch.object(installer, 'candidate_backup') as backup:
            for dry_run in (True, False):
                with self.assertRaisesRegex(ValueError, '磁盘空间不足'):
                    installer.install(MAIN, dry_run=dry_run)
                space.assert_called_with(self.hint.parent.parent, payload, True)
                self.assertEqual(installer.installed(MAIN), 67)
                self.assertEqual(list((self.backups / MAIN).iterdir()), [])
            backup.assert_not_called()

    def test_confirmed_upgrade_requires_both_original_build_and_checked_payload(self):
        self.update(MAIN, 63)
        payload = self.stage_build(MAIN, 64)
        signature = installer.fingerprint(payload)
        with patch.dict(os.environ, OPENNOVA_EXPECTED_PAYLOAD_SHA256=signature,
                        OPENNOVA_EXPECTED_INSTALLED_BUILD='62'):
            with self.assertRaisesRegex(ValueError, '预检后'):
                installer.install(MAIN)
            os.environ['OPENNOVA_EXPECTED_INSTALLED_BUILD'] = '63'
            installer.install(MAIN, dry_run=True)
            self.stage_build(MAIN, 64, 'replacement')
            with self.assertRaisesRegex(ValueError, '预检后'):
                installer.install(MAIN)
            self.assertEqual(installer.installed(MAIN), 63)

    def test_offline_data_backup_wraps_only_actual_main_upgrades(self):
        profile = self.hint.parent.parent
        (profile / 'bot').mkdir(parents=True)
        steps = []

        @contextlib.contextmanager
        def backup(data, payload, feature_build):
            self.assertEqual(data, profile)
            self.assertTrue(payload.exists())
            if feature_build:
                steps.append(('reuse', feature_build))
                yield
                return
            steps.append(('backup', installer.installed(MAIN)))
            yield
            steps.append(('prune', installer.installed(MAIN)))

        with patch.object(installer, 'candidate_backup', backup):
            self.update(MAIN, 61)
            installer.install(MAIN)
            self.update(TRIAL, 44)
            self.update(TRIAL, 45)
            payload = self.stage_build(MAIN, 62)
            installer.install(MAIN, dry_run=True)
            self.assertEqual(steps, [])
            self.register.side_effect = [RuntimeError('register failed'), None]
            with self.assertRaisesRegex(RuntimeError, 'register failed'):
                installer.install(MAIN)
            self.assertEqual(steps, [('backup', 61)])
            self.register.side_effect = self.change_registration
            installer.install(MAIN)
            self.assertEqual(steps, [('backup', 61), ('backup', 61), ('prune', 62)])
            self.stage_build(MAIN, 63)
            with patch.dict(os.environ, OPENNOVA_EXPECTED_PAYLOAD_SHA256=installer.fingerprint(payload),
                            OPENNOVA_EXPECTED_INSTALLED_BUILD='62'):
                installer.install(MAIN)
            self.assertEqual(steps[3:], [('reuse', 63)])  # The feature driver owns its backup.

    def test_backup_failure_prevents_exchange(self):
        self.update(MAIN, 61)
        (self.hint.parent.parent / 'bot').mkdir(parents=True)
        with patch.object(installer, 'candidate_backup', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.update(MAIN, 62)
        self.assertEqual(installer.installed(MAIN), 61)
        self.assertEqual(list((self.backups / MAIN).iterdir()), [])

    def test_candidate_uses_its_install_lock_and_main_snapshot_only(self):
        self.update(MAIN, 61)
        self.stage_build(MAIN, 62)
        main = self.hint.parent.parent
        (main / 'bot').mkdir(parents=True)
        legacy = self.support / 'OpenNova Beta'
        (legacy / 'application.lock').mkdir(parents=True)
        (legacy / 'application.lock/owner.json').write_text(json.dumps(dict(pid=os.getpid())))
        receipt = legacy / 'bot/receipt'
        receipt.parent.mkdir()
        receipt.write_text('unchanged')
        with patch.object(installer, 'candidate_backup', return_value=contextlib.nullcontext()) as backup:
            # The unified app takes this same shared bundle lock under every profile.
            fd = os.open(self.backups / MAIN, os.O_RDONLY | os.O_DIRECTORY)
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                with self.assertRaisesRegex(ValueError, '完全退出'):
                    installer.install(MAIN)
                backup.assert_not_called()
            finally:
                os.close(fd)
            # The old Beta has an independent bundle ID and only its profile lock.
            installer.install(MAIN)
            backup.assert_called_once()
            self.assertEqual(backup.call_args.args[0], main)
        self.assertEqual(receipt.read_text(), 'unchanged')
        self.assertEqual(set(legacy.iterdir()), {legacy / 'bot', legacy / 'application.lock'})
        self.assertFalse((self.support / 'OpenNova Test').exists())

    def test_source_hint_tracks_only_successfully_installed_candidate_checkouts(self):
        self.prepare_checkout()
        self.stage_build(MAIN, 61)
        installer.install(MAIN, dry_run=True)
        self.assertFalse(self.hint.exists())
        installer.install(MAIN)
        self.assertEqual(json.loads(self.hint.read_text()), {'version': 1, 'source': str(self.checkout)})
        self.assertEqual(self.hint.stat().st_mode & 0o777, 0o600)
        self.assertFalse(list(self.main.rglob(self.hint.name)))
        self.assertFalse(list(self.stage.rglob(self.hint.name)))
        self.hint.unlink()
        installer.audit()
        self.assertFalse(self.hint.exists())
        installer.install(MAIN)
        original = self.hint.read_bytes()
        moved = self.root / 'relocated'
        self.checkout.rename(moved)
        (moved / '.git').rmdir()
        (moved / '.git').write_text('gitdir: ../.git/worktrees/relocated')
        self.checkout.symlink_to(moved)
        self.register.side_effect = [RuntimeError('register failed'), None]
        with self.assertRaisesRegex(RuntimeError, 'register failed'):
            self.update(MAIN, 62)
        self.assertEqual(self.hint.read_bytes(), original)
        self.register.side_effect = self.change_registration
        installer.install(MAIN)
        self.assertEqual(json.loads(self.hint.read_text()), {'version': 1, 'source': str(moved)})

    def test_source_hint_requires_local_checkout_markers(self):
        self.prepare_checkout()
        self.stage_build(MAIN, 62)
        for marker in ('.git', 'pnpm-lock.yaml', 'services/bot/web/workbench.jsx'):
            with self.subTest(marker=marker):
                source = self.checkout / marker
                other = self.root / 'moved-file'
                source.rename(other)
                installer.install(MAIN)
                self.assertFalse(self.hint.exists())
                source.symlink_to(other)
                installer.install(MAIN)
                self.assertFalse(self.hint.exists())
                source.unlink()
                other.rename(source)
        (self.checkout / 'package.json').write_text('{"name":"another-project"}')
        installer.install(MAIN)
        self.assertFalse(self.hint.exists())

    def test_source_hint_never_follows_links_or_replaces_unknown_settings(self):
        self.prepare_checkout()
        self.hint.parent.parent.mkdir()
        outside = self.root / 'unrelated'
        outside.mkdir()
        user_file = outside / self.hint.name
        user_file.write_text('{"setting":42}')
        self.hint.parent.symlink_to(outside)
        self.update(MAIN, 62)
        self.assertEqual(installer.installed(MAIN), 62)
        self.assertEqual(user_file.read_text(), '{"setting":42}')
        self.hint.parent.unlink()
        self.hint.parent.mkdir()
        self.hint.symlink_to(user_file)
        installer.install(MAIN)
        self.assertTrue(self.hint.is_symlink())
        self.hint.unlink()
        for payload in ('{"setting":42}', '{"version":2,"source":"/future"}', 'malformed'):
            self.hint.write_text(payload)
            installer.install(MAIN)
            self.assertEqual(self.hint.read_text(), payload)
        self.assertIn('未登记自主开发源码目录', self.stderr.getvalue())

    def test_source_hint_write_failure_keeps_previous_hint_and_installed_app(self):
        self.prepare_checkout()
        self.hint.parent.mkdir(parents=True)
        previous = '{"version":1,"source":"/previous"}'
        self.hint.write_text(previous)
        with patch.object(installer.os, 'replace', side_effect=OSError('cannot update hint')):
            self.update(MAIN, 62)
        self.assertEqual(installer.installed(MAIN), 62)
        self.assertEqual(self.hint.read_text(), previous)
        self.assertEqual(list(self.hint.parent.iterdir()), [self.hint])
        self.assertIn('cannot update hint', self.stderr.getvalue())

    def test_audit_main_only_without_staging_or_trial(self):
        self.update(MAIN, 50)
        shutil.rmtree(self.stage)
        self.register.reset_mock()
        for running, expected in [(False, '已安装'), (True, '运行中')]:
            with self.subTest(running=running):
                if running:
                    self.running.add(MAIN)
                with (
                    patch.object(sys, 'platform', 'darwin'),
                    patch.object(sys, 'argv', ['install.py', '--audit']),
                    patch.object(installer, 'workspace', wraps=self.workspace) as workspace,
                    patch.object(installer, 'indexed_apps', return_value=set()) as indexed,
                ):
                    self.assertEqual(installer.main(), 0)
                workspace.assert_called_once_with(MAIN)
                indexed.assert_called_once_with({'local.opennova.' + MAIN})
                self.assertIn(f'{self.main} · Build 50 · {expected}', self.stdout.getvalue())
                self.assertNotIn('试用版', self.stdout.getvalue())
                self.assertEqual(self.stderr.getvalue(), '')
        self.register.assert_not_called()
        self.assertFalse(self.trial.exists())

    def test_audit_requires_a_valid_main_installation(self):
        with self.assertRaisesRegex(ValueError, '缺少 .*OpenNova.app'):
            installer.audit()
        shutil.copytree(self.stage_build(TRIAL, 49), self.main)
        with self.assertRaisesRegex(ValueError, '通道'):
            installer.audit()
        self.register.assert_not_called()

    def test_audit_ignores_unrelated_registration_and_legacy_trial(self):
        self.update(MAIN, 50)
        self.trial.mkdir(parents=True)  # An incomplete trial must not block a main audit.
        copy = self.root / 'Documents/Archive.app'
        shutil.copytree(self.stage_build(TRIAL, 49), copy)
        self.registered[TRIAL].add(copy)
        shutil.copytree(copy, self.stage / TRIAL / 'stage/OpenNova.app')
        shutil.copytree(copy, self.stage / MAIN / 'stage/OpenNova.app')
        installer.audit()
        self.assertNotIn('试用版', self.stdout.getvalue())
        with self.assertRaisesRegex(ValueError, '应用身份'):
            installer.inventory()

    def test_audit_detects_main_copies_even_in_other_channel_locations(self):
        self.update(MAIN, 50)
        for extra in (self.trial, self.stage / TRIAL / 'stage/OpenNova.app',
                      self.stage / MAIN / 'stage/OpenNova.app', self.root / 'Documents/Old.app'):
            with self.subTest(extra=extra):
                shutil.copytree(self.main, extra)
                if extra.name == 'Old.app':
                    self.indexed.add(extra)
                with self.assertRaisesRegex(ValueError, '额外'):
                    installer.audit()
                self.assertTrue(extra.is_dir())
                shutil.rmtree(extra)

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
        for channel, versions in [(MAIN, ['46']), (TRIAL, ['44'])]:
            payloads = (self.backups / channel).glob('*/OpenNova.payload')
            self.assertEqual(sorted(installer.PREFLIGHT['metadata'](p, channel)[1] for p in payloads), versions)

    def test_keep_just_the_displaced_main_even_for_same_build_and_reordered_backups(self):
        self.update(MAIN, 50)
        self.update(MAIN, 51)
        archive = self.backups / MAIN
        old, = archive.iterdir()
        old.rename(archive / '20990101-120000-50-old_1234')
        for marker in ('rebuild', 'second rebuild'):
            previous = installer.fingerprint(self.main)
            self.stage_build(MAIN, 51, marker)
            installer.install(MAIN)
            backup, = archive.iterdir()
            self.assertEqual(installer.fingerprint(backup / 'OpenNova.payload'), previous)

    def test_prune_only_known_installations_in_this_channel(self):
        self.update(TRIAL, 44)
        self.update(TRIAL, 45)
        trial_backup, = (self.backups / TRIAL).glob('*/OpenNova.payload')
        self.update(MAIN, 45)
        self.update(MAIN, 46)
        archive = self.backups / MAIN
        old, = archive.glob('*/OpenNova.payload')
        external = self.root / 'private' / old.name
        shutil.copytree(old, external)
        (archive / '20260101-100000-45-linkdir1').symlink_to(external.parent)
        linked = archive / '20260101-100000-45-linkapp1' / old.name
        linked.parent.mkdir()
        linked.symlink_to(external)
        for name in ('manual', '20260101-100000-45-personal', '20260101-100000-44-mismatch',
                     '20260101-100000-45-damaged1'):
            shutil.copytree(old, archive / name / old.name)
        note = archive / '20260101-100000-45-personal/notes'
        note.write_text('preserve')
        (archive / '20260101-100000-45-damaged1' / old.name / 'Contents/Info.plist').write_text('invalid')
        shutil.copytree(trial_backup, archive / '20260101-100000-44-otherapp' / old.name)
        untouched = set(archive.iterdir()) - {old.parent}
        self.update(MAIN, 47)
        self.assertFalse(old.parent.exists())
        self.assertEqual(note.read_text(), 'preserve')
        self.assertTrue(linked.is_symlink())
        for bundle in [external, trial_backup, *(p / old.name for p in untouched)]:
            self.assertTrue((bundle / 'Contents/Info.plist').is_file())

    def test_no_pruning_for_preview_no_op_or_failed_exchange(self):
        self.update(MAIN, 45)
        self.update(MAIN, 46)
        old, = (self.backups / MAIN).glob('*/OpenNova.payload')
        self.update(MAIN, 46)
        self.stage_build(MAIN, 46, 'failed rebuild')
        installer.install(MAIN, dry_run=True)
        self.assertTrue(old.exists())
        self.register.side_effect = [RuntimeError('register failed'), None]
        with self.assertRaisesRegex(RuntimeError, 'register failed'):
            installer.install(MAIN)
        self.assertTrue(old.exists())
        failed, = set((self.backups / MAIN).glob('*/OpenNova.payload')) - {old}
        self.register.side_effect = self.change_registration
        self.update(MAIN, 47)
        self.assertTrue(failed.exists())
        self.assertFalse(old.exists())

    def deferred_upgrade(self):
        self.update(MAIN, 73)
        self.update(MAIN, 74)
        archive = self.backups / MAIN
        old, = archive.glob('*/OpenNova.payload')
        previous = installer.fingerprint(self.main)
        before = self.main.stat()
        signed = installer.fingerprint(self.stage_build(MAIN, 75))
        with patch.dict(os.environ, OPENNOVA_EXPECTED_PAYLOAD_SHA256=signed,
                        OPENNOVA_EXPECTED_INSTALLED_BUILD='74', OPENNOVA_DEFER_ROLLBACK_PRUNE='1'):
            installer.install(MAIN)
        self.assertTrue(old.exists())
        pending, = archive.glob('*/.pending')
        incoming = pending.with_name('OpenNova.payload')
        self.assertTrue(os.path.samestat(before, incoming.lstat()))
        self.assertEqual(installer.installed(MAIN), 75)
        self.register.reset_mock()
        return (74, previous, before, signed), incoming, old

    def test_healthy_restart_commits_retention_even_with_live_controller(self):
        args, incoming, old = self.deferred_upgrade()
        fd = os.open(self.backups / MAIN, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            self.running.add(MAIN)
            installer.finalize_candidate(*args)
        finally:
            os.close(fd)
        self.assertFalse(old.exists())
        self.assertEqual(list(incoming.parent.iterdir()), [incoming])
        self.assertEqual(installer.installed(MAIN), 75)
        self.running.clear()
        with self.assertRaises(ValueError):
            installer.recover_candidate(*args)
        self.register.assert_not_called()

    def test_failed_restart_restores_the_exact_previous_app_and_preserves_data_and_old_backup(self):
        args, incoming, old = self.deferred_upgrade()
        marker = self.hint.parent.parent / 'bot/receipt'
        marker.parent.mkdir(parents=True)
        marker.write_text('unchanged')
        installer.recover_candidate(*args)
        self.assertEqual(installer.installed(MAIN), 74)
        self.assertTrue(os.path.samestat(args[2], self.main.lstat()))
        self.assertEqual(installer.fingerprint(self.main), args[1])
        self.assertEqual(marker.read_text(), 'unchanged')
        self.assertEqual(list((self.backups / MAIN).iterdir()), [old.parent])
        self.assertFalse(incoming.exists())
        self.register.assert_called_once_with(self.main)
        with self.assertRaises(ValueError):
            installer.recover_candidate(*args)

    def test_redirected_launch_is_rechecked_before_recovery(self):
        with patch.object(installer.time, 'sleep') as pause:
            installer.require_idle(MAIN, {MAIN}, retry_launch=True)
            pause.assert_called_once()
        with self.assertRaisesRegex(ValueError, '完全退出'):
            installer.require_idle(MAIN, {MAIN})

    def test_recovery_rejects_locks_active_app_and_unsigned_or_unrelated_builds(self):
        args, incoming, old = self.deferred_upgrade()
        for directory in (self.backups, self.backups / MAIN):
            with installer.BUILD['exclusive'](directory), self.assertRaises(RuntimeError):
                installer.recover_candidate(*args)
        self.running.add(MAIN)
        with self.assertRaisesRegex(ValueError, '完全退出'):
            installer.recover_candidate(*args)
        self.running.clear()
        for index, wrong in enumerate((73, 'a' * 64, old.stat(), '0' * 64)):
            changed = list(args)
            changed[index] = wrong
            with self.assertRaises(ValueError):
                installer.recover_candidate(*changed)
        with patch.dict(installer.BUILD, verify_application=Mock(side_effect=RuntimeError('signature'))):
            with self.assertRaisesRegex(RuntimeError, 'signature'):
                installer.recover_candidate(*args)
        self.assertEqual(installer.installed(MAIN), 75)
        self.assertTrue(incoming.exists() and old.exists())
        self.register.assert_not_called()

    def test_pending_upgrade_rejects_identical_copies_symlinks_and_changed_transaction(self):
        args, incoming, old = self.deferred_upgrade()
        for path in (incoming, self.main):
            other = self.root / 'elsewhere.payload'
            path.rename(other)
            for link in (True, False):
                if link:
                    path.symlink_to(other)
                else:
                    shutil.copytree(other, path)
                with self.assertRaises(ValueError):
                    installer.recover_candidate(*args)
                with self.assertRaises(ValueError):
                    installer.finalize_candidate(*args)
                if link:
                    path.unlink()
                else:
                    shutil.rmtree(path)
            other.rename(path)
        incoming.with_name('.pending').write_text('stale')
        with self.assertRaises(ValueError):
            installer.recover_candidate(*args)
        self.assertEqual(installer.installed(MAIN), 75)
        self.assertTrue(old.exists())
        self.register.assert_not_called()

    def test_failed_recovery_registration_never_publishes_failed_build_as_a_backup(self):
        args, incoming, old = self.deferred_upgrade()
        self.register.side_effect = RuntimeError('register failed')
        with self.assertRaisesRegex(RuntimeError, 'register failed'):
            installer.recover_candidate(*args)
        self.assertTrue(os.path.samestat(args[2], self.main.lstat()))
        self.assertTrue(incoming.with_name('.pending').exists())
        self.assertTrue(old.exists())

    def test_recovery_preserves_an_unexpected_file_added_during_registration(self):
        args, incoming, old = self.deferred_upgrade()
        note = incoming.with_name('notes')

        def change(path):
            self.change_registration(path)
            note.write_text('preserve')

        self.register.side_effect = change
        installer.recover_candidate(*args)
        self.assertTrue(os.path.samestat(args[2], self.main.lstat()))
        self.assertTrue(incoming.with_name('.pending').exists())
        self.assertTrue(incoming.exists() and old.exists())
        self.assertEqual(note.read_text(), 'preserve')
        self.assertIn('未清理本次失败的安装包', self.stderr.getvalue())

    def test_cleanup_failure_does_not_undo_install_and_next_upgrade_retries(self):
        self.update(MAIN, 45)
        self.update(MAIN, 46)
        old, = (self.backups / MAIN).glob('*/OpenNova.payload')
        with patch.object(installer.shutil, 'rmtree', side_effect=PermissionError('denied')):
            self.update(MAIN, 47)
        self.assertEqual(installer.installed(MAIN), 47)
        self.assertTrue(old.exists())
        self.assertIn('denied', self.stderr.getvalue())
        self.update(MAIN, 48)
        latest, = (self.backups / MAIN).glob('*/OpenNova.payload')
        self.assertEqual(installer.PREFLIGHT['metadata'](latest)[1], '47')

    def test_unverified_new_backup_protects_all_earlier_backups(self):
        self.update(MAIN, 45)
        self.update(MAIN, 46)
        archive = self.backups / MAIN
        old, = archive.glob('*/OpenNova.payload')

        def reject_backup(path, *args):
            if path.is_relative_to(archive) and path != old:
                raise RuntimeError('invalid signature')

        with patch.dict(installer.BUILD, verify_application=reject_backup):
            self.update(MAIN, 47)
        self.assertEqual(installer.installed(MAIN), 47)
        self.assertTrue(old.is_dir())
        self.assertIn('invalid signature', self.stderr.getvalue())
        self.assertEqual(len(list(archive.glob('*/OpenNova.payload'))), 2)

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
