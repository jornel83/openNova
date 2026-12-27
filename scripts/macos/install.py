#!/usr/bin/env python3
"""Install one local OpenNova channel or check the main installation without writing."""
import argparse
from contextlib import ExitStack
import ctypes
from datetime import datetime
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

PREFLIGHT = runpy.run_path(str(Path(__file__).with_name('check_release.py')))
BUILD = PREFLIGHT['BUILD']
CANDIDATE, TRIAL = BUILD['CANDIDATE'], BUILD['TRIAL']
STAGING = PREFLIGHT['STAGING']
SUPPORT = Path.home() / 'Library/Application Support'
BACKUPS = SUPPORT / 'OpenNova Upgrades.noindex'
TARGETS = {
    CANDIDATE: Path('/Applications/OpenNova.app'),
    TRIAL: Path.home() / 'Applications/OpenNova 试用版.app',
}
REGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
ROLLBACK_NAME = re.compile(r'[0-9]{8}-[0-9]{6}-([0-9]+)-[a-z0-9_]{8}')
require = PREFLIGHT['require']


def workspace(*channels):
    """Ask Launch Services for these identifiers only, without opening any bundle."""
    query = r'''
import AppKit
var apps = [String: [String]](), running = [String]()
for channel in CommandLine.arguments.dropFirst() {
    let id = "local.opennova." + channel
    apps[channel] = NSWorkspace.shared.urlsForApplications(withBundleIdentifier: id).map { $0.path }
    if !NSRunningApplication.runningApplications(withBundleIdentifier: id).isEmpty { running.append(channel) }
}
let result: [String: Any] = ["apps": apps, "running": running]
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
'''
    channels = channels or (*TARGETS, BUILD['INTERNAL'])
    output = subprocess.check_output(['/usr/bin/swift', '-e', query, *channels], timeout=45)
    result = json.loads(output)
    return {key: set(map(Path, paths)) for key, paths in result['apps'].items()}, set(result['running'])


def indexed_apps(identifiers):
    # Spotlight can still offer an old build from Documents even when it is
    # not an active Launch Services handler. Only query our own identifiers.
    query = ' || '.join(f'kMDItemCFBundleIdentifier == "{name}"' for name in sorted(identifiers))
    output = subprocess.check_output(['/usr/bin/mdfind', '-0', query], timeout=15)
    return {Path(os.fsdecode(p)) for p in output.split(b'\0') if p.endswith(b'.app')}


def matches_identifier(bundle, identifiers):
    try:
        info = plistlib.loads((bundle / 'Contents/Info.plist').read_bytes())
    except (OSError, ValueError, plistlib.InvalidFileException):
        return False
    identifier = info.get('CFBundleIdentifier') if isinstance(info, dict) else None
    return isinstance(identifier, str) and identifier in identifiers


def extra_copies(registered):
    # Include new Finder copies before Launch Services has indexed them.
    paths = {p for channel, group in registered.items() for p in group
             if p != TARGETS.get(channel) and p.exists()}
    identifiers = {'local.opennova.' + channel for channel in registered}
    targets = {path for channel, path in TARGETS.items() if channel in registered}
    paths.update(p for p in indexed_apps(identifiers) if p not in targets and p.exists())
    # A second main app can also be in ~/Applications, even at another channel's path.
    for directory in {target.parent for target in TARGETS.values()}:
        for bundle in directory.glob('*.app'):
            if bundle not in targets and bundle not in paths and matches_identifier(bundle, identifiers):
                paths.add(bundle)
    # Installation blocks every legacy bundle. A scoped audit matches by identity.
    all_channels = TARGETS.keys() <= registered.keys()
    for directory in (STAGING, STAGING / CANDIDATE, STAGING / TRIAL):
        legacy = directory / 'stage/OpenNova.app'
        if legacy.exists() and (all_channels or matches_identifier(legacy, identifiers)):
            paths.add(legacy)
    return sorted(paths)


def checked_workspace(*channels):
    registered, running = workspace(*channels)
    extras = extra_copies(registered)
    if extras:
        raise ValueError('发现额外的 OpenNova 副本。请先核对，未自动移除。\n' + '\n'.join(map(str, extras)))
    return registered, running


def inventory():
    for channel in TARGETS:
        installed(channel)  # Detect even an unregistered trial placed in the main slot.
    return checked_workspace()


def installed(channel):
    target = TARGETS[channel]
    require(target.resolve() == target, f'安装位置不能经过符号链接 {target}')
    if not target.exists():
        return None
    try:
        return int(PREFLIGHT['metadata'](target, channel)[1])
    except (OSError, KeyError, TypeError, ValueError, plistlib.InvalidFileException) as error:
        raise ValueError(f'无法确认安装位置的应用身份 {target}。{error}') from error


def audit():
    target = TARGETS[CANDIDATE]
    build = installed(CANDIDATE)
    require(build is not None, f'缺少 {target}')
    registered, running = checked_workspace(CANDIDATE)
    require(target in registered[CANDIDATE], f'尚未注册 {target}')
    state = '运行中' if CANDIDATE in running else '已安装'
    print(f'正式版 {target} · Build {build} · {state}')


def require_idle(channel, running, *, retry_launch=False):
    target = TARGETS[channel]
    message = f'请完全退出 {target.name}，等待后台服务停止后再升级'
    lock = SUPPORT / PREFLIGHT['CHANNELS'][channel][0] / 'application.lock'
    if lock.exists() or lock.is_symlink():
        owner = lock / 'owner.json'
        require(owner.resolve() == owner and owner.is_file(), f'请检查应用锁 {lock}')
        pid = json.loads(owner.read_text())['pid']
        require(type(pid) is int and 1 < pid <= 2**31 - 1, f'请检查应用锁 {lock}')
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            pass  # Leave stale lock recovery to runner.mjs.
        else:
            raise ValueError(message)
    commands = subprocess.check_output(['/bin/ps', '-axww', '-o', 'comm='], text=True).splitlines()
    if channel in running or any(cmd.startswith(str(target) + '/Contents/') for cmd in commands):
        require(retry_launch, message)
        # A redirected Dock click may appear briefly before main() returns.
        # Recheck all idle conditions once. A live application lock always fails.
        time.sleep(0.5)
        require_idle(channel, workspace(channel)[1])


def publish(source, target, replace):
    # Darwin <sys/stdio.h>. Both paths must be on the same volume. At no
    # point does an old installation disappear or get a second .app name.
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    swap, exclusive = 0x02, 0x04
    if rename(os.fsencode(source), os.fsencode(target), swap if replace else exclusive):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(target))


def register(target, remove=False):
    subprocess.run([REGISTER, '-u' if remove else '-f', target], check=True, timeout=30)


def register_and_check(channel):
    target = TARGETS[channel]
    register(target)
    for attempt in range(3):
        if attempt:
            time.sleep(0.5)
        if target in inventory()[0][channel]:
            return
    raise RuntimeError(f'未能确认应用注册 {target}')


def rollback(channel, incoming, staged, previous):
    target = TARGETS[channel]
    require_idle(channel, workspace()[1])
    require(os.path.samestat(staged, target.lstat()), '安装位置已被其他程序替换')
    if previous is not None:
        require(os.path.samestat(previous, incoming.lstat()), '备份位置已变化')
        publish(incoming, target, True)
        register(target)
    else:
        try:
            register(target, remove=True)
        finally:
            publish(target, incoming, False)


def fingerprint(bundle):
    return BUILD['sha'](bundle / 'Contents/MacOS/OpenNova')


def write_source_hint(config_fd, root):
    name = 'development-source.json'
    try:
        info = os.stat(name, dir_fd=config_fd, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and info.st_nlink == 1 and info.st_size <= 65536, '保留现有源码配置')
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=config_fd), 'rb') as stream:
            old = json.load(stream)
        require(isinstance(old, dict) and old.keys() == {'version', 'source'} and old['version'] == 1
                and isinstance(old['source'], str) and Path(old['source']).is_absolute(), '保留未知的源码配置')
        if old['source'] == str(root) and stat.S_IMODE(info.st_mode) == 0o600:
            return

    temp = f'.development-source-{secrets.token_hex(12)}'
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=config_fd)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump({'version': 1, 'source': str(root)}, stream, ensure_ascii=False)
        os.replace(temp, name, src_dir_fd=config_fd, dst_dir_fd=config_fd)
    except BaseException:
        os.unlink(temp, dir_fd=config_fd)
        raise


def remember_development_source(channel):
    """Keep the installing checkout local to this Mac, outside the signed bundle."""
    if channel != CANDIDATE:
        return
    try:
        root = BUILD['ROOT'].resolve(strict=True)
        git = root / '.git'
        if git.is_symlink() or not (git.is_file() or git.is_dir()):
            return
        for path in (root / 'package.json', root / 'pnpm-lock.yaml', root / 'services/bot/web/workbench.jsx'):
            if path.resolve() != path or not path.is_file():
                return
        package = json.loads((root / 'package.json').read_bytes())
        if not isinstance(package, dict) or package.get('name') != 'opennova':
            return
        require(SUPPORT.resolve() == SUPPORT, '用户配置路径异常')
        with ExitStack() as stack:
            flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
            parent = os.open(SUPPORT, flags)
            stack.callback(os.close, parent)
            for part in (PREFLIGHT['CHANNELS'][channel][0], 'config'):
                try:
                    os.mkdir(part, mode=0o700, dir_fd=parent)
                except FileExistsError:
                    pass
                parent = os.open(part, flags, dir_fd=parent)
                stack.callback(os.close, parent)
            write_source_hint(parent, root)
    except (OSError, ValueError, RuntimeError) as error:
        print(f'未登记自主开发源码目录，可在软件开发场景手动选择。{error}', file=sys.stderr)


def prune_main_backups(incoming, previous):
    """Called under the installer locks, only after registration has succeeded."""
    keep = incoming.parent
    archive = BACKUPS / CANDIDATE
    require(keep.parent == archive and incoming.resolve() == incoming
            and os.path.samestat(previous, incoming.lstat()), '本次回滚包位置已变化')
    PREFLIGHT['metadata'](incoming, CANDIDATE)
    BUILD['verify_application'](incoming, 'local.opennova.' + CANDIDATE, 'OpenNova')
    (keep / '.pending').unlink()

    # The exchange identifies the previous installation, even for a rebuild
    # with the same version or a system clock that has moved backwards.
    for folder in archive.iterdir():
        match = ROLLBACK_NAME.fullmatch(folder.name)
        if folder == keep or not match or folder.is_symlink() or not folder.is_dir():
            continue
        payload = folder / incoming.name
        try:
            # Preserve interrupted transactions, manual archives and extra files.
            fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if os.listdir(fd) != [incoming.name] or payload.resolve() != payload:
                    continue
                identity = payload.lstat()
                _, build = PREFLIGHT['metadata'](payload, CANDIDATE)
                if build != match[1]:
                    continue
                BUILD['verify_application'](payload, 'local.opennova.' + CANDIDATE, 'OpenNova')
                require(os.path.samestat(identity, os.stat(incoming.name, dir_fd=fd, follow_symlinks=False))
                        and os.path.samestat(previous, incoming.lstat()), '回滚包已变化')
                shutil.rmtree(incoming.name, dir_fd=fd)
            finally:
                os.close(fd)
            folder.rmdir()
            print(f'已清理旧回滚包 {folder}')
        except Exception as error:
            print(f'旧回滚包未能清理，请核对 {folder}。{error}', file=sys.stderr)


def pending_candidate(previous_build, previous_hash, previous_stat, target_hash):
    """Match only this driver's unconfirmed exchange, even if another copy has the same build."""
    target, archive = TARGETS[CANDIDATE], BACKUPS / CANDIDATE
    require(archive.resolve() == archive and installed(CANDIDATE) == previous_build + 1,
            '正式版或程序备份目录已变化')
    staged = target.lstat()
    matches = []
    for folder in archive.iterdir():
        match = ROLLBACK_NAME.fullmatch(folder.name)
        if not match or match[1] != str(previous_build) or not stat.S_ISDIR(folder.lstat().st_mode):
            continue
        incoming = folder / BUILD['STAGE'].name
        if os.path.lexists(incoming) and os.path.samestat(previous_stat, incoming.lstat()):
            matches.append(incoming)
    require(len(matches) == 1, '未找到本次替换前的正式版程序')
    incoming, = matches
    marker = incoming.parent / '.pending'
    require(set(incoming.parent.iterdir()) == {marker, incoming} and marker.resolve() == marker
            and marker.is_file() and marker.stat().st_size <= 128
            and marker.read_text() == f'{staged.st_dev} {staged.st_ino}'
            and PREFLIGHT['metadata'](incoming, CANDIDATE)[1] == str(previous_build),
            '待验证的升级记录与当前安装不匹配')
    for bundle, expected in ((incoming, previous_hash), (target, target_hash)):
        launcher = bundle / 'Contents/MacOS/OpenNova'
        require(launcher.resolve() == launcher and launcher.is_file() and fingerprint(bundle) == expected,
                '升级程序已变化')
        BUILD['verify_application'](bundle, 'local.opennova.' + CANDIDATE, 'OpenNova')
    require(os.path.samestat(staged, target.lstat()) and os.path.samestat(previous_stat, incoming.lstat()),
            '验证期间程序已被替换')
    return incoming, staged


def finalize_candidate(previous_build, previous_hash, previous_stat, target_hash):
    """Only the driver that verified the live service may commit deferred retention."""
    # The new controller holds a shared channel lock. BACKUPS serializes all installers.
    with BUILD['exclusive'](BACKUPS):
        incoming, _ = pending_candidate(previous_build, previous_hash, previous_stat, target_hash)
        prune_main_backups(incoming, previous_stat)


def recover_candidate(previous_build, previous_hash, previous_stat, target_hash):
    """Reverse a failed candidate restart without restoring profile or project data."""
    target = TARGETS[CANDIDATE]
    with BUILD['exclusive'](BACKUPS), BUILD['exclusive'](BACKUPS / CANDIDATE):
        incoming, staged = pending_candidate(previous_build, previous_hash, previous_stat, target_hash)
        require_idle(CANDIDATE, inventory()[1], retry_launch=True)
        require(os.path.samestat(staged, target.lstat()) and os.path.samestat(previous_stat, incoming.lstat())
                and fingerprint(target) == target_hash and fingerprint(incoming) == previous_hash,
                '回退前程序已被替换')
        publish(incoming, target, True)
        require(os.path.samestat(previous_stat, target.lstat()) and installed(CANDIDATE) == previous_build
                and fingerprint(target) == previous_hash, '回退后程序与原版本不匹配')
        BUILD['verify_application'](target, 'local.opennova.' + CANDIDATE, 'OpenNova')
        register_and_check(CANDIDATE)
        # Never present the failed build as a usable backup. If cleanup is interrupted,
        # the .pending marker keeps this transaction outside normal retention.
        try:
            fd = os.open(incoming.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                require(incoming.resolve() == incoming and os.path.samestat(staged, incoming.lstat())
                        and fingerprint(incoming) == target_hash, '待清理的失败程序已变化')
                BUILD['verify_application'](incoming, 'local.opennova.' + CANDIDATE, 'OpenNova')
                require(set(os.listdir(fd)) == {incoming.name, '.pending'}
                        and os.path.samestat(staged, os.stat(incoming.name, dir_fd=fd, follow_symlinks=False)),
                        '待清理的安装目录已变化')
                shutil.rmtree(incoming.name, dir_fd=fd)
                os.unlink('.pending', dir_fd=fd)
            finally:
                os.close(fd)
            incoming.parent.rmdir()
        except Exception as error:
            print(f'已恢复程序，未清理本次失败的安装包 {incoming}。{error}', file=sys.stderr)


def candidate_backup(profile, payload, feature_build):
    driver = runpy.run_path(str(Path(__file__).with_name('feature_upgrade.py')))
    return driver['installer_backup'](BUILD['ROOT'], profile, payload / 'Contents/Resources/runtime/bin/node',
                                      feature_build)


def candidate_space(profile, payload, needs_snapshot):
    """Also run on dry runs. The in-app driver already allocated its snapshot."""
    driver = runpy.run_path(str(Path(__file__).with_name('feature_upgrade.py')))
    projects = None
    if needs_snapshot and (profile / 'bot/bridge.sqlite').is_file():
        require(profile == driver['DATA'] and (profile / 'bot/bridge.sqlite').resolve() == profile / 'bot/bridge.sqlite',
                '正式版数据目录异常。')
        projects = driver['offline_projects']()
    print(driver['preflight_space'](BUILD['ROOT'], payload, projects), flush=True)


def install(channel, dry_run=False):
    target = TARGETS[channel]
    source = STAGING / channel / BUILD['STAGE']
    require(source.is_dir() and source.resolve() == source, f'请先完成当前通道的打包 {source}')
    version = int(PREFLIGHT['metadata'](source, channel)[1])
    current = installed(channel)
    require(current is None or current <= version, f'禁止从 Build {current} 降级到 Build {version}')
    registered, running = inventory()
    PREFLIGHT['check'](source)
    signature = fingerprint(source)
    expected = os.environ.get('OPENNOVA_EXPECTED_PAYLOAD_SHA256')
    if expected:
        require(channel == CANDIDATE and signature == expected
                and str(current) == os.environ.get('OPENNOVA_EXPECTED_INSTALLED_BUILD'),
                '预检后版本或构建产物发生变化')
    previous = None
    if current is not None:
        BUILD['verify_application'](target, 'local.opennova.' + channel, 'OpenNova')
        previous = target.stat()
        # The signed Mach-O includes the seal of the resources, unlike the build number.
        if signature == fingerprint(target):
            if not dry_run and target not in registered[channel]:
                register_and_check(channel)
            if not dry_run:
                remember_development_source(channel)
            print(f'已是相同签名的 Build {version}，无需替换 {target}')
            return
    deferred = (channel == CANDIDATE and previous is not None and bool(expected)
                and os.environ.get('OPENNOVA_DEFER_ROLLBACK_PRUNE') == '1')
    require_idle(channel, running, retry_launch=deferred)
    archive = BACKUPS / channel
    require(archive.resolve() == archive, f'备份目录不能经过符号链接 {archive}')
    destination = target.parent if target.parent.exists() else target.parent.parent
    storage = BACKUPS if BACKUPS.exists() else SUPPORT
    require(storage.stat().st_dev == destination.stat().st_dev, '安装和备份目录必须同卷，未执行替换')
    require(os.access(destination, os.W_OK) and os.access(storage, os.W_OK), '没有安装目录或备份目录的写权限')
    old = f'Build {current}' if current else '未安装'
    print(f'{old} → Build {version} · {target}', flush=True)
    profile = SUPPORT / PREFLIGHT['CHANNELS'][channel][0]
    if channel == CANDIDATE:
        candidate_space(profile, source, current is not None and not expected)
    if dry_run:
        print('仅预演，未修改应用、注册记录或备份。')
        return
    target.parent.mkdir(exist_ok=True)
    archive.mkdir(mode=0o700, exist_ok=True)
    prefix = datetime.now().strftime('%Y%m%d-%H%M%S') + f'-{current or "new"}-'
    transaction = Path(tempfile.mkdtemp(prefix=prefix, dir=archive))
    incoming = transaction / BUILD['STAGE'].name
    rotate = channel == CANDIDATE and previous is not None
    # Drivers predating runtime verification rely on immediate retention.
    with ExitStack() as locks:
        try:
            if rotate:
                # An interrupted copy or failed same-build swap can look like a backup.
                pending = locks.enter_context((transaction / '.pending').open('x'))
            subprocess.run(['/bin/cp', '-cR', source, incoming], check=True)
            staged = incoming.lstat()
            if deferred:
                require(version == current + 1, '自主升级仅允许安装下一构建号')
                pending.write(f'{staged.st_dev} {staged.st_ino}')
                pending.flush()
            require(fingerprint(incoming) == signature, '复制期间构建产物已变化')
            PREFLIGHT['check'](incoming)
            # Take the same directory lock as runner.mjs before the final idle
            # check, and hold it through registration and any attempted rollback.
            try:
                locks.enter_context(BUILD['exclusive'](archive))
            except RuntimeError as error:
                raise ValueError(f'请完全退出 {target.name} 并等待其他安装任务结束后再升级') from error
            require_idle(channel, inventory()[1], retry_launch=deferred)
            if rotate and os.path.lexists(profile / 'bot'):
                # Reuse a verified feature receipt or take a fresh offline snapshot.
                locks.enter_context(candidate_backup(profile, incoming, version if expected else None))
                require_idle(channel, inventory()[1], retry_launch=deferred)
                require(os.path.samestat(staged, incoming.lstat()) and fingerprint(incoming) == signature,
                        '备份期间安装包发生变化')
            require(installed(channel) == current and (not previous or os.path.samestat(previous, target.lstat())),
                    f'安装期间目标已变化，已停止 {target}')
        except BaseException:
            shutil.rmtree(transaction)
            raise

        # Keep this directory across all errors from the exchange onwards: it may
        # hold the user's only previous binary, even after an abrupt interruption.
        publish(incoming, target, previous is not None)
        try:
            require(os.path.samestat(staged, target.lstat()), f'安装位置已变化 {target}')
            PREFLIGHT['check'](target)
            register_and_check(channel)
        except BaseException:
            try:
                rollback(channel, incoming, staged, previous)
            except BaseException as error:
                raise RuntimeError(f'回退未能全部完成，请核对 {target} 和 {transaction}。{error}') from error
            print('安装验证未通过，已回退本次安装。', file=sys.stderr)
            raise
        remember_development_source(channel)
        if rotate and not deferred:
            # Cleanup failures must never roll back a successful installation.
            try:
                prune_main_backups(incoming, previous)
            except Exception as error:
                print(f'未清理历史回滚包，请核对 {archive}。{error}', file=sys.stderr)
    if previous is None:
        transaction.rmdir()
    else:
        print(f'旧程序已保留在 {incoming}')
    print(f'安装完成 {target}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--candidate', dest='channel', action='store_const', const=CANDIDATE, help='本机正式版')
    group.add_argument('--trial', dest='channel', action='store_const', const=TRIAL, help='独立试用版')
    group.add_argument('--audit', action='store_true', help='只读核对正式版安装路径、注册状态和额外副本')
    parser.add_argument('--dry-run', action='store_true', help='预演升级，不写入安装位置或注册记录')
    args = parser.parse_args()
    if sys.platform != 'darwin' or (args.audit and args.dry_run):
        parser.error('请在 macOS 单独使用 --audit 或选择一个升级通道')
    try:
        if args.audit:
            audit()
            return 0
        require(STAGING.is_dir(), '当前工作区没有构建产物，请先执行 build.py 打包')
        with BUILD['exclusive'](STAGING):
            if args.dry_run:
                install(args.channel, dry_run=True)
            else:
                require(BACKUPS.resolve() == BACKUPS, f'备份路径异常 {BACKUPS}')
                BACKUPS.mkdir(mode=0o700, exist_ok=True)
                with BUILD['exclusive'](BACKUPS):
                    install(args.channel)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, sqlite3.Error, plistlib.InvalidFileException,
            subprocess.SubprocessError) as error:
        print(f'检查或安装未完成。{error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
