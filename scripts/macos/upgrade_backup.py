"""Keep the last verified main-profile upgrade snapshot. Never discover backups by glob."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile


INDEX = '.workbench-candidate-upgrades.json'
PREFIX = 'workbench-candidate-data-'
# Earlier snapshots can be enrolled explicitly. A matching name alone never grants deletion.
NAME = re.compile(r'workbench-candidate-(?:(?:data|feature)-[a-z0-9_]{8}|'
                  r'[0-9]+-to-[0-9]+-[0-9]{8}-[0-9]{6}-[A-Za-z0-9]{6})')
FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def check(condition):
    if not condition:
        raise ValueError('升级备份目录或登记信息已变化')


@contextmanager
def locked(root):
    check(root.resolve() == root)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(root, FLAGS)
    try:
        info = os.fstat(fd)
        check(info.st_uid == os.getuid() and not info.st_mode & 0o022)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def load(root, data):
    path = root / INDEX
    if not os.path.lexists(path):
        return {}
    info = path.lstat()
    check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)
    record = json.loads(path.read_bytes())
    check(record['version'] == 1 and record['profile'] == str(data))
    entries = record['snapshots']
    check(isinstance(entries, dict) and all(NAME.fullmatch(k) and re.fullmatch('[a-f0-9]{64}', v)
                                          for k, v in entries.items()))
    return entries


def save(root, data, entries):
    temp = tempfile.NamedTemporaryFile('w', dir=root, delete=False)
    try:
        with temp:
            json.dump(dict(version=1, profile=str(data), snapshots=entries), temp, indent=2)
        os.replace(temp.name, root / INDEX)
    except BaseException:
        Path(temp.name).unlink(missing_ok=True)
        raise


def fingerprint(parent, name):
    """Detect additions, replacements and edits since verification, without following links."""
    check(NAME.fullmatch(name))
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077
          and info.st_dev == os.fstat(parent).st_dev)
    digest = hashlib.sha256()

    def visit(fd, item, metadata):
        check(metadata.st_dev == info.st_dev)
        digest.update(os.fsencode(item) + b'\0')
        digest.update(str((metadata.st_ino, metadata.st_mode, metadata.st_size,
                           metadata.st_mtime_ns, metadata.st_ctime_ns)).encode())
        if stat.S_ISDIR(metadata.st_mode):
            child = os.open(item, FLAGS, dir_fd=fd)
            try:
                check(os.path.samestat(metadata, os.fstat(child)))
                for key in sorted(os.listdir(child)):
                    visit(child, key, os.stat(key, dir_fd=child, follow_symlinks=False))
            finally:
                os.close(child)
            digest.update(b'\0')

    visit(parent, name, info)
    check(os.path.samestat(info, os.stat(name, dir_fd=parent, follow_symlinks=False)))
    return digest.hexdigest()


def feature_handoff(root, data, dest):
    """The installer must reuse the invoking driver's verified snapshot exactly once."""
    check(dest.parent == root and dest.resolve() == dest and NAME.fullmatch(dest.name))
    if dest.name.startswith(PREFIX):
        # The new driver holds the directory lock through restart and owns pruning.
        fd = os.open(root, FLAGS)
        try:
            check(load(root, data).get(dest.name) == fingerprint(fd, dest.name))
        finally:
            os.close(fd)
    else:
        # A pre-retention app writes a receipt but has no post-restart cleanup hook.
        # Enroll only its active snapshot for retirement on the next managed upgrade.
        check(dest.name.startswith('workbench-candidate-feature-'))
        with locked(root) as fd:
            entries = load(root, data)
            check(dest.name not in entries)
            entries[dest.name] = fingerprint(fd, dest.name)
            save(root, data, entries)


@contextmanager
def snapshot(root, data, create, notify):
    """Serialize both upgrade paths until the caller's installation checks have passed."""
    def report(message):
        try:
            notify(message)
        except OSError:
            pass  # A full log volume must not turn a healthy installation into a failure.

    with locked(root) as fd:
        entries = load(root, data)
        dest = Path(tempfile.mkdtemp(prefix=PREFIX, dir=root))
        identity = dest.lstat()
        try:
            create(dest)
            check(os.path.samestat(identity, dest.lstat()))
            current = fingerprint(fd, dest.name)
            entries[dest.name] = current
            save(root, data, entries)
        except BaseException:
            # Only the private directory just created by this process can be incomplete.
            try:
                check(os.path.samestat(identity, os.stat(dest.name, dir_fd=fd, follow_symlinks=False)))
                shutil.rmtree(dest.name, dir_fd=fd)
            except Exception as error:
                report(f'未能清理本次未完成的备份 {dest}。{error}')
            raise

        # An exception here preserves both the previous and the verified pre-upgrade snapshot.
        yield dest

        try:
            check(os.path.samestat(os.fstat(fd), root.lstat()) and load(root, data) == entries)
            if len(entries) == 1:
                return
            check(fingerprint(fd, dest.name) == current)
            for name, saved in list(entries.items()):
                if name == dest.name:
                    continue
                try:
                    if os.path.lexists(root / name):
                        check(fingerprint(fd, name) == saved and os.path.samestat(identity, dest.lstat()))
                        shutil.rmtree(name, dir_fd=fd)
                        report(f'已清理旧升级数据备份 {root / name}')
                    del entries[name]
                except Exception as error:
                    report(f'已保留无法安全清理的升级数据备份 {root / name}。{error}')
            save(root, data, entries)
        except Exception as error:
            report(f'升级成功，旧数据备份清理未完成。{error}')
