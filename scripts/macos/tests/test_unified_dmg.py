"""No apps, real signatures, mounted images, service calls or account data."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import subprocess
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

    @unittest.skipUnless(sys.platform == 'darwin', 'requires the macOS linker and strip')
    def test_strip_swiftpm_debug_map_before_the_nested_signer_without_changing_its_input(self):
        source = fixture(self.root / 'synthetic/main.swift', b'print("fixture")\n')
        binary = builder.CUA_OUTPUT / 'scratch/release/dsh-cua-native'
        binary.parent.mkdir(parents=True)
        subprocess.run(['/usr/bin/xcrun', 'swiftc', '-g', '-O', source, '-o', binary],
                       cwd=self.root, check=True, timeout=90)
        prefix = bytes(self.root)
        self.assertIn(prefix, binary.read_bytes())
        before = builder.sha(binary)
        called = []

        def command(args):
            if args[0] == '/usr/bin/strip':
                subprocess.run(args, check=True, timeout=30)

        def publish(path, *_args, **_kwargs):
            self.assertNotEqual(path, binary)
            self.assertTrue(builder.macho(path))
            self.assertNotIn(prefix, path.read_bytes())
            called.append(path)

        with patch.object(builder, 'run', side_effect=command), \
                patch.object(builder.runpy, 'run_path', return_value={'publish': publish}), \
                patch.object(builder, 'verify_computer_use', return_value=('mock', 'mock')), \
                contextlib.redirect_stdout(io.StringIO()):
            builder.build_computer_use()
        self.assertEqual(builder.sha(binary), before)
        self.assertEqual(len(called), 1)
        self.assertFalse(called[0].exists())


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

    def test_auditor_itself_ships_without_suppressing_a_secret_in_the_same_file(self):
        name = 'scripts/macos/unified_dmg.py'
        self.tracked.add(name)
        source = Path(dmg.__file__).read_bytes()
        path = fixture(self.code / name, source)
        dmg.audit_payload(self.app, self.tracked)
        for sample in (b'-----BEGIN PRIVATE KEY-----', b'sk-' + b'x' * 40,
                       b'ON6.fixture.ts.net.' + b'a' * 32 + b'.' + b'b' * 64):
            path.write_bytes(source + b'\n# ' + sample)
            with self.assertRaisesRegex(RuntimeError, '疑似包含凭据') as error:
                dmg.audit_payload(self.app, self.tracked)
            self.assertNotIn(sample.decode(), str(error.exception))

    def reviewed_fixture(self, data, offsets):
        # A synthetic dependency has a different packaged signature outside
        # the reviewed windows. No real package, signature or key is needed.
        source = Path('engine/siwc/node_modules/fixture/parser')
        relative = Path('app') / source
        original = fixture(self.root / source, data + b'\0' * 4500 + b'original')
        staged = fixture(self.code / source, data + b'\0' * 4500 + b'signed')
        lock = Path('engine/siwc/package-lock.json')
        lockfile = fixture(self.root / lock)
        packaged_lock = fixture(self.code / lock)
        self.tracked.add(lock.as_posix())
        proof = dmg.PemEvidence(offsets, builder.sha(original), builder.sha(staged))
        self.enterContext(patch.dict(dmg.LOCKS, {'siwc': (lock.name, builder.sha(lockfile))}))
        self.enterContext(patch.dict(dmg.REVIEWED_PEM, {relative: proof}))
        return original, staged, lockfile, packaged_lock

    def test_dependency_marker_requires_original_lock_signed_file_and_exact_location(self):
        marker = b'-----BEGIN PRIVATE KEY-----'
        prefix = b'\0' * (1024 * 1024 - 130)
        data = prefix + marker + b'\0' * 100 + marker + b'\0'
        offsets = (len(prefix), len(prefix) + len(marker) + 100)
        files = self.reviewed_fixture(data, offsets)
        original, staged, _, _ = files
        dmg.audit_payload(self.app, self.tracked)  # repeated tail and split marker
        for path in files:
            with self.subTest(path=path.name):
                previous = path.read_bytes()
                path.write_bytes(previous[:-1] + b'!')
                with self.assertRaisesRegex(RuntimeError, 'PEM 来源'):
                    dmg.audit_payload(self.app, self.tracked)
                path.write_bytes(previous)
        other = fixture(staged.parent / 'other/parser', staged.read_bytes())
        with self.assertRaisesRegex(RuntimeError, '疑似包含凭据'):
            dmg.audit_payload(self.app, self.tracked)
        other.unlink()
        relative = staged.relative_to(self.code.parent)
        previous = staged.read_bytes()
        for changed in (previous[1:], data.replace(marker, marker + b'\nsynthetic\n-----END PRIVATE KEY-----'),
                        previous + marker, previous + b' sk-' + b'a' * 40):
            staged.write_bytes(changed)
            with self.assertRaises(RuntimeError):
                dmg.audit_payload(self.app, self.tracked)
        # Even an updated signed-file pin cannot explain a different body.
        staged.write_bytes(previous.replace(marker + b'\0', marker + b'!'))
        dmg.REVIEWED_PEM[relative] = dmg.PemEvidence(offsets, builder.sha(original), builder.sha(staged))
        with self.assertRaisesRegex(RuntimeError, 'PEM 来源'):
            dmg.audit_payload(self.app, self.tracked)
        staged.unlink()
        staged.symlink_to(original)
        with self.assertRaisesRegex(RuntimeError, '来源路径'):
            dmg.audit_payload(self.app, self.tracked)

    def test_reviewed_marker_never_exempts_a_second_match_even_with_matching_file_hashes(self):
        marker = b'-----BEGIN PRIVATE KEY-----'
        invite = b'ON6.demo.ts.net.' + b'a' * 32 + b'.' + b'b' * 64
        for second in (marker, b'sk-' + b'a' * 48, invite):
            for size in (1, 1024 * 1024 - len(marker) - 2):
                with self.subTest(size=size):
                    self.reviewed_fixture(marker + b'\0' * size + second, (0,))
                    with self.assertRaisesRegex(RuntimeError, '疑似包含凭据'):
                        dmg.audit_payload(self.app, self.tracked)

    def test_native_fixture_needs_the_exact_build_record_and_whole_original(self):
        relative = Path('runtime/lib/libfixture.dylib')
        data = b'-----BEGIN EC PRIVATE KEY-----\nsynthetic\n-----END EC PRIVATE KEY-----\n'
        cellar = self.root / 'Cellar'
        original = fixture(cellar / 'sample/1.0/lib' / relative.name, data)
        staged = fixture(self.code.parent / relative, data)
        proof = dmg.PemEvidence((0,), builder.sha(original), builder.sha(staged), 'sample/1.0')
        record = dict(file=relative.as_posix(), actualBuildSource=str(original), sourceSha256=proof.original)
        manifest = self.out / 'native-build-inputs.json'
        with patch.object(dmg, 'CELLAR', cellar), patch.dict(dmg.REVIEWED_PEM, {relative: proof}):
            for records in (None, [], [record, record], [dict(record, sourceSha256='stale')],
                            [dict(record, actualBuildSource=str(staged))]):
                if records is not None:
                    fixture(manifest, json.dumps(records).encode())
                with self.assertRaisesRegex(RuntimeError, 'PEM 来源'):
                    dmg.audit_payload(self.app, self.tracked)
            fixture(manifest, json.dumps([record]).encode())
            dmg.audit_payload(self.app, self.tracked)
            original.write_bytes(data.replace(b'synthetic', b'different'))
            with self.assertRaisesRegex(RuntimeError, 'PEM 来源'):
                dmg.audit_payload(self.app, self.tracked)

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
        fixture(self.app / 'Contents/Resources/runtime' / builder.BROWSER_HOST, mode=0o700)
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
