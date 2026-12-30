"""Offline checks for the separately assembled guest edition."""
import importlib.util
from pathlib import Path
import runpy
import shutil
import tempfile
import unittest


spec = importlib.util.spec_from_file_location('friends_beta', Path(__file__).parents[1] / 'friends_beta.py')
beta = importlib.util.module_from_spec(spec)
spec.loader.exec_module(beta)


class FriendsBeta(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def test_separate_identity_without_owner_permissions(self):
        candidate = dict(channel='workbench-candidate', architecture='arm64', build='108',
                         bundleIdentifier='local.opennova.workbench-candidate', releaseDate='2026-12-30',
                         node=beta.build['NODE_VERSION'], python='3.11.15', version='26.1230.108')
        info = beta.info_for(candidate)
        self.assertEqual(info['CFBundleIdentifier'], 'local.opennova.friends-beta')
        self.assertEqual(info['CFBundleDisplayName'], 'OpenNova Beta')
        self.assertEqual(info['CFBundleVersion'], '108')
        self.assertTrue(info['OpenNovaNativeWindows'])
        self.assertNotIn('NSAppleEventsUsageDescription', info)
        self.assertNotIn('NSMicrophoneUsageDescription', info)
        for key, value in [('channel', 'workbench-trial'), ('build', '107'), ('architecture', 'x86_64'),
                           ('bundleIdentifier', beta.ID), ('python', '3.10'), ('node', '18.0.0')]:
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                beta.info_for(dict(candidate, **{key: value}))

    def test_guest_file_selection(self):
        for path in ('../tools/secrets', '/tools/x', 'deploy/spark/access.py', 'scripts/macos/install.py',
                     'services/bot/web/app.jsx', 'services/bot/credentials/access', 'services/bot/voice.local.json',
                     'tools/setup/main.py', 'services/.env', 'tools/x/private.key', 'services/test/x',
                     'extensions/browser/manifest.json', *beta.EXCLUDED):
            self.assertFalse(beta.selected(path), path)
        for path in ('extensions/browser/video-site.mjs', 'extensions/browser/video-player.mjs',
                     'services/bot/host.mjs', 'tools/spark_api.py', 'packaging/macos/runner.mjs'):
            self.assertTrue(beta.selected(path), path)

    def test_archived_transport_has_no_private_channel_or_issuer(self):
        for name in ('tools/spark_api.py', 'tools/spark_transport.py', 'services/bot/images/spark-access.mjs'):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(beta.ROOT / name, target)
        beta.guest_only(self.root)
        methods = runpy.run_path(str(self.root / 'tools/spark_transport.py'))
        with self.assertRaisesRegex(methods['SparkError'], 'spark_api_legacy_denied'):
            methods['run_ssh']('invalid', 'true')
        hosts = runpy.run_path(str(self.root / 'tools/spark_api.py'))['_ENDPOINT']
        self.assertIsNotNone(hosts.fullmatch('https://spark.example.ts.net:8443'))
        self.assertIsNone(hosts.fullmatch('https://spark.example.ts.net:9443'))
        access = (self.root / 'services/bot/images/spark-access.mjs').read_text()
        self.assertIn('export function accessProfile(', access)
        self.assertIn('spark_api_owner_required', access)
        self.assertNotIn('batchCodes', access)
        with self.assertRaisesRegex(RuntimeError, 'HTTPS'):
            beta.guest_only(self.root)

    def test_artifact_audit_rejects_secrets_and_external_links(self):
        code = self.root / 'Contents/Resources/app'
        code.mkdir(parents=True)
        for name in ('client.token', 'settings.local.json', '.env', 'auth.json', 'credentials.json', 'jobs.sqlite'):
            path = code / name
            path.touch()
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                beta.scrub_and_audit(self.root)
            path.unlink()
        (code / 'escape').symlink_to('../..' + '/../../')
        with self.assertRaisesRegex(RuntimeError, '外部链接'):
            beta.scrub_and_audit(self.root)
        (code / 'escape').unlink()
        js = code / 'compiled.js'
        js.write_text('"/Users/test-user/Documents/work/project/test"')
        self.assertEqual(beta.scrub_and_audit(self.root, scrub=True), [])
        self.assertNotIn('test-user', js.read_text())


if __name__ == '__main__':
    unittest.main()
