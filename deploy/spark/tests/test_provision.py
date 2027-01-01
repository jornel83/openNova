"""Exercise the packaged host preflight without a model, user profile, network or Docker."""
from contextlib import closing, redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import runpy
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import install_host
import provision
import store


class HostPackage(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.app = self.home / 'next'
        files = provision.bundle()
        self.assertIn('access.py', files)
        self.assertIn('resident.py', files)
        self.assertEqual({k for k in files if k.startswith('video/')},
                         {'video/veda_worker.py', 'video/veda_workflow.json'})
        for key, content in files.items():
            path = self.app / key
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text(content)
        self.image = runpy.run_path(str(self.app / 'video/veda_worker.py'))['IMAGE']
        graph = json.loads(files['video/veda_workflow.json'])
        base = self.home / 'h3-veda'
        (self.home / 'h3-deploy').mkdir()
        for node, kind in [('dit', 'diffusion_models'), ('clip', 'text_encoders'), ('lora', 'loras'),
                           ('video_vae', 'vae'), ('audio_vae', 'vae'), ('veda', 'veda')]:
            name, = [v for v in graph[node]['inputs'].values()
                     if isinstance(v, str) and v.endswith('.safetensors')]
            weight = base / 'data/models' / kind / name
            weight.parent.mkdir(exist_ok=True, parents=True)
            weight.write_bytes(b'fixture')
        self.predictor = weight
        self.profile = base / 'control-t6-s90-20261122a'
        self.profile.mkdir()
        for name in ('short_resources.py', 'veda_runtime_binding.py'):
            (self.profile / name).touch()

    def test_pre_access_snapshot_keeps_old_receipts_and_pairing_private(self):
        data = self.home / 'data'
        data.mkdir()
        auth = data / 'auth.json'
        auth.write_bytes(b'{"instanceId":"fixture"}')
        path = data / 'jobs.sqlite3'
        with closing(sqlite3.connect(path)) as db:
            db.executescript(store.SCHEMA.split('CREATE TABLE IF NOT EXISTS guest_members')[0])
            db.execute("INSERT INTO jobs(owner,id,internal,fingerprint,receipt,status) "
                       "VALUES('owner','task','internal','hash','saved','running')")
            db.commit()
        with self.assertRaisesRegex(RuntimeError, 'progress'):
            install_host.snapshot_before_access(data)
        with closing(sqlite3.connect(path)) as db:
            db.execute("UPDATE jobs SET status='succeeded'")
            db.commit()
        with redirect_stdout(io.StringIO()):
            snapshot = install_host.snapshot_before_access(data)
        self.assertEqual((snapshot / auth.name).read_bytes(), auth.read_bytes())
        for item in (snapshot, snapshot / path.name, snapshot / auth.name):
            self.assertFalse(item.stat().st_mode & 0o077)
        store.initialize(data)
        self.assertIsNone(install_host.snapshot_before_access(data))
        with closing(sqlite3.connect(snapshot / path.name)) as db:
            self.assertEqual(db.execute('SELECT receipt FROM jobs').fetchall(), [('saved',)])
            self.assertFalse(db.execute("SELECT name FROM sqlite_master WHERE name LIKE 'guest_%'").fetchall())

    def test_only_inspects_the_pinned_image(self):
        with patch.object(install_host, 'run', return_value=self.image + '\n') as run:
            install_host.preflight_veda(self.app, self.home)
            run.assert_called_once_with('docker', 'image', 'inspect', '--format', '{{.Id}}', self.image)

    def test_missing_host_resources_fail_before_service_replacement(self):
        with patch.object(install_host, 'run', return_value='different'), self.assertRaisesRegex(RuntimeError, 'container'):
            install_host.preflight_veda(self.app, self.home)
        with patch.object(install_host, 'run', return_value=self.image):
            (self.profile / 'short_resources.py').unlink()
            with self.assertRaisesRegex(RuntimeError, 'deployment'):
                install_host.preflight_veda(self.app, self.home)
            self.predictor.write_bytes(b'')
            with self.assertRaisesRegex(RuntimeError, 'weights'):
                install_host.preflight_veda(self.app, self.home)

    def music_fixture(self):
        root = self.home / 'ace-music-v1-flash'
        for directory in ('tools', 'models', 'manifests', 'jobs', 'cache'):
            (root / directory).mkdir(parents=True)
        release = runpy.run_path(str(self.app / 'music.py'))
        (root / 'manifests/image.id').write_text(release['IMAGE'])
        for file, field in [('runner_v2.py', 'RUNNER_SHA'), ('studio_entry.py', 'ENTRY_SHA')]:
            launcher = root / 'tools' / file
            launcher.write_text('# fake ' + file)
            release[field] = hashlib.sha256(launcher.read_bytes()).hexdigest()
        verified = {}
        for i in range(21):
            weight = root / 'models' / str(i)
            weight.write_bytes(b'fixture')
            verified[weight.name] = [weight.stat().st_size, weight.stat().st_mtime_ns]
        (root / 'manifests/verified.json').write_text(json.dumps(verified))
        return root, release

    def test_music_preflight_does_not_start_either_stage(self):
        root, release = self.music_fixture()
        with patch.object(install_host.runpy, 'run_path', return_value=release), \
                patch.object(install_host, 'run', return_value=release['IMAGE']) as run:
            install_host.preflight_music(self.app, self.home)
            self.assertEqual([c.args[0] for c in run.call_args_list], ['docker', 'python3'])
            self.assertEqual(run.call_args_list[0].args[1:3], ('image', 'inspect'))
            self.assertNotIn('song', run.call_args_list[1].args)
            self.assertFalse(list((root / 'jobs').iterdir()))

    def test_music_preflight_detects_cleanup_image_weights_and_launcher_changes(self):
        root, release = self.music_fixture()
        with patch.object(install_host.runpy, 'run_path', return_value=release), \
                patch.object(install_host, 'run', return_value=release['IMAGE']):
            for path, error in [('hold', 'cleanup'), ('tools/runner_v2.py', 'launcher'),
                                ('tools/studio_entry.py', 'launcher'), ('manifests/image.id', 'image'),
                                ('models/4', 'weights')]:
                file = root / path
                old = file.read_bytes() if file.is_file() else None
                file.write_bytes(b'changed')
                with self.subTest(file=path), self.assertRaisesRegex(RuntimeError, error):
                    install_host.preflight_music(self.app, self.home)
                if old is None:
                    file.unlink()
                else:
                    file.write_bytes(old)

    def test_private_probe_accepts_old_host_but_upgrade_requires_both_models(self):
        config = dict(endpoint='https://unit.test.ts.net:9443', token='a'*64, instanceId='b'*32, userId='owner')
        info = dict(version=1, instanceId=config['instanceId'], userId='owner', models=['minimax-h3-image'])

        def probe(require_video, require_music=False):
            with patch.object(provision.http.client, 'HTTPSConnection') as conn, redirect_stdout(io.StringIO()) as log:
                conn.return_value.getresponse.side_effect = [
                    Mock(status=401), Mock(status=200, read=lambda size: json.dumps(info)),
                    Mock(status=200, read=lambda size: '{"availableKiB":123}')]
                provision.probe(config, require_veda=require_video, require_music=require_music)
                self.assertTrue(all(c.args[0] == 'GET' for c in conn.return_value.request.call_args_list))
                self.assertNotIn(config['token'], log.getvalue())
        probe(False)
        with self.assertRaisesRegex(RuntimeError, 'Veda is missing'):
            probe(True)
        info['models'].append('minimax-h3-veda')
        info['vedaMemoryGiB'] = 81
        with self.assertRaisesRegex(RuntimeError, 'memory policy'):
            probe(True)
        info['vedaMemoryGiB'] = 64
        probe(True)
        with self.assertRaisesRegex(RuntimeError, 'ACE Music is missing'):
            probe(True, True)
        info['models'].append('ace-music-v1-flash')
        probe(True, True)


if __name__ == '__main__':
    unittest.main()
