"""Preflight fixtures never execute a bundle, touch an account or request permissions."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('preflight', Path(__file__).parents[1] / 'check_release.py')
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


class PreflightTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(preflight, 'STAGING', root))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.verify = self.enterContext(patch.dict(preflight.BUILD, verify_application=lambda *args: None))
        self.probe = self.enterContext(patch.object(preflight, 'computer_use_probe'))
        self.run = self.enterContext(patch.object(subprocess, 'run'))
        self.bundle = root / 'workbench-trial' / preflight.BUILD['STAGE']
        self.launcher = self.bundle / 'Contents/MacOS/OpenNova'
        self.launcher.parent.mkdir(parents=True)
        self.launcher.write_bytes(b'inert signed fixture')
        self.resources = self.bundle / 'Contents/Resources'
        self.code = self.resources / 'app'
        for path in (self.code / 'packaging/macos/runner.mjs', self.resources / 'runtime/bin/node'):
            path.parent.mkdir(parents=True)
            path.touch()
        artifacts = {}
        for name in preflight.OUTPUTS:
            path = self.code / 'output' / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'fixture')
            artifacts['output/' + name] = preflight.BUILD['sha'](path)
        (self.code / 'output/build').mkdir()
        (self.code / 'output/build/manifest.json').write_text(json.dumps({'artifacts': artifacts}))
        (self.code / 'package.json').write_text('{"version":"0.1.0"}')
        self.info = dict(CFBundleIdentifier='local.opennova.workbench-trial', CFBundleVersion='39',
                         CFBundlePackageType='APPL', CFBundleExecutable='OpenNova', OpenNovaNativeWindows=True,
                         CFBundleShortVersionString='0.1.0', LSMinimumSystemVersion='15.0')
        self.manifest = dict(product='OpenNova', version='0.1.0', build='39', channel='workbench-trial',
                             bundleIdentifier=self.info['CFBundleIdentifier'], minimumMacOS='15.0', architecture='arm64',
                             developerID=False, notarized=False, computerUse={'signing': 'ad-hoc'})
        self.report = dict(type='diagnostic', platform='darwin', arch='arm64', port=19860, webPort=19861,
                           data='/nonexistent/opennova-preflight/Library/Application Support/OpenNova Workbench Trial',
                           files={key: {'exists': True} for key in 'node python keychain web workbench harness vad'.split()})
        self.save()

    def save(self):
        (self.bundle / 'Contents/Info.plist').write_bytes(plistlib.dumps(self.info))
        (self.resources / 'release.json').write_text(json.dumps(self.manifest))
        self.run.return_value.stdout = json.dumps(self.report)

    def unified(self):
        channel = 'workbench-candidate'
        self.bundle = shutil.copytree(self.bundle, preflight.STAGING / channel / preflight.BUILD['STAGE'])
        self.launcher = self.bundle / 'Contents/MacOS/OpenNova'
        self.resources = self.bundle / 'Contents/Resources'
        self.code = self.resources / 'app'
        self.info.update(CFBundleIdentifier='local.opennova.' + channel, CFBundleVersion='109',
                         OpenNovaReleaseDate='2026-12-30', CFBundleShortVersionString='26.1230.109')
        self.manifest.update(channel=channel, build='109', bundleIdentifier=self.info['CFBundleIdentifier'],
                             version='26.1230.109', releaseDate='2026-12-30', packageVersion='0.1.0',
                             runtimeFiles={}, dataProfiles=['main', 'beta', 'test'])
        for name in ('opennova-upgrade-progress', 'opennova-project-trash'):
            helper = self.resources / 'runtime/bin' / name
            helper.write_bytes(b'fixture')
            helper.chmod(0o755)
            self.manifest['runtimeFiles']['bin/' + name] = preflight.BUILD['sha'](helper)
        self.record = self.code / 'output/build/manifest.json'
        self.artifacts = json.loads(self.record.read_text())['artifacts']
        self.reports = []
        for space, folder, port, suffix in [('main', 'Workbench Candidate', 19760, ''),
                                             ('beta', 'Beta', 19960, '-beta'), ('test', 'Test', 20060, '-test')]:
            helper = self.code / ('output/bin/siwc-keychain' + suffix)
            helper.write_bytes(b'\xcf\xfa\xed\xfe' + preflight.BUILD['PROFILE_SERVICES'][space])
            helper.chmod(0o755)
            self.artifacts[str(helper.relative_to(self.code))] = preflight.BUILD['sha'](helper)
            self.reports.append(dict(self.report, dataProfile=space, port=port, webPort=port + 1, ttsPort=port + 2,
                                     data=self.report['data'].replace('Workbench Trial', folder),
                                     files={**self.report['files'], 'keychain': dict(exists=True, path=str(helper))}))
        self.record.write_text(json.dumps({'artifacts': self.artifacts}))
        self.save()

    def mock_diagnostics(self):
        self.run.side_effect = [subprocess.CompletedProcess([], 0, json.dumps(r)) for r in self.reports]

    def test_candidate_probes_main_by_default_and_the_two_isolated_profiles(self):
        self.unified()
        self.mock_diagnostics()
        preflight.check(self.bundle)
        base = [self.launcher, '--diagnose']
        self.assertEqual([c.args[0] for c in self.run.call_args_list],
                         [base, base + ['--data-profile=beta'], base + ['--data-profile=test']])
        for call in self.run.call_args_list:
            self.assertEqual(call.kwargs['env'], {'HOME': '/nonexistent/opennova-preflight', 'PATH': '/usr/bin:/bin'})

    def test_candidate_rejects_partial_or_inconsistent_browser_native_before_launch(self):
        self.unified()
        native = preflight.BUILD['BROWSER_HOST']
        helper = self.resources / 'runtime' / native
        helper.write_bytes(b'signed browser fixture')
        record = {'version': 1, 'extensionId': 'a' * 32, 'files': {}}
        with patch.dict(preflight.BUILD, browser_native_record=lambda _: record):
            with self.assertRaisesRegex(ValueError, '浏览器'):
                preflight.check(self.bundle)
            self.manifest['runtimeFiles'][native] = preflight.BUILD['sha'](helper)
            self.manifest['browserNative'] = {**record, 'extensionId': 'b' * 32}
            self.save()
            with self.assertRaisesRegex(ValueError, '浏览器'):
                preflight.check(self.bundle)
            self.manifest['browserNative'] = record
            self.save()
            helper.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, '浏览器'):
                preflight.check(self.bundle)
            self.probe.assert_not_called()
            self.run.assert_not_called()
            helper.write_bytes(b'signed browser fixture')
            self.mock_diagnostics()
            preflight.check(self.bundle)
            self.assertEqual(self.run.call_count, 3)

    def test_previous_candidate_with_only_the_original_helper_still_checks_main_once(self):
        self.unified()
        del self.manifest['dataProfiles']
        for space in ('beta', 'test'):
            key = 'output/bin/siwc-keychain-' + space
            del self.artifacts[key]
            (self.code / key).unlink()
        self.record.write_text(json.dumps({'artifacts': self.artifacts}))
        self.report.update(port=19760, webPort=19761, data=self.reports[0]['data'])
        self.save()
        preflight.check(self.bundle)
        self.assertEqual(self.run.call_count, 1)
        self.assertEqual(self.run.call_args.args[0], [self.launcher, '--diagnose'])

    def test_mixed_routing_fails_even_when_all_artifacts_exist(self):
        self.unified()
        main, beta, isolated = self.reports
        for report, other in [(main, beta), (beta, isolated), (isolated, main)]:
            for key in ('dataProfile', 'port', 'webPort', 'ttsPort', 'data', 'files'):
                with self.subTest(profile=report['dataProfile'], key=key), patch.dict(report, {key: other[key]}):
                    self.mock_diagnostics()
                    with self.assertRaisesRegex(ValueError, '隔离'):
                        preflight.check(self.bundle)

    def test_profile_declaration_and_helpers_checked_before_running_the_bundle(self):
        self.unified()
        for bad in [None, ['main'], ['main', 'beta', 'beta']]:
            with patch.dict(self.manifest, dataProfiles=bad):
                self.save()
                with self.assertRaisesRegex(ValueError, '数据空间清单'):
                    preflight.check(self.bundle)
        self.save()
        for suffix in ('', '-beta', '-test'):
            key = 'output/bin/siwc-keychain' + suffix
            helper = self.code / key
            helper.chmod(0o644)
            with self.assertRaisesRegex(RuntimeError, '钥匙串助手'):
                preflight.check(self.bundle)
            helper.chmod(0o755)
            self.record.write_text(json.dumps({'artifacts': {k: v for k, v in self.artifacts.items() if k != key}}))
            with self.assertRaisesRegex(RuntimeError, '钥匙串助手'):
                preflight.check(self.bundle)
            self.record.write_text(json.dumps({'artifacts': self.artifacts}))
        helper.write_bytes((self.code / 'output/bin/siwc-keychain').read_bytes())
        with self.assertRaisesRegex(RuntimeError, '钥匙串助手'):
            preflight.check(self.bundle)
        self.artifacts[key] = preflight.BUILD['sha'](helper)
        self.record.write_text(json.dumps({'artifacts': self.artifacts}))
        with self.assertRaisesRegex(RuntimeError, '钥匙串助手'):
            preflight.check(self.bundle)
        self.probe.assert_not_called()
        self.run.assert_not_called()

    def test_trial_copy_uses_isolated_diagnosis_and_never_promotes(self):
        copy = shutil.copytree(self.bundle, preflight.STAGING / 'Installed.app')
        preflight.check(copy)
        self.probe.assert_called_once_with(copy)
        self.assertEqual(self.run.call_args.args[0], [copy / 'Contents/MacOS/OpenNova', '--diagnose'])
        self.assertNotIn('NODE_OPTIONS', self.run.call_args.kwargs['env'])
        with self.assertRaisesRegex(ValueError, '本地通道.*Developer ID.*临时签名.*未公证'):
            preflight.check(copy, release=True)
        self.manifest.update(developerID=True, notarized=True, computerUse={'signing': 'developer-id'})
        self.save()
        with patch.object(sys, 'argv', ['check_release.py', str(self.bundle), '--release']), \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(preflight.main(), 1)

    def test_build_38_can_omit_new_metadata_and_ports(self):
        self.info.update(CFBundleVersion='38', CFBundleIdentifier='local.opennova.workbench-candidate')
        self.manifest.update(channel='workbench-candidate')
        for key in ('build', 'bundleIdentifier'):
            del self.manifest[key]
        self.report['data'] = self.report['data'].replace('Trial', 'Candidate')
        del self.report['port'], self.report['webPort']
        self.save()
        preflight.check(shutil.copytree(self.bundle, preflight.STAGING / 'workbench-candidate' / preflight.BUILD['STAGE']))

    def test_reject_foreign_copy_or_invalid_signatures_before_diagnosis(self):
        copy = shutil.copytree(self.bundle, preflight.STAGING / 'Untrusted.app')
        (copy / 'Contents/MacOS/OpenNova').write_bytes(b'different')
        with self.assertRaisesRegex(ValueError, '拒绝执行'):
            preflight.check(copy)
        self.verify['verify_application'] = unittest.mock.Mock(side_effect=subprocess.CalledProcessError(1, 'codesign'))
        with self.assertRaises(subprocess.CalledProcessError):
            preflight.check(self.bundle)
        self.probe.assert_not_called()
        self.run.assert_not_called()

    def test_old_app_staging_cannot_replace_trusted_payload(self):
        legacy = self.bundle.parent.parent / 'stage/OpenNova.app'
        legacy.parent.mkdir()
        self.bundle.rename(legacy)
        with self.assertRaisesRegex(ValueError, '拒绝执行'):
            preflight.check(legacy)
        self.run.assert_not_called()

    def test_reject_redirected_runtime_before_diagnosis(self):
        node = self.resources / 'runtime/bin/node'
        node.unlink()
        node.symlink_to(self.launcher)
        with self.assertRaisesRegex(ValueError, '资源路径'):
            preflight.check(self.bundle)
        self.run.assert_not_called()

    def test_reject_wrong_metadata_missing_web_and_invalid_nested_app(self):
        self.manifest['build'] = '38'
        self.save()
        with self.assertRaisesRegex(ValueError, 'build'):
            preflight.check(self.bundle)
        self.manifest['build'] = '39'
        self.save()
        self.probe.side_effect = RuntimeError('missing helper')
        with self.assertRaisesRegex(RuntimeError, 'missing helper'):
            preflight.check(self.bundle)
        (self.code / 'output/bot/web/workbench.html').unlink()
        with self.assertRaisesRegex(ValueError, 'workbench.html'):
            preflight.check(self.bundle)
        self.run.assert_not_called()

    def test_reject_production_data_or_candidate_port_in_trial(self):
        for key, value in [('data', '/Library/Application Support/OpenNova'), ('port', 19760), ('webPort', 19761)]:
            with self.subTest(key=key), patch.dict(self.report, {key: value}):
                self.save()
                with self.assertRaisesRegex(ValueError, '隔离'):
                    preflight.check(self.bundle)
