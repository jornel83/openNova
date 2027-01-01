#!/usr/bin/env python3
"""Read-only, offline preflight for this checkout's signed macOS workbench builds."""
import argparse
from datetime import date
import json
from pathlib import Path
import plistlib
import runpy
import subprocess
import sys

HERE = Path(__file__).resolve().parent
STAGING = HERE.parents[1] / 'output/macos'
BUILD = runpy.run_path(str(HERE / 'build.py'))
computer_use_probe = runpy.run_path(str(HERE / 'smoke.py'))['computer_use_probe']
CHANNELS = {
    'workbench-candidate': ('OpenNova Workbench Candidate', 19760, 38),
    'workbench-trial': ('OpenNova Workbench Trial', 19860, 39),
}
DATA_PROFILES = {
    'main': CHANNELS['workbench-candidate'][:2],
    'beta': ('OpenNova Beta', 19960),
    'test': ('OpenNova Test', 20060),
}
OUTPUTS = ('bin/siwc-keychain', 'bot/web/index.html', 'bot/web/workbench.html',
           'bot/web/assets/app.js', 'bot/web/assets/app.css',
           'bot/web/assets/workbench.js', 'bot/web/assets/workbench.css')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def diagnose(launcher, folder, port, build, profile=None):
    # Do not inherit account paths, credentials, proxy settings or NODE_OPTIONS.
    home = '/nonexistent/opennova-preflight'
    args = [launcher, '--diagnose']
    # Exercise the default main routing without an explicit override.
    if profile and profile != 'main':
        args.append('--data-profile=' + profile)
    result = subprocess.run(args, check=True, timeout=30, capture_output=True,
                            text=True, cwd=launcher.parent, env={'HOME': home, 'PATH': '/usr/bin:/bin'})
    report = json.loads(result.stdout)
    require(report['type'] == 'diagnostic' and report['platform'] == 'darwin' and report['arch'] == 'arm64',
            '启动器诊断结果无效')
    require(report['data'] == f'{home}/Library/Application Support/{folder}', '数据目录隔离检查失败')
    for key in ('node', 'python', 'keychain', 'web', 'workbench', 'harness', 'vad'):
        require(report['files'][key]['exists'] is True, f'启动器缺少 {key}')
    if profile:
        helper = launcher.parent.parent / 'Resources/app' / BUILD['PROFILE_HELPERS'][profile][0]
        require(report.get('dataProfile') == profile and report.get('ttsPort') == port + 2
                and report['files']['keychain'].get('path') == str(helper), f'{profile} 空间隔离检查失败')
    elif build == '38' and 'port' not in report and 'webPort' not in report:
        return 'Build 38 未报告端口'
    require((report['port'], report['webPort']) == (port, port + 1), '端口隔离检查失败')
    if profile:
        return f'{profile} 端口 {port}/{port + 1}/{port + 2}'
    return f'端口 {port}/{port + 1}'


def metadata(bundle, expected_channel=None):
    """Read channel identity without running any code from an existing installation."""
    require((bundle.suffix == '.app' or bundle.name == BUILD['STAGE'].name) and not bundle.is_symlink(),
            '请指定本工程构建的 OpenNova.payload 或已安装的 .app')
    bundle = bundle.resolve(strict=True)
    resources = bundle / 'Contents/Resources'
    code = resources / 'app'
    for path in (bundle / 'Contents/Info.plist', resources / 'release.json', code / 'package.json'):
        require(path.resolve() == path and path.is_file(), f'资源路径缺失或异常 {path.relative_to(bundle)}')
    info = plistlib.loads((bundle / 'Contents/Info.plist').read_bytes())
    manifest = json.loads((resources / 'release.json').read_text())
    channel, build = manifest['channel'], info['CFBundleVersion']
    require(channel in CHANNELS and (expected_channel is None or channel == expected_channel),
            f'未识别的发布通道、通道不匹配或旧版内部包 {bundle}')
    if 'dataProfiles' in manifest:
        require(channel == BUILD['CANDIDATE'] and manifest['dataProfiles'] == list(DATA_PROFILES),
                '统一版数据空间清单不符')
    minimum = CHANNELS[channel][2]
    identifier = f'local.opennova.{channel}'
    require(info['CFBundleIdentifier'] == identifier and info['CFBundlePackageType'] == 'APPL'
            and info['CFBundleExecutable'] == 'OpenNova' and manifest['product'] == 'OpenNova'
            and info['OpenNovaNativeWindows'] is True,
            '应用标识、通道或双窗配置不符')
    require(manifest['architecture'] == 'arm64' and manifest['minimumMacOS'] == info['LSMinimumSystemVersion'] == '15.0',
            '目标架构或最低系统版本不符')
    require(isinstance(build, str) and build.isdecimal() and int(build) >= minimum, '应用构建号不符')
    package_version = json.loads((code / 'package.json').read_text())['version']
    expected_version = package_version
    # Older rollback bundles used the source package version as their display version.
    if channel == BUILD['CANDIDATE'] and int(build) >= 85:
        day = manifest.get('releaseDate')
        require(isinstance(day, str) and day == info.get('OpenNovaReleaseDate')
                and day == date.fromisoformat(day).isoformat(), '应用发布日期不符')
        require(manifest.get('packageVersion') == package_version, '源码包版本不符')
        expected_version = BUILD['public_version'](day, build)
    require(info['CFBundleShortVersionString'] == manifest['version'] == expected_version, '应用版本不符')
    for field, expected in [('build', build), ('bundleIdentifier', identifier)]:
        require(manifest.get(field, expected if build == '38' else None) == expected, f'发布清单 {field} 不符')
    return manifest, build


def check(bundle, release=False):
    manifest, build = metadata(bundle)
    bundle = bundle.resolve(strict=True)
    channel = manifest['channel']
    folder, port, _ = CHANNELS[channel]
    identifier = f'local.opennova.{channel}'
    resources = bundle / 'Contents/Resources'
    code = resources / 'app'
    for path in (code / 'output/build/manifest.json', code / 'packaging/macos/runner.mjs', resources / 'runtime/bin/node'):
        require(path.resolve() == path and path.is_file(), f'资源路径缺失或异常 {path.relative_to(bundle)}')

    # An ad hoc signature proves integrity, not origin. Pin the signed executable
    # to the trusted staging tree, including when checking a separately installed copy.
    launcher = bundle / 'Contents/MacOS/OpenNova'
    trusted = STAGING / channel / BUILD['STAGE'] / 'Contents/MacOS/OpenNova'
    require(trusted.is_file() and trusted.resolve() == trusted and launcher.resolve() == launcher
            and BUILD['sha'](trusted) == BUILD['sha'](launcher), '无法匹配本工程的签名启动器，拒绝执行诊断')
    BUILD['verify_application'](bundle, identifier, 'OpenNova')
    if channel == BUILD['CANDIDATE'] and int(build) >= 75:
        for minimum, name in [(75, 'opennova-upgrade-progress'), (76, 'opennova-project-trash')]:
            if int(build) < minimum:
                continue
            helper = resources / 'runtime/bin' / name
            require(helper.resolve() == helper and helper.is_file() and helper.stat().st_mode & 0o100
                    and BUILD['sha'](helper) == manifest['runtimeFiles'].get('bin/' + name),
                    f'{name} 缺失或与签名清单不符')
    artifacts = json.loads((code / 'output/build/manifest.json').read_text())['artifacts']
    unified = 'dataProfiles' in manifest
    if unified:
        BUILD['verify_keychains'](code, artifacts)
    # Older signed candidates have no native host. A partial new bundle must
    # never pass as one of those, even if the release record is missing.
    native = BUILD['BROWSER_HOST']
    runtime_files = manifest.get('runtimeFiles', {})
    if ('browserNative' in manifest or native in runtime_files or (resources / 'runtime' / native).exists()
            or (code / BUILD['BROWSER_ENTRY']).exists()):
        require(unified and manifest.get('browserNative') == BUILD['browser_native_record'](resources)
                and runtime_files.get(native) == BUILD['sha'](resources / 'runtime' / native),
                '浏览器桥接与签名清单不符')
    for name in OUTPUTS:
        path = code / 'output' / name
        require(path.resolve() == path and path.is_file() and BUILD['sha'](path) == artifacts.get('output/' + name),
                f'缺失或损坏的构建产物 {name}')
    computer_use_probe(bundle)
    if unified:
        ports = ' · '.join(diagnose(launcher, directory, base, build, profile)
                           for profile, (directory, base) in DATA_PROFILES.items())
    else:
        ports = diagnose(launcher, folder, port, build)
    print(f"OpenNova {manifest['version']} Build {build} · {channel} · {folder} · {ports}", flush=True)
    if release:
        # No public distribution channel is defined. Never promote a local build
        # based on assertions in release.json alone.
        reasons = ['本地通道']
        if manifest.get('developerID') is not True:
            reasons.append('缺少 Developer ID 签名')
        if manifest['computerUse'].get('signing') == 'ad-hoc':
            reasons.append('Computer Use 使用临时签名')
        if manifest.get('notarized') is not True:
            reasons.append('未公证')
        raise ValueError('禁止正式发布。' + '、'.join(reasons))
    print('本机预检通过。已核对签名完整性、双窗资源、Computer Use、练习程序与启动器诊断。')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('--release', action='store_true', help='拒绝本地构建，不执行在线公证或分发检查')
    args = parser.parse_args()
    try:
        check(args.bundle, args.release)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, plistlib.InvalidFileException,
            subprocess.SubprocessError) as error:
        print(f'预检未通过。{error}', file=sys.stderr)
        return 1
    print('仅限本机试用。未验证系统授权、公证或目标设备运行效果。')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
