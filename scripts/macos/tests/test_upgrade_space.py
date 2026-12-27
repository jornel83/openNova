"""Only disposable directories and simulated free space are used here."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('upgrade_space', Path(__file__).parents[1] / 'upgrade_space.py')
space = importlib.util.module_from_spec(spec)
spec.loader.exec_module(space)
MIB = 1024 ** 2


class UpgradeSpaceTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(suffix='.noindex'))).resolve()
        self.source = self.root / 'source'
        self.data = self.root / 'profile'
        self.backups = self.root / 'backups'
        self.app = self.root / 'Applications/OpenNova.app'
        self.payload = self.source / 'output/stage/OpenNova.payload'
        self.external = self.root / 'external'
        self.plan = [self.source, self.external, self.data / 'Workspace', self.data / 'config']
        for folder in (*self.plan, self.data / 'bot', self.app, self.payload):
            folder.mkdir(parents=True)
        self.real_volume = space._volume
        self.volume = self.enterContext(patch.object(space, '_volume', return_value=(1, 256 * MIB)))

    def check(self, *, building=False, backup=True):
        return space.check_space(self.source, self.data, self.backups, self.app, self.payload,
                                 self.plan if backup else None, building=building)

    @staticmethod
    def sparse(path, amount):
        path.parent.mkdir(exist_ok=True, parents=True)
        with path.open('wb') as f:
            f.truncate(amount * MIB)

    def test_source_archives_exclude_build_outputs_but_include_git_and_external_outputs(self):
        for pattern in space.SOURCE_EXCLUDES:
            self.sparse(self.source / 'nested' / pattern / 'cache', 50)
        self.sparse(self.source / '.git/objects/pack', 42)
        self.sparse(self.source / 'output/ignored', 500)
        self.sparse(self.external / 'output/movie.mp4', 43)
        for folder in (self.source, self.external):
            self.sparse(folder / 'one.app/asset', 500)
            self.sparse(folder / 'two.payload/asset', 500)
        self.assertEqual(space._tree_bytes(self.source, archive=True, source=True) // MIB, 42)
        self.assertEqual(space._tree_bytes(self.external, archive=True) // MIB, 43)
        original = self.check()
        self.plan.extend([self.source, self.external])
        self.assertEqual(self.check(), original)
        self.assertFalse(self.backups.exists())

    def test_same_volume_totals_all_writes_and_margin_before_quit(self):
        for folder in (self.data / 'bot', self.data / 'config', self.data / 'Workspace',
                       self.external, self.source, self.payload):
            self.sparse(folder / 'file', 40)
        # Individual writes all fit. Combined 240 MiB + 12.5% does not.
        with self.assertRaisesRegex(ValueError, '磁盘空间不足.*备份、安装.*预计需要.*可用.*还缺.*重试'):
            self.check()
        self.assertIn('安装所在卷', self.check(backup=False))

    def test_before_build_uses_current_app_and_counts_staging_and_temp_space(self):
        self.sparse(self.app / 'runtime', 96)
        self.payload.rmdir()
        with self.assertRaisesRegex(ValueError, '磁盘空间不足.*构建、编译临时文件'):
            self.check(building=True)
        self.volume.return_value = 1, 1024 * MIB
        self.assertIn('预计需要', self.check(building=True))

    def test_backup_is_charged_to_its_destination_not_source_volume(self):
        self.sparse(self.external / 'movie', 64)
        self.sparse(self.payload / 'runtime', 64)
        self.volume.side_effect = lambda path: (2 if path == self.backups else 1, 100 * MIB)
        self.assertEqual(self.check().count('所在卷'), 2)
        self.volume.side_effect = lambda path: (2, 63 * MIB) if path == self.backups else (1, 4096 * MIB)
        with self.assertRaisesRegex(ValueError, '磁盘空间不足，数据和项目备份所在卷.*还缺'):
            self.check()

    def test_no_symlink_traversal_in_data_and_no_source_exclusions_for_bot(self):
        self.sparse(self.root / 'unrelated/large', 999)
        bot = self.data / 'bot'
        (bot / 'link').symlink_to(self.root / 'unrelated', target_is_directory=True)
        (bot / 'broken').symlink_to(self.root / 'absent')
        (bot / 'loop').symlink_to(bot)
        self.check()
        self.sparse(bot / 'node_modules/package', 300)
        with self.assertRaisesRegex(ValueError, '磁盘空间不足'):
            self.check()

    def test_unreadable_roots_stop_the_upgrade_without_exposing_paths(self):
        self.plan.append(self.root / 'private-project-name')
        with self.assertRaisesRegex(ValueError, '无法核算升级空间') as caught:
            self.check()
        self.assertNotIn('private-project-name', str(caught.exception))
        self.plan[-1].symlink_to(self.external, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, '目录链接'):
            self.check()

    def test_empty_backup_destination_probes_existing_parent_without_writing(self):
        with patch.object(space.shutil, 'disk_usage') as usage:
            usage.return_value.free = 512 * MIB
            self.assertEqual(self.real_volume(self.backups / 'child'), (self.root.stat().st_dev, 512 * MIB))
            usage.assert_called_once_with(self.root)
        self.assertFalse(self.backups.exists())

    def test_destination_alias_is_not_used_for_volume_accounting(self):
        self.backups.symlink_to(self.external, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, '目录链接'):
            self.real_volume(self.backups / 'child')


if __name__ == '__main__':
    unittest.main()
