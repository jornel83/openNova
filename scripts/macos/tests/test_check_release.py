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
