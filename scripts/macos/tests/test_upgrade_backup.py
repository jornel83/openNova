"""Exercise upgrade retention only in a private directory with inert snapshots."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('upgrade_backup', Path(__file__).parents[1] / 'upgrade_backup.py')
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class UpgradeBackupTests(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory(suffix='.noindex'))).resolve()
        self.root = base / 'backups'
        self.data = base / 'profile'
        self.data.mkdir()
        (self.data / 'live').write_text('untouched')
        self.messages = []

    def create(self, dest):
        (dest / 'state').write_text('verified')
        (dest / 'link').symlink_to(self.data, target_is_directory=True)

    def snapshot(self, create=None):
        return backup.snapshot(self.root, self.data, create or self.create, self.messages.append)

    def complete(self):
        with self.snapshot() as dest:
            return dest

    def test_only_registered_backups_rotate_after_success_without_following_links(self):
        first = self.complete()
        manual = self.root / 'workbench-candidate-data-manual01'
        self.assertRegex(manual.name, backup.NAME)
        manual.mkdir(mode=0o700)
        self.create(manual)
        with self.snapshot() as latest:
            self.assertTrue(first.is_dir())
            (self.data / 'live').write_text('edited outside the snapshots')
        self.assertEqual(set(self.root.iterdir()), {manual, latest, self.root / backup.INDEX})
        self.assertEqual(set(backup.load(self.root, self.data)), {latest.name})
        self.assertEqual((self.data / 'live').read_text(), 'edited outside the snapshots')

    def test_changed_older_backup_is_preserved(self):
        for change in ('added', 'replaced', 'symlink'):
            with self.subTest(change=change):
                old = self.complete()
                if change == 'added':
                    (old / 'extra').touch()
                else:
                    old.rename(self.data / change)
                    if change == 'replaced':
                        old.mkdir(mode=0o700)
                        self.create(old)
                    else:
                        old.symlink_to(self.data, target_is_directory=True)
                self.complete()
                self.assertTrue(old.is_dir())
                self.assertEqual((self.data / 'live').read_text(), 'untouched')

    def test_install_failure_and_changed_new_snapshot_protect_prior_backups_until_retry(self):
        first = self.complete()
        with self.assertRaisesRegex(RuntimeError, 'restart'):
            with self.snapshot() as second:
                raise RuntimeError('restart failed')
        self.assertTrue(first.is_dir() and second.is_dir())
        with self.snapshot() as third:
            (third / 'state').write_text('changed after verification')
        self.assertTrue(all(p.is_dir() for p in (first, second, third)))
        self.assertIn('清理未完成', self.messages[-1])
        latest = self.complete()
        self.assertFalse(first.exists() or second.exists())
        self.assertEqual((third / 'state').read_text(), 'changed after verification')
        self.assertTrue(latest.is_dir())

    def test_incomplete_copy_is_removed_and_lock_is_released(self):
        old = self.complete()

        def fail(dest):
            self.create(dest)
            raise OSError('copy failed')

        with self.assertRaisesRegex(OSError, 'copy failed'):
            with self.snapshot(fail):
                self.fail('cannot install after a backup failure')
        self.assertEqual(set(self.root.iterdir()), {old, self.root / backup.INDEX})
        self.assertEqual((self.data / 'live').read_text(), 'untouched')
        self.complete()
        self.assertFalse(old.exists())

    def test_concurrent_upgrade_cannot_start_another_backup(self):
        with self.snapshot() as current:
            with self.assertRaises(BlockingIOError):
                self.complete()
        self.assertEqual(set(self.root.iterdir()), {current, self.root / backup.INDEX})

    def test_full_disk_during_registration_leaves_no_orphan(self):
        first = self.complete()
        with patch.object(backup.os, 'replace', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.complete()
        self.assertEqual(set(self.root.iterdir()), {first, self.root / backup.INDEX})
        self.assertEqual(set(backup.load(self.root, self.data)), {first.name})

    def test_cleanup_log_failure_does_not_fail_the_install(self):
        previous = self.complete()
        def full_log(message):
            raise OSError('disk full')
        with backup.snapshot(self.root, self.data, self.create, full_log) as latest:
            self.assertTrue(previous.exists())
        self.assertFalse(previous.exists())
        self.assertEqual(set(backup.load(self.root, self.data)), {latest.name})

    def test_invalid_index_stops_before_creating_or_pruning(self):
        old = self.complete()
        index = self.root / backup.INDEX
        saved = json.loads(index.read_text())
        for patch in ({'profile': 'other'}, {'snapshots': {'../profile': 'a' * 64}}):
            with self.subTest(patch=patch):
                index.write_text(json.dumps({**saved, **patch}))
                with self.assertRaises(ValueError):
                    self.complete()
                self.assertEqual(set(self.root.iterdir()), {old, index})
                self.assertEqual((self.data / 'live').read_text(), 'untouched')
