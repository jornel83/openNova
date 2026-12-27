"""Read-only capacity checks for the main workbench build, backup and install."""
import os
from pathlib import Path
import shutil
import stat


# Shared with the BSD tar invocation. Even ./output matches a complete nested
# component with bsdtar, but only for the source archive, never a user project.
ARCHIVE_EXCLUDES = ('*.app', '*.payload')
SOURCE_EXCLUDES = ('./output', './.playwright-cli', 'node_modules', '.venv', '__pycache__', '.cache', '.DS_Store')
_SOURCE_NAMES = frozenset(pattern.removeprefix('./') for pattern in SOURCE_EXCLUDES)
_ARCHIVE_SUFFIXES = tuple(pattern[1:] for pattern in ARCHIVE_EXCLUDES)
_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_MIB = 1024 ** 2


def _tree_bytes(root, *, archive=False, source=False):
    """Count logical bytes, including sparse files. Never read file contents or walk a link."""
    if root.resolve() != root:
        raise ValueError('磁盘空间预检遇到目录链接，请核对升级路径。')
    block = 512 if archive else 4096

    def scan(fd):
        total = 0
        with os.scandir(fd) as entries:
            for entry in entries:
                if archive and (entry.name.endswith(_ARCHIVE_SUFFIXES) or source and entry.name in _SOURCE_NAMES):
                    continue
                info = entry.stat(follow_symlinks=False)
                # Allow for tar headers or copied-file metadata and the Bot manifest.
                total += 1024 if archive else 512
                if stat.S_ISREG(info.st_mode):
                    total += (info.st_size + block - 1) // block * block
                elif stat.S_ISDIR(info.st_mode):
                    child = os.open(entry.name, _DIRECTORY, dir_fd=fd)
                    try:
                        total += scan(child)
                    finally:
                        os.close(child)
        return total

    fd = os.open(root, _DIRECTORY)
    try:
        return scan(fd) + (10240 if archive else 0)
    finally:
        os.close(fd)


def _volume(path):
    # The backup/staging directory may not have been created yet.
    if path.resolve() != path:
        raise ValueError('磁盘空间预检遇到目录链接，请核对升级路径。')
    while not path.exists():
        if path == path.parent:
            raise ValueError('无法定位升级磁盘，请检查目录。')
        path = path.parent
    return path.stat().st_dev, shutil.disk_usage(path).free


def _size(amount, *, available=False):
    # Round free space down and requirements/shortfalls up.
    unit, label = (1024 * _MIB, 'GiB') if amount >= 1024 * _MIB else (_MIB, 'MiB')
    hundredths = (amount * 100 + (0 if available else unit - 1)) // unit
    return f'{hundredths / 100:.2f} {label}'


def check_space(source, data, backups, app, payload, archives, *, building=False):
    """archives is the driver's deduplicated tar plan, or None for install-only."""
    volumes = {}

    def reserve(path, name, size):
        device, free = _volume(path)
        needed, remaining, labels = volumes.get(device, (0, free, []))
        volumes[device] = needed + size, min(remaining, free), [*labels, name]

    try:
        # Until the new bundle exists, use the installed one as the size proxy.
        # Count an entire incoming copy even when APFS can clone files. The
        # existing application becomes the rollback bundle by atomic exchange.
        bundle = _tree_bytes(app if building else payload)
        if building:
            reserve(payload.parent, '构建', bundle)
            temporary = Path(os.environ.get('TMPDIR') or '/tmp').resolve()
            reserve(temporary, '编译临时文件', bundle // 2)
        if archives is not None:
            size = _tree_bytes(data / 'bot')
            for folder in set(archives):
                size += _tree_bytes(folder, archive=True, source=folder == source)
            reserve(backups, '数据和项目备份', size)
        reserve(app.parent, '安装', bundle)
    except OSError as error:
        raise ValueError('无法核算升级空间，请检查项目、数据和安装目录的可用性及读取权限。') from error

    summaries = []
    for needed, free, labels in volumes.values():
        # Leave headroom for live changes, build growth and filesystem metadata.
        needed += max(16 * _MIB, needed // 8)
        summary = f'{"、".join(labels)}所在卷预计需要 {_size(needed)}（含余量），可用 {_size(free, available=True)}'
        if free < needed:
            raise ValueError(f'磁盘空间不足，{summary}，还缺 {_size(needed - free)}。请清理空间后重试。')
        summaries.append(summary + '。')
    return ''.join(summaries)
