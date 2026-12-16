"""Regression checks for the ignored native workspace artifact packaging gate."""
import importlib.util
import json
from pathlib import Path
import plistlib
import runpy
import shutil
import sys
import tempfile
import unittest


spec = importlib.util.spec_from_file_location('macos_builder', Path(__file__).parents[1] / 'build.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class EditionTests(unittest.TestCase):
    def test_trial_does_not_replace_candidate_or_internal_builds(self):
        self.addCleanup(builder.configure_output)
        paths, ids = set(), set()
        for channel in [builder.INTERNAL, builder.CANDIDATE, builder.TRIAL]:
            builder.configure_output(channel)
            info = builder.bundle_info(channel)
            paths.add(builder.APP)
            ids.add(info['CFBundleIdentifier'])
            self.assertEqual(info.get('OpenNovaNativeWindows', False), channel != builder.INTERNAL)
            if channel == builder.TRIAL:
                self.assertEqual(info['CFBundleDisplayName'], 'OpenNova 试用版')
                self.assertEqual(info['CFBundleIdentifier'], 'local.opennova.workbench-trial')
                self.assertIn('workbench-trial', builder.APP.parts)
        self.assertEqual(len(paths), 3)
        self.assertEqual(len(ids), 3)
        with self.assertRaises(ValueError):
            builder.bundle_info('typo')


class SystemArtifactTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.package = self.root / 'engine/harness/native/system/packages/darwin-arm64'
        self.package.mkdir(parents=True)
        self.manifest = {'platform': 'darwin-arm64', 'binaries': [
            {'tool': 'flock', 'kind': 'node-api', 'napi': 8, 'path': 'bin/system.node'}]}
        self.write_manifest()

    def write_manifest(self):
        (self.package / 'prebuilds.json').write_text(json.dumps(self.manifest))

    def test_missing_ignored_binary_is_a_build_error(self):
        with self.assertRaisesRegex(RuntimeError, 'native lock binary missing/invalid'):
            builder.system_artifact(self.root)

    def test_nested_binary_is_the_required_artifact(self):
        binary = self.package / 'bin/system.node'
        binary.parent.mkdir()
        binary.write_bytes(b'\xcf\xfa\xed\xfe' + bytes(28))
        self.assertEqual(builder.system_artifact(self.root), binary)

    def test_wrong_platform_cannot_satisfy_arm64_requirement(self):
        self.manifest['platform'] = 'darwin-x64'
        self.write_manifest()
        with self.assertRaisesRegex(RuntimeError, 'Unsupported macOS system prebuild'):
            builder.system_artifact(self.root)

    def test_binary_symlink_is_rejected(self):
        binary = self.package / 'bin/system.node'
        binary.parent.mkdir()
        actual = self.root / 'external.node'
        actual.write_bytes(b'\xcf\xfa\xed\xfe' + bytes(28))
        binary.symlink_to(actual)
        with self.assertRaisesRegex(RuntimeError, 'native lock binary missing/invalid'):
            builder.system_artifact(self.root)


class ComputerUseTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.receipt = self.root / 'current.json'

    def test_malformed_and_untrusted_generation(self):
        with self.assertRaisesRegex(RuntimeError, 'receipt'):
            builder.cua_application(self.root)
        for record in ({'bundle': '../bad'}, {'bundle': 'a' * 64, 'path': 'alt'}, {'bundle': 2}):
            self.receipt.write_text(json.dumps(record))
            with self.assertRaisesRegex(RuntimeError, 'Invalid Computer Use generation'):
                builder.cua_application(self.root)
        key = 'a' * 64
        self.receipt.write_text(json.dumps({'bundle': key}))
        (self.root / key).symlink_to(self.root)
        with self.assertRaisesRegex(RuntimeError, 'unsafe Computer Use application'):
            builder.cua_application(self.root)

    def test_generation_covers_contents_and_executable_bit(self):
        app = self.root / 'DSH Computer Use.app'
        app.mkdir()
        (app / 'binary').write_bytes(b'fixture')
        key = runpy.run_path(str(builder.ROOT / builder.CUA_NATIVE / 'build_app.py'))['bundle_digest'](app)
        generation = self.root / key
        generation.mkdir()
        app = app.rename(generation / app.name)
        self.receipt.write_text(json.dumps({'bundle': key}))
        self.assertEqual(builder.cua_application(self.root), app)
        (app / 'binary').chmod(0o755)
        with self.assertRaisesRegex(RuntimeError, 'digest mismatch'):
            builder.cua_application(self.root)
        (app / 'binary').chmod(0o644)
        (app / 'binary').write_bytes(b'changed')
        with self.assertRaisesRegex(RuntimeError, 'digest mismatch'):
            builder.cua_application(self.root)

    @unittest.skipUnless(sys.platform == 'darwin' and (builder.CUA_OUTPUT / builder.PRACTICE).is_dir(),
                         'Run build.py --phase computer-use first on Apple Silicon.')
    def test_real_nested_signatures_survive_parent_signing(self):
        # A small, inert code-signing fixture. No component is launched.
        outer = self.root / 'Parent.app'
        resources = outer / 'Contents/Resources'
        code = resources / 'app'
        builder.stage_computer_use(code, outer)
        native = code / builder.CUA_NATIVE / 'bin' / builder.CUA_PLATFORM
        helper = builder.cua_application(native)
        self.assertEqual({p.name for p in native.iterdir()}, {helper.parent.name, 'current.json'})
        practice = outer / 'Contents/Helpers' / builder.PRACTICE
        child = practice / 'Contents/MacOS/OpenNovaPractice'
        executable = outer / 'Contents/MacOS/Fixture'
        executable.parent.mkdir(parents=True)
        shutil.copy2(child, executable)
        (outer / 'Contents/Info.plist').write_bytes(plistlib.dumps(dict(
            CFBundleExecutable='Fixture', CFBundlePackageType='APPL', CFBundleIdentifier='local.opennova.test')))
        (resources / 'release.json').write_text(json.dumps({'computerUse': {
            'helperBundle': helper.parent.name, 'practiceBundleId': builder.PRACTICE_ID, 'signing': 'ad-hoc'}}))
        builder.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', outer])
        builder.run(['/usr/bin/codesign', '--verify', '--strict', '--deep', outer])
        self.assertEqual(builder.sha(child), builder.sha(builder.CUA_OUTPUT / builder.PRACTICE / 'Contents/MacOS/OpenNovaPractice'))
        probe = runpy.run_path(str(builder.ROOT / 'scripts/macos/smoke.py'))['computer_use_probe']
        self.assertFalse(probe(outer)['launched'])


if __name__ == '__main__':
    unittest.main()
