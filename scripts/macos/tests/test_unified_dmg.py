"""No apps, real signatures, mounted images, service calls or account data."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).parents[1] / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


builder, dmg = load('build'), load('unified_dmg')


def fixture(path, data=b'fixture', mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    path.chmod(mode)
    return path


class BuilderTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.addCleanup(builder.configure_output)
        self.enterContext(patch.object(builder, 'ROOT', self.root))
        self.enterContext(patch.object(builder, 'CUA_OUTPUT', self.root / 'fake-cua'))
        builder.configure_output(builder.CANDIDATE)

    def test_only_explicit_candidate_dmg_uses_unified_delivery(self):
        mock = Mock()
        self.enterContext(patch.object(builder.sys, 'platform', 'darwin'))
        self.enterContext(patch.object(builder, 'capture', return_value='arm64'))
        self.enterContext(patch.object(builder.runpy, 'run_path', return_value={'create': mock.create}))
        for name in ('runtime', 'assemble', 'finalize', 'disk_image'):
            self.enterContext(patch.object(builder, name, getattr(mock, name)))
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            def start(*argv):
                with patch.object(sys, 'argv', ['build.py', *argv]):
                    builder.main()

            start('--candidate')
            mock.assemble.assert_called_once_with(builder.CANDIDATE)
            mock.finalize.assert_called_once_with(builder.CANDIDATE)
            mock.create.assert_not_called()
            mock.disk_image.assert_not_called()
            mock.reset_mock()
            start('--candidate', '--phase', 'dmg')
            mock.create.assert_called_once_with()
            mock.runtime.assert_not_called()
            mock.assemble.assert_not_called()
            mock.finalize.assert_not_called()
            mock.disk_image.assert_not_called()
            with self.assertRaises(SystemExit):
                start('--trial', '--phase', 'dmg')
            with self.assertRaises(SystemExit):
                start('--candidate', '--feature-build', '999', '--phase', 'dmg')
            mock.create.assert_called_once_with()

    def test_candidate_compiles_records_and_checks_three_distinct_helpers(self):
        artifacts = {}
        flags = []

        def compiler(args, **kwargs):
            if args[0] == builder.BIN / 'node':
                for suffix in ('-test', '-beta'):
                    self.assertIn('output/bin/siwc-keychain' + suffix, args[-1])
                return
            macro = args[args.index('-D') + 1] if '-D' in args else ''
            flags.append(macro)
            service = {'': b'OpenNova.SIWC.Probe', 'FRIENDS_BETA': b'local.opennova.friends-beta.device-key',
                       'TEST_PROFILE': b'local.opennova.test.device-key'}[macro]
            path = fixture(args[-1], b'\xcf\xfa\xed\xfe' + service, mode=0o700)
            artifacts[path.relative_to(builder.CODE).as_posix()] = builder.sha(path)

        with patch.object(builder, 'run', compiler):
            builder.compile_keychains(builder.CANDIDATE)
            self.assertEqual(flags, ['', 'FRIENDS_BETA', 'TEST_PROFILE'])
            fixture(builder.CODE / 'output/build/manifest.json', json.dumps({'artifacts': artifacts}).encode())
            builder.record_artifacts(builder.CANDIDATE)
            flags.clear()
            builder.compile_keychains(builder.TRIAL)
            self.assertEqual(flags, [''])
        test = 'output/bin/siwc-keychain-test'
        with self.assertRaises(RuntimeError):
            builder.verify_keychains(builder.CODE, {k: v for k, v in artifacts.items() if k != test})
        shutil.copyfile(builder.CODE / 'output/bin/siwc-keychain', builder.CODE / test)
        artifacts[test] = builder.sha(builder.CODE / test)
        with self.assertRaises(RuntimeError):
            builder.verify_keychains(builder.CODE, artifacts)
        with (builder.CODE / test).open('ab') as stream:
            stream.write(b'different-signature')
        artifacts[test] = builder.sha(builder.CODE / test)
        with self.assertRaisesRegex(RuntimeError, '钥匙串服务不匹配'):
            builder.verify_keychains(builder.CODE, artifacts)

    def test_known_generated_paths_cleaned_without_touching_workspace_code(self):
        data = b'/Users/example/.local/share/uv/python/build'
        lib = fixture(builder.RUNTIME / 'python/lib/libpython3.11.dylib')
        path = fixture(builder.RUNTIME / 'python/settings.py', data)
        local = fixture(builder.CODE / 'services/bot/index.js', data)
        with patch.object(builder, 'capture', return_value='lib:\n' + data.decode()), \
                patch.object(builder, 'run') as command:
            builder.clean_generated_paths()
        command.assert_called_once_with(['/usr/bin/install_name_tool', '-id', '@rpath/' + lib.name, lib])
        self.assertNotIn(b'example', path.read_bytes())
        self.assertEqual(local.read_bytes(), data)


class ImageTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.out = self.root / 'staged'
        self.app = self.out / builder.STAGE
        self.code = self.app / 'Contents/Resources/app'
        self.code.mkdir(parents=True)
        for name, path in [('ROOT', self.root), ('OUT', self.out), ('APP', self.app)]:
            self.enterContext(patch.object(dmg, name, path))
        self.guide = fixture(self.root / dmg.GUIDE)
        fixture(self.code / dmg.GUIDE)
        self.tracked = {dmg.GUIDE.as_posix()}

    def test_handoff_rejects_untracked_inputs_credentials_links_and_account_paths(self):
        file = fixture(self.code / 'services/extra.txt')
        with self.assertRaisesRegex(RuntimeError, '清单'):
            dmg.audit_payload(self.app, self.tracked)
        self.tracked.add('services/extra.txt')
        dmg.audit_payload(self.app, self.tracked)
        for name in ['.env', 'auth.json', 'client.token', 'chatgpt-auth.json', 'friends-beta.json',
                     'operation.json', 'spark-api.json', 'bridge.sqlite', 'credentials.json', 'secrets.local.json']:
            path = fixture(self.code / 'output' / name)
            with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, '本地数据'):
                dmg.audit_payload(self.app, self.tracked)
            path.unlink()
        link = self.code / 'output/leak'
        link.symlink_to(self.root)
        with self.assertRaisesRegex(RuntimeError, '链接'):
            dmg.audit_payload(self.app, self.tracked)
        link.unlink()
        for value in (str(self.root / 'Accounts').encode(), b'ON6.demo.guest.ts.net.' + b'1'*32 + b'.' + b'2'*64,
                      b'-----BEGIN PRIVATE KEY-----', b'sk-' + b'a'*32):
            file.write_bytes(b' ' * (1024 * 1024 - 2) + value)
            with self.assertRaises(RuntimeError):
                dmg.audit_payload(self.app, self.tracked)

    def test_rejects_old_candidate_before_diagnosis(self):
        with patch.dict(dmg.CHECK, {'metadata': lambda *_: ({'channel': builder.CANDIDATE}, '109'),
                                    'check': Mock(side_effect=AssertionError)}):
            with self.assertRaisesRegex(RuntimeError, '统一版'):
                dmg.verify(self.app)

    def simulate(self, *, change=False):
        launcher = fixture(self.app / 'Contents/MacOS/OpenNova', mode=0o700)
        fixture(self.app / 'Contents/Resources/runtime/bin/node', mode=0o700)
        for path, _ in dmg.HELPERS.values():
            fixture(self.code / path, mode=0o700)
        steps = []
        image = None

        def run(args):
            nonlocal image
            if args[0] == '/bin/cp':
                self.assertEqual(args[-2], self.app)
                shutil.copytree(args[-2], args[-1])
            elif args[0] == '/bin/chmod':
                self.assertNotEqual(args[-1], self.app)
                for path in args[-1].rglob('*'):
                    path.chmod(0o755 if path.is_dir() or path.stat().st_mode & 0o100 else 0o644)
            elif args[0] == '/usr/bin/hdiutil':
                steps.append(args[1])
                if args[1] == 'create':
                    image = args[args.index('-srcfolder') + 1]
                    self.assertIn('.noindex', image.parent.name)
                    self.assertEqual(sorted(p.name for p in image.iterdir()), ['Applications', 'OpenNova.app', '安装说明.txt'])
                    fixture(args[-1], b'synthetic image')
                if args[1] == 'attach':
                    self.assertIn('-readonly', args)
                    mount = args[args.index('-mountpoint') + 1]
                    shutil.copytree(image, mount, symlinks=True, dirs_exist_ok=True)
                    if change:
                        (mount / 'OpenNova.app/Contents/MacOS/OpenNova').write_bytes(b'changed')
            else:
                self.assertEqual(args[0], '/usr/bin/codesign')
                steps.append(args[1])

        def verify(app):
            return '26.1231.123', builder.sha(app / 'Contents/MacOS/OpenNova'), 'signed'

        self.enterContext(patch.object(dmg, 'tracked_sources', return_value=self.tracked))
        self.enterContext(patch.object(dmg, 'run', run))
        self.enterContext(patch.object(dmg, 'verify', side_effect=verify))
        self.addCleanup(lambda: self.assertEqual(steps, ['create', '--force', 'verify', '--verify', 'attach', 'detach']))
        self.addCleanup(lambda: self.assertEqual(launcher.stat().st_mode & 0o777, 0o700))

    def test_single_verified_image_from_unchanged_payload(self):
        self.simulate()
        with contextlib.redirect_stdout(io.StringIO()):
            dmg.create()
        release = self.out / 'release'
        disk = release / 'OpenNova-26.1231.123-mac-arm64.dmg'
        self.assertEqual((release / 'SHA256SUMS.txt').read_text(), f'{dmg.sha(disk)}  {disk.name}\n')
        self.assertEqual((release / '安装说明.txt').read_bytes(), self.guide.read_bytes())
        self.assertFalse(list(self.out.rglob('*.app')))

    def test_bad_mounted_copy_detached_and_not_published(self):
        self.simulate(change=True)
        with self.assertRaisesRegex(RuntimeError, '镜像中的应用'):
            dmg.create()
        self.assertFalse((self.out / 'release').exists())

    def test_unsafe_release_directory_stops_before_mount(self):
        (self.out / 'release').symlink_to(self.root)
        with self.assertRaisesRegex(RuntimeError, '符号链接'):
            dmg.create()


if __name__ == '__main__':
    unittest.main()
