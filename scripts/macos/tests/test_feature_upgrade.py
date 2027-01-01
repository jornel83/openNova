"""Exercise the upgrade with a private profile, fake bundles and no live service or installer."""
import errno
import hashlib
import io
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('feature_upgrade', Path(__file__).parents[1] / 'feature_upgrade.py')
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)


@unittest.skipUnless(sys.platform == 'darwin', 'requires Darwin advisory locks')
class LaunchGateTests(unittest.TestCase):
    def test_driver_blocks_native_and_controller_without_touching_the_profile(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        profile = root / 'Library/Application Support/OpenNova Workbench Candidate'
        requests = profile / 'feature-upgrades'
        requests.mkdir(parents=True)
        # Prevent any unguarded regression from reaching authorization or Bot startup.
        config = profile / 'config'
        config.mkdir()
        driver.write(config / 'voice.local.json', {'tts': {'provider': 'invalid'}})
        native = Path(__file__).resolve().parents[3] / 'packaging/macos'
        probe = root / 'main.swift'
        probe.write_text('''import Foundation
let gate = URL(fileURLWithPath: CommandLine.arguments[1])
print(try UpgradeLaunchGate.blocked(at: gate) ? "blocked" : "allowed")
''')
        binary = root / 'probe'
        subprocess.run(['/usr/bin/xcrun', 'swiftc', '-D', 'UPGRADE_GATE_TEST', native / 'Launcher.swift',
                        native / 'ProductWindows.swift', probe, '-o', binary], check=True, timeout=90)
        def launch():
            return subprocess.check_output([binary, requests / '.launch-lock'], timeout=10, text=True).strip()

        self.assertEqual(launch(), 'allowed')
        with driver.block_launches(requests):
            self.assertEqual(launch(), 'blocked')
            for flags in ([], ['--authorize']):
                result = subprocess.run(['node', native / 'runner.mjs', '--native-windows',
                                         '--bundle-id=' + driver.BUNDLE, *flags], cwd=root,
                                        env={'HOME': str(root), 'PATH': os.environ['PATH']},
                                        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=8)
                event = json.loads(result.stdout)
                self.assertEqual(event['type'], 'error')
                self.assertIn('升级进度窗口', event['text'])
            self.assertEqual(set(profile.iterdir()), {requests, config})
            self.assertEqual(list(config.iterdir()), [config / 'voice.local.json'])
        self.assertEqual(launch(), 'allowed')  # A leftover directory is not a lock.


class FeatureUpgradeTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(suffix='.noindex'))).resolve()
        self.data = self.root / 'profile'
        self.app = self.root / 'Applications/OpenNova.app'
        self.source = self.root / '源码 项目'
        self.external = self.root / 'external'
        self.requests = self.data / 'feature-upgrades'
        self.path = self.requests / 'action-1/request.json'
        self.enterContext(patch.multiple(driver, APP=self.app, DATA=self.data, BACKUPS=self.root / 'backups'))
        self.enterContext(patch.object(driver, 'ready', return_value=True))
        self.enterContext(patch.object(driver, 'service', return_value={
            'ready': True, 'workspace': str(self.data / 'Workspace'), 'runtimeId': 'original',
            'workbenchBuild': 63, 'foregroundBusy': False}))
        self.progress = self.enterContext(patch.object(driver, 'progress_window'))
        self.progress.return_value.poll.return_value = None
        self.action = self.enterContext(patch.object(driver.Upgrade, 'installer_action', side_effect=self.install_action))
        self.enterContext(patch.object(driver, 'offline', return_value=True))
        self.owner = self.enterContext(patch.object(driver, 'live_owner', return_value={'pid': 1234}))
        self.parent_check = self.enterContext(patch.object(driver, 'check_native_parent'))
        self.quit = self.enterContext(patch.object(driver, 'quit_workbench'))
        self.reopen = self.enterContext(patch.object(driver.Upgrade, 'open_app'))
        self.live = self.enterContext(patch.object(driver, 'verify_running', wraps=driver.verify_running))
        self.http = self.enterContext(patch.object(driver.http.client, 'HTTPConnection'))
        self.http.return_value.getresponse.side_effect = self.response
        self.calls = []
        self.enterContext(patch.object(driver.Upgrade, 'run', side_effect=self.run_stage))
        for d in (self.path.parent, self.data / 'application.lock', self.data / 'bot',
                  self.data / 'Workspace', self.data / 'config', self.external, self.source / '.git'):
            d.mkdir(parents=True)
        self.path.parent.chmod(0o700)
        self.requests.chmod(0o700)
        driver.write(self.data / 'application.lock/owner.json', {'pid': 1234})
        driver.write(self.data / 'config/development-source.json', {'version': 1, 'source': str(self.source)})
        self.css = 'services/bot/web/team-board.css'
        self.file = self.source / self.css
        self.file.parent.mkdir(parents=True)
        self.file.write_text('width:240px;')
        (self.source / '.git/HEAD').write_text('test')
        (self.external / 'document').write_text('preserve')
        self.bundle(self.app, 63)
        for route, name in driver.WEB_ENTRIES.items():
            asset = self.app / 'Contents/Resources/app/output/bot/web' / name
            asset.parent.mkdir(parents=True, exist_ok=True)
            asset.write_bytes(route.encode())
        self.doc = dict(actionId='action-1', taskId='task', runId='run', reportId='report', build=63,
                        patchSha256='a' * 64, files=[dict(path=self.css, sha256=driver.digest(self.file))])
        driver.write(self.path, self.doc)
        self.jobs = self.data / 'bot/tasks/agents' / hashlib.sha256(b'task').hexdigest()
        self.jobs.mkdir(parents=True)
        driver.write(self.jobs / 'applications.json',
                     {'apply': dict(status='applied', files=self.doc['files'], patchSha256='a' * 64)})
        self.conn = sqlite3.connect(self.data / 'bot/bridge.sqlite', isolation_level=None)
        self.addCleanup(self.conn.close)
        for table in ('background_task', 'background_run', 'background_job', 'opennova_ai_edit',
                      'opennova_image_edit', 'team_report', 'team_review', 'task_video_remote', 'records',
                      'opennova_project'):
            self.conn.execute('create table ' + table + '(id text, kind text, body text)')
        self.insert('background_task', 'task', status='completed', runId='run', selfDevelopment=True,
                    mode='edit', sourceWorkspace=str(self.source),
                    candidateReview={'source': str(self.source)})
        args = dict(taskId='task', runId='run', assignmentVersion=1)
        self.insert('team_report', 'report', **args, version=1,
                    evidence={'candidateReview': dict(kind='workbench-feature', status='passed', patchSha256='a' * 64)})
        self.insert('team_review', 'review', **args, status='accepted', reportId='report', createdAt=1)
        self.insert('opennova_project', 'project', directory=str(self.external), status='active')
        self.insert('opennova_project', 'old', directory=str(self.root / 'absent'), status='archived')
        self.upgrade = driver.Upgrade(self.source, self.path)

    def response(self):
        route = self.http.return_value.request.call_args.args[1]
        stream = io.BytesIO(route.encode())
        stream.status = 200
        return stream

    def bundle(self, path, version):
        (path / 'Contents/MacOS').mkdir(parents=True)
        (path / 'Contents/Info.plist').write_bytes(plistlib.dumps(
            dict(CFBundleIdentifier=driver.BUNDLE, CFBundleVersion=str(version),
                 CFBundleShortVersionString=f'26.0109.{version}')))
        (path / 'Contents/MacOS/OpenNova').write_text(str(version))

    def insert(self, table, key, **record):
        self.conn.execute('insert into ' + table + "(id,body) values (?,?)", (key, json.dumps(dict(id=key, **record))))

    def run_stage(self, args, env=None):
        self.calls.append(args)
        if 'backup' in args:
            bot = args[args.index('--destination') + 1]
            (bot / 'payload').mkdir(parents=True)
            shutil.copyfile(self.data / 'bot/bridge.sqlite', bot / 'payload/bridge.sqlite')
            driver.write(bot / 'manifest.json', dict(version=1, originalHome=str(self.data / 'bot')))
        if 'scripts/macos/build.py' in args:
            self.bundle(self.upgrade.payload, 64)
            staged = self.upgrade.payload / 'Contents/Resources/app' / self.css
            staged.parent.mkdir(parents=True)
            shutil.copyfile(self.file, staged)
            for route, name in driver.WEB_ENTRIES.items():
                for base in (self.source, self.upgrade.payload / 'Contents/Resources/app'):
                    asset = base / 'output/bot/web' / name
                    asset.parent.mkdir(parents=True, exist_ok=True)
                    asset.write_bytes(route.encode())
        if args == [*driver.INSTALLER, '--candidate']:
            self.assertEqual(env['OPENNOVA_DEFER_ROLLBACK_PRUNE'], '1')
            self.assertEqual(env['OPENNOVA_EXPECTED_INSTALLED_BUILD'], '63')
            self.assertEqual(env['OPENNOVA_EXPECTED_PAYLOAD_SHA256'], driver.identity(self.upgrade.payload, 64))
            with patch.object(driver.os, 'getppid', return_value=os.getpid()):
                with driver.installer_backup(self.source, self.data, 'must-not-run', 64) as dest:
                    self.assertEqual(str(dest), driver.read(self.path.with_name('backup.json'))['destination'])
            self.app.rename(self.root / 'previous.payload')
            shutil.copytree(self.upgrade.payload, self.app)
            driver.service.return_value = {'ready': True, 'workspace': str(self.data / 'Workspace'),
                                           'runtimeId': 'new', 'workbenchBuild': 64, 'foregroundBusy': False}

    def install_action(self, action):
        if action == 'recover_candidate':
            self.app.rename(self.root / 'failed.payload')
            (self.root / 'previous.payload').rename(self.app)
            driver.service.return_value.update(workbenchBuild=63, runtimeId='restored')
        else:
            self.assertEqual(action, 'finalize_candidate')

    def launch_blocked(self):
        fd = os.open(self.requests / '.launch-lock', os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            driver.fcntl.flock(fd, driver.fcntl.LOCK_SH | driver.fcntl.LOCK_NB)
            return False
        except BlockingIOError:
            return True
        finally:
            os.close(fd)

    def test_launch_gate_spans_quit_backup_and_exchange_only_until_safe_relaunch(self):
        checks = []
        def command(args, env=None):
            checks.append((self.upgrade.stage, self.launch_blocked()))
            self.run_stage(args, env)
        self.quit.side_effect = lambda _: checks.append(('quit', self.launch_blocked()))
        self.reopen.side_effect = lambda: checks.append(('reopen', self.launch_blocked()))
        with patch.object(self.upgrade, 'run', side_effect=command):
            self.assertEqual(self.upgrade.start(), 0, self.upgrade.log.read_text())
        self.assertTrue({'build', 'quit', 'backup', 'install'} <= {stage for stage, _ in checks})
        self.assertTrue(all(blocked for _, blocked in checks[:-1]))
        self.assertEqual(checks[-1], ('reopen', False))
        self.assertFalse(self.launch_blocked())
        self.action.assert_called_once_with('finalize_candidate')

    def test_progress_must_be_alive_before_quitting(self):
        self.progress.return_value.poll.return_value = 1
        self.assertEqual(self.upgrade.start(), 1)
        self.progress.assert_called_once_with(self.upgrade.status)
        self.quit.assert_not_called()
        self.assertIn('进度窗口', driver.read(self.upgrade.status)['message'])
        self.assertFalse(self.launch_blocked())

    def test_target_start_timeout_rolls_back_only_this_exchange_and_verifies_original(self):
        stages = []
        def reopen():
            self.assertFalse(self.launch_blocked())
            stages.append(driver.read(self.upgrade.status)['stage'])
            if len(stages) == 1:
                raise driver.Stopped('启动超时')
        self.reopen.side_effect = reopen
        self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual(stages, ['restart', 'recovery'])
        self.action.assert_called_once_with('recover_candidate')
        self.assertEqual(self.live.call_args.args[0], 63)
        status = driver.read(self.upgrade.status)
        self.assertEqual((status['status'], status['stage'], status['recovery']), ('failed', 'restart', 'verified'))
        self.assertIn('启动超时', status['message'])
        self.assertIn('已恢复原正式版', status['message'])
        self.assertEqual(status['version'], '26.0109.64')
        self.assertTrue(self.file.exists())

    def test_unknown_replacement_is_never_quit_or_rolled_back(self):
        def change():
            (self.app / 'Contents/MacOS/OpenNova').write_bytes(b'foreign')
            raise driver.Stopped('启动超时')
        self.reopen.side_effect = change
        self.assertEqual(self.upgrade.start(), 1)
        self.quit.assert_called_once()
        self.action.assert_not_called()
        self.assertEqual(driver.read(self.upgrade.status)['recovery'], 'unverified')
        self.assertFalse(self.launch_blocked())

    def test_failed_backup_with_a_stuck_controller_recovers_the_old_runtime(self):
        def fail(*args, **kwargs):
            driver.offline.return_value = False
            driver.service.return_value.update(ready=False)
            driver.ready.return_value = False
            raise driver.Stopped('备份期间工作台数据发生变化。')
        def quit_controller(owner):
            self.assertTrue(self.launch_blocked())
            driver.offline.return_value = True
        def reopen():
            self.assertFalse(self.launch_blocked())
            driver.service.return_value.update(ready=True, runtimeId='restored')
        self.quit.side_effect = quit_controller
        self.reopen.side_effect = reopen
        with patch.object(driver, 'backup', side_effect=fail), patch.object(driver, 'live_owner', return_value={'pid': 5678}):
            self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual(self.quit.call_count, 2)
        self.quit.assert_called_with({'pid': 5678})
        self.action.assert_not_called()
        self.reopen.assert_called_once()
        self.assertEqual(driver.read(self.upgrade.status)['recovery'], 'verified')
        self.assertEqual(self.http.return_value.getresponse.call_count, len(driver.WEB_ENTRIES))

    def test_recovery_does_not_report_success_for_an_unusable_runtime(self):
        self.reopen.side_effect = lambda: driver.service.return_value.update(runtimeId='')
        with patch.object(driver, 'backup', side_effect=driver.Stopped('备份错误')):
            self.assertEqual(self.upgrade.start(), 1)
        status = driver.read(self.upgrade.status)
        self.assertEqual(status['recovery'], 'unverified')
        self.assertIn('备份错误', status['message'])
        self.assertNotIn('检查通过', status['message'])

    def test_orphan_bot_does_not_count_as_a_healthy_workbench(self):
        self.owner.side_effect = [None, {'pid': 5678}]
        self.assertEqual(self.upgrade.start(), 1)
        self.action.assert_called_once_with('recover_candidate')
        self.parent_check.assert_called_once_with({'pid': 5678})
        status = driver.read(self.upgrade.status)
        self.assertEqual(status['recovery'], 'verified')
        self.assertIn('控制器已退出', status['message'])

    def test_changed_runtime_during_asset_check_prevents_success(self):
        def change_runtime():
            driver.service.return_value = dict(driver.service.return_value, runtimeId='replaced')
            return self.response()
        self.http.return_value.getresponse.side_effect = change_runtime
        self.assertEqual(self.upgrade.start(), 1)
        self.action.assert_called_once_with('recover_candidate')
        self.assertIn('服务已变化', driver.read(self.upgrade.status)['message'])

    def test_recovery_refuses_to_stop_new_work(self):
        def busy():
            self.insert('background_job', 'new-work', status='running')
            driver.offline.return_value = False
            raise driver.Stopped('启动超时')
        self.reopen.side_effect = busy
        self.assertEqual(self.upgrade.start(), 1)
        self.quit.assert_called_once()
        self.action.assert_not_called()
        self.assertEqual(driver.read(self.upgrade.status)['recovery'], 'unverified')

    def test_cleanup_failure_does_not_revert_a_verified_install(self):
        self.action.side_effect = RuntimeError('cleanup failed')
        self.assertEqual(self.upgrade.start(), 0)
        self.assertEqual(driver.read(self.upgrade.status)['status'], 'installed')
        self.action.assert_called_once_with('finalize_candidate')

    def cli_backup(self):
        # Stub only the state tool. Exercise the same tar and SQLite code as the installer.
        run = driver.subprocess.run
        def command(args, **kwargs):
            if args[0] == 'fixture-node':
                return self.run_stage(args)
            return run(args, **kwargs)

        with patch.object(driver.subprocess, 'run', side_effect=command):
            with driver.installer_backup(self.source, self.data, 'fixture-node') as dest:
                return dest

    def test_cli_and_feature_upgrades_share_one_verified_snapshot(self):
        (self.data / 'auth').mkdir()
        (self.data / 'accounts').mkdir()
        old = self.cli_backup()
        self.assertTrue((old / 'auth.tar').is_file() and (old / 'accounts.tar').is_file())
        self.reopen.side_effect = lambda: self.assertTrue(old.exists())
        self.assertEqual(self.upgrade.start(), 0, self.upgrade.log.read_text())
        current = Path(driver.read(self.path.with_name('backup.json'))['destination'])
        self.assertFalse(old.exists())
        self.assertTrue(current.exists())
        self.assertTrue(self.cli_backup().exists())
        self.assertFalse(current.exists())

    def test_unhealthy_restart_preserves_previous_snapshot(self):
        old = self.cli_backup()
        self.reopen.side_effect = driver.Stopped('offline')
        self.assertEqual(self.upgrade.start(), 1)
        self.assertTrue(old.exists())
        self.assertEqual(driver.read(self.upgrade.status)['stage'], 'restart')

    def test_existing_app_hands_off_only_its_active_verified_snapshot(self):
        first = self.cli_backup()
        legacy = driver.BACKUPS / 'workbench-candidate-feature-12345678'
        legacy.mkdir(mode=0o700)
        driver.backup(self.source, driver.offline_projects(), legacy, self.run_stage)
        driver.write(self.path.with_name('backup.json'), {'destination': str(legacy)})
        self.upgrade.publish('install')
        self.assertIsNone(driver.feature_backup(64))
        with patch.object(driver.os, 'getppid', return_value=os.getpid()):
            self.assertEqual(driver.feature_backup(64), legacy)
        self.assertTrue(legacy.exists() and first.exists())
        self.cli_backup()
        self.assertFalse(legacy.exists() or first.exists())

    def test_failed_bot_verification_keeps_previous_and_removes_partial(self):
        old = self.cli_backup()
        def verify(args, env=None):
            if 'verify' in args:
                raise driver.Stopped('invalid database')
            self.run_stage(args, env)
        with patch.object(self.upgrade, 'run', side_effect=verify):
            self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual([path for path in driver.BACKUPS.iterdir() if path.is_dir()], [old])
        self.assertFalse(self.path.with_name('backup.json').exists())
        self.assertFalse(any('scripts/macos/install.py' in args for args in self.calls))

    def test_candidate_build_checks_backups_and_restart(self):
        self.assertEqual(self.upgrade.start(), 0, self.upgrade.log.read_text())
        self.assertEqual(driver.read(self.upgrade.status)['status'], 'installed')
        self.assertEqual(self.calls[0], ['pnpm', 'run', 'build'])
        self.assertEqual(self.calls[1][-3:], ['--candidate', '--feature-build', '64'])
        self.assertIn('scripts/macos/check_release.py', self.calls[2])
        self.assertIn('scripts/macos/smoke.py', self.calls[3])
        self.assertIn('backup', self.calls[4])
        self.assertIn('verify', self.calls[5])
        self.assertEqual(self.calls[6:], [[*driver.INSTALLER, '--candidate', '--dry-run'],
                                         [*driver.INSTALLER, '--candidate'], [*driver.INSTALLER, '--audit']])
        self.quit.assert_called_once()
        self.reopen.assert_called_once()
        self.live.assert_called_once()
        self.assertEqual(self.http.return_value.getresponse.call_count, len(driver.WEB_ENTRIES))
        dest = Path(driver.read(self.path.with_name('backup.json'))['destination'])
        index = driver.read(dest / 'projects.json')
        self.assertEqual(len(index['missingArchived']), 1)
        archives = {item['directory']: dest / item['archive'] for item in index['archives']}
        with tarfile.open(archives[str(self.source)]) as archive:
            self.assertIn('./.git/HEAD', archive.getnames())
            self.assertIn('./' + self.css, archive.getnames())
            self.assertFalse(any(name.startswith('./output') for name in archive.getnames()))
        with tarfile.open(archives[str(self.external)]) as archive:
            self.assertEqual(archive.extractfile('./document').read(), b'preserve')
        with self.assertRaises(FileExistsError):
            self.upgrade.start()

    def test_changed_source_or_unvalidated_task_fails_before_build(self):
        self.file.write_text('changed')
        self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual(self.calls, [])
        self.quit.assert_not_called()

    def test_space_shortage_blocks_before_build(self):
        with patch.dict(driver.SPACE, check_space=lambda *args, **kw: self.shortage()):
            self.assertEqual(self.upgrade.start(), 1)
        status = driver.read(self.upgrade.status)
        self.assertEqual(status['stage'], 'preflight')
        self.assertIn('还缺', status['message'])
        self.assertEqual(self.calls, [])
        self.quit.assert_not_called()

    @staticmethod
    def shortage():
        raise ValueError('磁盘空间不足，还缺 1 GiB。')

    def test_space_drops_after_build_without_quitting(self):
        def check(*args, building=False):
            self.assertEqual(set(args[-1]), {self.source, self.external, self.data / 'Workspace', self.data / 'config'})
            return '构建前通过' if building else self.shortage()
        with patch.dict(driver.SPACE, check_space=check):
            self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual(len(self.calls), 4)
        self.assertIn('还缺', driver.read(self.upgrade.status)['message'])
        self.quit.assert_not_called()

    def test_disk_fills_while_writing_tar(self):
        error = driver.subprocess.CalledProcessError(1, 'tar', stderr=b'private folder: No space left on device')
        with patch.object(driver.subprocess, 'run', side_effect=error):
            self.assertEqual(self.upgrade.start(), 1)
        status = driver.read(self.upgrade.status)
        self.assertEqual(status['stage'], 'backup')
        self.assertTrue(status['message'].startswith(driver.FULL_DISK))
        self.assertEqual(status['recovery'], 'verified')
        self.assertNotIn('private', status['message'])
        self.reopen.assert_called_once()

    def test_out_of_space_while_building(self):
        with patch.object(self.upgrade, 'run', side_effect=OSError(errno.ENOSPC, 'full')):
            self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual(driver.read(self.upgrade.status)['message'], driver.FULL_DISK)
        self.quit.assert_not_called()

    def test_old_service_after_install_never_reports_success(self):
        self.reopen.side_effect = lambda: driver.service.return_value.update(workbenchBuild=63)
        self.assertEqual(self.upgrade.start(), 1)
        status = driver.read(self.upgrade.status)
        self.assertEqual((status['status'], status['stage']), ('failed', 'restart'))
        self.assertIn('版本', status['message'])

    def test_right_build_serving_stale_assets_fails_verification(self):
        def stale():
            response = self.response()
            if self.http.return_value.request.call_args.args[1] == '/assets/workbench.js':
                response.write(b'stale')
            return response
        self.http.return_value.getresponse.side_effect = stale
        self.assertEqual(self.upgrade.start(), 1)
        self.assertIn('页面资源', driver.read(self.upgrade.status)['message'])

    def test_stale_review(self):
        self.insert('team_review', 'other', taskId='task', runId='run', reportId='report',
                    assignmentVersion=1, status='stale', createdAt=2)
        self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual(self.calls, [])

    def test_image_creation_blocks_upgrade_only_while_following_an_operation(self):
        self.conn.execute("INSERT INTO records VALUES ('rounds', 'social_image', ?)",
                          (json.dumps({'status': 'running'}),))
        with self.assertRaisesRegex(driver.Stopped, '图片创作'):
            driver.idle(self.conn)
        self.conn.execute("UPDATE records SET body=? WHERE id='rounds'",
                          (json.dumps({'status': 'ready'}),))
        driver.idle(self.conn)

    def test_music_blocks_upgrade_only_while_following_a_job(self):
        for status in ('queued', 'running', 'paused', 'succeeded', 'failed'):
            with self.subTest(status=status):
                self.conn.execute("DELETE FROM records WHERE kind='music_job'")
                self.conn.execute("INSERT INTO records VALUES ('song', 'music_job', ?)",
                                  (json.dumps({'status': status}),))
                if status in ('queued', 'running'):
                    with self.assertRaisesRegex(driver.Stopped, '音乐生成'):
                        driver.idle(self.conn)
                else:
                    driver.idle(self.conn)

    def test_exclusive_handoff_may_still_be_busy_when_process_starts(self):
        with patch.object(driver, 'service', side_effect=[{'foregroundBusy': True}, {'foregroundBusy': False}]), \
                patch.object(driver.time, 'sleep') as pause:
            self.upgrade.original = driver.identity(self.app, 63)
            self.upgrade.validate(live=True)
            pause.assert_called_once()

    def test_ordinary_or_closing_task_cannot_upgrade(self):
        for changes in ({'selfDevelopment': False}, {'closure': {'status': 'closing'}},
                        {'closure': {'status': 'closed'}}):
            self.conn.execute('update background_task set body = json_patch(body, ?)', (json.dumps(changes),))
            with self.assertRaises(driver.Stopped):
                driver.validated_projects(self.source, self.doc)
            self.conn.execute("update background_task set body=json_set(body, '$.selfDevelopment', json('true'))")

    def test_new_job_during_build_blocks_quit(self):
        def run(args, env=None):
            self.run_stage(args, env)
            if 'scripts/macos/smoke.py' in args:
                self.insert('background_job', 'another', status='running')
        with patch.object(self.upgrade, 'run', side_effect=run):
            self.assertEqual(self.upgrade.start(), 1)
        self.quit.assert_not_called()
        self.assertEqual(driver.read(self.upgrade.status)['stage'], 'quit')

    def test_no_install_after_backup_failure_and_reopen_previous(self):
        with patch.object(driver, 'archive', side_effect=OSError('full')):
            self.assertEqual(self.upgrade.start(), 1)
        self.assertFalse(any('scripts/macos/install.py' in args for args in self.calls))
        self.assertEqual(driver.read(self.upgrade.status)['stage'], 'backup')
        self.assertEqual(driver.read(self.upgrade.status)['recovery'], 'verified')
        self.assertEqual(self.live.call_args.args[0], 63)
        self.assertFalse(self.launch_blocked())
        self.reopen.assert_called_once()

    def test_wrong_receipt_or_path_is_rejected(self):
        for path in ['../outside', 'services/bot/web/build.mjs', 'services/bot/web/a/../b.css']:
            driver.write(self.path, dict(self.doc, files=[dict(path=path, sha256=None)]))
            with self.assertRaises(driver.Stopped):
                driver.request_for(self.path)
        driver.write(self.path, self.doc)
        driver.write(self.jobs / 'applications.json', {})
        self.assertEqual(self.upgrade.start(), 1)
        self.assertEqual(self.calls, [])

    def test_upgrade_request_cannot_cross_data_profiles(self):
        for name in ('beta', 'test', '', 'unknown'):
            with patch.dict(os.environ, OPENNOVA_DATA_PROFILE=name), self.assertRaisesRegex(driver.Stopped, '主数据空间'):
                driver.Upgrade(self.source, self.path)
        with patch.dict(os.environ, OPENNOVA_DATA_PROFILE='main'):
            self.assertEqual(driver.request_for(self.path), self.doc)
            for name in ('OpenNova Beta', 'OpenNova Test'):
                path = self.root / name / self.path.relative_to(self.data)
                path.parent.mkdir(parents=True)
                driver.write(path, self.doc)
                with self.assertRaisesRegex(driver.Stopped, '请求位置'):
                    driver.Upgrade(self.source, path)
                self.assertEqual(list(path.parent.iterdir()), [path])
        self.assertEqual(self.calls, [])
        self.quit.assert_not_called()
        self.reopen.assert_not_called()

    def test_pending_non_main_or_invalid_selection_prevents_upgrade(self):
        choice = self.data.parent / 'OpenNova Data Space'
        for value in (b'beta', b'test', b'', b'main\n', b'other'):
            choice.write_bytes(value)
            with self.assertRaisesRegex(driver.Stopped, '主数据空间'):
                driver.request_for(self.path)
        choice.write_bytes(b'main')
        choice.chmod(0o600)
        self.assertEqual(driver.request_for(self.path), self.doc)
        alias = choice.with_suffix('.alias')
        choice.rename(alias)
        choice.symlink_to(alias)
        with self.assertRaisesRegex(driver.Stopped, '主数据空间'):
            driver.request_for(self.path)
        choice.unlink()
        choice.write_bytes(b'beta')
        self.assertEqual(self.upgrade.start(), 1)
        self.assertIn('主数据空间', driver.read(self.upgrade.status)['message'])
        self.progress.assert_not_called()
        self.assertEqual(self.calls, [])
        self.quit.assert_not_called()
        self.reopen.assert_not_called()

    def test_pending_switch_before_quit_stops_without_installing(self):
        publish = self.upgrade.publish
        def choose(stage, *args, **kwargs):
            publish(stage, *args, **kwargs)
            if stage == 'quit' and not args and not kwargs:
                (self.data.parent / 'OpenNova Data Space').write_text('test')
        with patch.object(self.upgrade, 'publish', side_effect=choose):
            self.assertEqual(self.upgrade.start(), 1)
        self.quit.assert_not_called()
        self.reopen.assert_not_called()
        self.assertFalse(any('scripts/macos/install.py' in args for args in self.calls))
        self.assertIn('主数据空间', driver.read(self.upgrade.status)['message'])

    def test_recovery_never_stops_another_profile_after_restart(self):
        def changed():
            (self.data.parent / 'OpenNova Data Space').write_text('beta')
            raise driver.Stopped('无法核对主空间')
        self.reopen.side_effect = changed
        with patch.object(driver, 'stop_for_recovery') as stop:
            self.assertEqual(self.upgrade.start(), 1)
            stop.assert_not_called()
        self.assertEqual(self.quit.call_count, 1)
        self.reopen.assert_called_once()
        self.action.assert_not_called()
        self.assertEqual(driver.read(self.upgrade.status)['recovery'], 'unverified')

    def test_main_archive_refuses_other_profiles_and_preserves_external_projects(self):
        for name in ('OpenNova Beta', 'OpenNova Test'):
            other = self.root / name
            credentials = other / 'bot/credentials'
            credentials.mkdir(parents=True)
            link = self.root / ('alias-' + name)
            link.symlink_to(other)
            for root in (other, credentials, link / 'bot', self.root / name.lower() / 'Workspace'):
                with self.assertRaisesRegex(driver.Stopped, '其他数据空间'):
                    driver.archive_plan(self.source, [dict(directory=str(self.external), workspace=str(root))])
            with self.assertRaisesRegex(driver.Stopped, '其他数据空间'):
                driver.archive_plan(other, [])
        plan, absent = driver.archive_plan(self.source, [dict(directory=str(self.external))])
        self.assertEqual({root for root, _ in plan},
                         {self.source, self.external, self.data / 'Workspace', self.data / 'config'})
        self.assertEqual(absent, [])

    def test_concurrent_upgrade_does_not_replace_application(self):
        fd = os.open(self.requests, os.O_DIRECTORY)
        try:
            driver.fcntl.flock(fd, driver.fcntl.LOCK_EX | driver.fcntl.LOCK_NB)
            self.assertEqual(self.upgrade.start(), 1)
        finally:
            os.close(fd)
        self.assertEqual(self.calls, [])
        self.quit.assert_not_called()
        self.assertEqual(driver.read(self.upgrade.status)['status'], 'failed')

    def test_deleted_web_file_must_remain_absent(self):
        self.file.unlink()
        files = [dict(path=self.css, sha256=None)]
        driver.web_files(self.source, files)
        self.file.symlink_to(self.source / 'dangling')
        with self.assertRaises(driver.Stopped):
            driver.web_files(self.source, files)
