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
import runpy
import shutil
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


def require_idle(channel, running):
    target = TARGETS[channel]
    message = f'请完全退出 {target.name}，等待后台服务停止后再升级'
    require(channel not in running, message)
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
    require(not any(cmd.startswith(str(target) + '/Contents/') for cmd in commands), message)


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
    previous = None
    if current is not None:
        BUILD['verify_application'](target, 'local.opennova.' + channel, 'OpenNova')
        previous = target.stat()
        # The signed Mach-O includes the seal of the resources, unlike the build number.
        if signature == fingerprint(target):
            if not dry_run and target not in registered[channel]:
                register_and_check(channel)
            print(f'已是相同签名的 Build {version}，无需替换 {target}')
            return
    require_idle(channel, running)
    archive = BACKUPS / channel
    require(archive.resolve() == archive, f'备份目录不能经过符号链接 {archive}')
    destination = target.parent if target.parent.exists() else target.parent.parent
    storage = BACKUPS if BACKUPS.exists() else SUPPORT
    require(storage.stat().st_dev == destination.stat().st_dev, '安装和备份目录必须同卷，未执行替换')
    require(os.access(destination, os.W_OK) and os.access(storage, os.W_OK), '没有安装目录或备份目录的写权限')
    old = f'Build {current}' if current else '未安装'
    print(f'{old} → Build {version} · {target}', flush=True)
    if dry_run:
        print('仅预演，未修改应用、注册记录或备份。')
        return
    target.parent.mkdir(exist_ok=True)
    archive.mkdir(mode=0o700, exist_ok=True)
    prefix = datetime.now().strftime('%Y%m%d-%H%M%S') + f'-{current or "new"}-'
    transaction = Path(tempfile.mkdtemp(prefix=prefix, dir=archive))
    incoming = transaction / BUILD['STAGE'].name
    with ExitStack() as locks:
        try:
            subprocess.run(['/bin/cp', '-cR', source, incoming], check=True)
            staged = incoming.lstat()
            require(fingerprint(incoming) == signature, '复制期间构建产物已变化')
            PREFLIGHT['check'](incoming)
            # Take the same directory lock as runner.mjs before the final idle
            # check, and hold it through registration and any attempted rollback.
            try:
                locks.enter_context(BUILD['exclusive'](archive))
            except RuntimeError as error:
                raise ValueError(f'请完全退出 {target.name} 并等待其他安装任务结束后再升级') from error
            require_idle(channel, inventory()[1])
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
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, plistlib.InvalidFileException,
            subprocess.SubprocessError) as error:
        print(f'检查或安装未完成。{error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
