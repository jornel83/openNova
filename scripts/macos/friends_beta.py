#!/usr/bin/env python3
"""Build a guest-only DMG from the checked-out client and a signed candidate dependency set."""
import argparse
import ast
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
build = runpy.run_path(str(ROOT / 'scripts/macos/build.py'))
run, sha = build['run'], build['sha']
OUT = ROOT / 'output/macos/friends-beta-chatgpt'
APP = OUT / 'stage.noindex/OpenNova.payload'
NAME = 'OpenNova Beta'
ID = 'local.opennova.friends-beta'
MARKER = 'packaging/macos/friends-beta.json'
PROFILE = {'channel': 'friends-beta', 'version': 2, 'chatgptOAuth': True}
SIWC_LOCAL = Path('packages/local')
SIWC_DIST = SIWC_LOCAL / 'dist'
SIWC_MODULES = ('index', 'items', 'errors', 'oauth', 'responses', 'storage', 'models', 'stream-transport')
SIWC_DEPS = ('jose', 'openai', 'proper-lockfile', 'graceful-fs', 'retry', 'signal-exit')
SIWC_NOTICES = ('LICENSE', 'THIRD_PARTY_NOTICES.md', 'docs/dependency-inventory.json')
GUIDE = ROOT / 'packaging/macos/好友内测说明.txt'
FIXED = ('package.json', 'upstream.lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
         'extensions/browser/video-player.mjs', 'extensions/browser/video-site.mjs',
         'LICENSE', 'THIRD_PARTY_NOTICES.md', 'scripts/build-record.mjs', 'scripts/project.mjs',
         'scripts/team-soak-lock.mjs', 'scripts/candidate/install.mjs', 'packaging/macos/runner.mjs')
EXCLUDED = ('services/agent/authorize.mjs', 'services/bot/tasks/feature-upgrade.mjs',
            'services/bot/web/build.mjs', 'services/agent/keychain.swift')
FORBIDDEN = ('deploy', 'patches', 'extensions/browser/manifest.json', 'config', 'scripts/macos',
             'engine/siwc/packages/react', 'engine/siwc/packages/local/src', 'engine/siwc/examples',
             'engine/siwc/scripts', 'tools/setup', 'credentials', 'services/bot/web/spark-access.jsx',
             'engine/harness/packages/computer-use/cua-macos/native/bin', *EXCLUDED)


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def info_for(candidate):
    require(candidate['channel'] == 'workbench-candidate' and candidate['architecture'] == 'arm64'
            and candidate['bundleIdentifier'] == 'local.opennova.workbench-candidate'
            and candidate['node'] == build['NODE_VERSION'] and candidate['python'] == '3.11.15'
            and re.fullmatch('[1-9][0-9]*', candidate['build'])
            and candidate['version'] == build['public_version'](candidate['releaseDate'], candidate['build']),
            '需要已验收的正式版构建依赖。')
    info = build['bundle_info'](build['CANDIDATE'], candidate['releaseDate'])
    for key in ('NSMicrophoneUsageDescription', 'NSAppleEventsUsageDescription'):
        info.pop(key, None)
    info.update(CFBundleIdentifier=ID, CFBundleName=NAME, CFBundleDisplayName=NAME,
                CFBundleVersion=candidate['build'], CFBundleShortVersionString=candidate['version'])
    return info


def verify_base(base):
    require(base.name == 'OpenNova.payload' and base.resolve() == base and not base.is_relative_to(OUT)
            and not any(part.endswith('.app') for part in base.parts),
            '只接受正式版独立构建目录中的已签名依赖，不使用已安装应用。')
    source = base / 'Contents/Resources'
    meta = json.loads((source / 'release.json').read_text())
    info_for(meta)
    build['verify_application'](base, meta['bundleIdentifier'], 'OpenNova')
    for name in ('upstream.lock.json', 'pnpm-lock.yaml', 'engine/harness/pnpm-lock.yaml',
                 'engine/bot/ds-bot/package-lock.json', 'engine/siwc/package-lock.json',
                 'services/bot/desktop/package-lock.json'):
        require(sha(ROOT / name) == sha(source / 'app' / name), '依赖锁与正式版不匹配 ' + name)
    require(sha(ROOT / 'packaging/macos/requirements.lock.txt') == sha(source / 'runtime/requirements.lock.txt'),
            'Python 依赖锁不匹配')
    return meta


def selected(name):
    path = Path(name)
    if path.is_absolute() or '..' in path.parts or name in EXCLUDED:
        return False
    if any(x.startswith('.') or x in ('tests', 'test', '__pycache__', 'node_modules', 'snapshots', 'credentials')
           or x.endswith(('.local.json', '.key', '.log', '.pyc', '.sqlite')) for x in path.parts):
        return False
    if name.startswith(('tools/setup/', 'services/bot/web/')):
        return False
    return name.startswith(('services/', 'tools/', 'skills/')) or name in FIXED


def copy_source(code):
    files = subprocess.check_output(['git', 'ls-files', '-z', '--', 'services', 'tools', 'skills', *FIXED], cwd=ROOT)
    for name in filter(selected, files.decode().split('\0')):
        source = ROOT / name
        require(source.resolve() == source and source.is_file(), '缺少受控源码 ' + name)
        build['copy'](source, code / name)
    require(all((code / name).is_file() for name in (*FIXED, 'services/bot/friends-beta.mjs')),
            '源码不完整，请检查 Git 清单。')
    (code / MARKER).write_text(json.dumps(PROFILE) + '\n')


def guest_only(code):
    # The media executor is archived separately by each skill. Bake the
    # restriction into its own files, so no environment or parent is needed.
    transport = code / 'tools/spark_transport.py'
    text = transport.read_text()
    (ssh,) = [n for n in ast.parse(text).body if isinstance(n, ast.FunctionDef) and n.name == 'run_ssh']
    lines = text.splitlines(keepends=True)
    lines[ssh.body[0].lineno-1:ssh.end_lineno] = ["    raise SparkError('spark_api_legacy_denied', before_dispatch=True)\n"]
    transport.write_text(''.join(lines))
    api = code / 'tools/spark_api.py'
    text = api.read_text()
    require(text.count(':(9443|8443)') == 1, 'Spark HTTPS 协议发生变化，请重新核对。')
    api.write_text(text.replace(':(9443|8443)', ':(8443)'))
    # Share the guest quota parser but exclude the privileged credential issuer.
    access = code / 'services/bot/images/spark-access.mjs'
    head, split, _ = access.read_text().partition('const invitation=')
    require(split and 'export function accessProfile(' in head, '授权协议发生变化，请重新核对。')
    access.write_text(head + "export function accessRequest(){throw Error('spark_api_owner_required');}\n"
                      "export const accessResult=accessRequest;\n")


def clone(source, target):
    require(source.exists() and not source.is_symlink() and not target.exists(), '构建输入无效 ' + target.name)
    target.parent.mkdir(parents=True, exist_ok=True)
    run(['/bin/cp', '-cR', source, target])


def sign(path):
    run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', path], stderr=subprocess.PIPE)


def runtime_file(path):
    # Some dependencies keep vendor attribution only in their src trees.
    if re.fullmatch(r'(license|notice|copying)(\.(txt|md))?', path.name, re.IGNORECASE):
        return True
    excluded = ('src', 'test', 'tests', 'example', 'examples', 'node_modules')
    if any(part.startswith('.') or part in excluded for part in path.parts):
        return False
    return path == Path('package.json') or path.suffix in ('.js', '.mjs', '.cjs')


def stage_siwc(app, code):
    """Use only the pinned candidate's local SDK, never a developer installation."""
    sdk, destination = app / 'engine/siwc', code / 'engine/siwc'
    tracked = ROOT / 'engine/siwc'
    artifacts = json.loads((app / 'output/build/manifest.json').read_text())['artifacts']

    def include(relative):
        source = sdk / relative
        require(source.is_file() and source.resolve() == source, '无效的 SIWC 文件 ' + str(relative))
        return build['copy'](source, destination / relative)

    for relative in ('package.json', SIWC_LOCAL / 'package.json', SIWC_LOCAL / 'LICENSE', *SIWC_NOTICES):
        require(sha(sdk / relative) == sha(tracked / relative), 'SIWC 依赖或声明有变更 ' + str(relative))
        include(relative)
    for name in SIWC_NOTICES:
        require(sha(sdk / SIWC_DIST / name) == sha(tracked / name), 'SIWC 编译产物缺少上游声明 ' + name)
        include(SIWC_DIST / name)
    for name in SIWC_MODULES:
        source, compiled = SIWC_LOCAL / 'src' / (name + '.ts'), SIWC_DIST / (name + '.js')
        require(sha(sdk / source) == sha(tracked / source)
                and sha(sdk / compiled) == artifacts.get('engine/siwc/' + str(compiled)),
                'SIWC 源文件或编译产物与候选版本不符 ' + name)
        target = include(compiled)
        # TypeScript can strip comments attached to erased type-only imports.
        header = (tracked / source).read_bytes().splitlines(keepends=True)[:2]
        if header[0].startswith(b'// Modified by OpenNova'):
            require(b'SIWC Noncommercial License' in header[1], '缺少修改声明 ' + name)
            notice = b''.join(header)
            data = target.read_bytes()
            if not data.startswith(notice):
                target.write_bytes(notice + data)

    # Keep openai in its original resolution scope. The API-key transport also
    # resolves openai/streaming from packages/local/package.json.
    lock = json.loads((tracked / 'package-lock.json').read_text())['packages']
    dependencies = set(lock[str(SIWC_LOCAL)]['dependencies'])
    for name in SIWC_DEPS:
        directory = Path('node_modules') / name
        package = json.loads((sdk / directory / 'package.json').read_text())
        require(package['name'] == name and package['version'] == lock[str(directory)]['version'],
                'SIWC 依赖与锁文件不符 ' + name)
        dependencies.update(package.get('dependencies', {}))
        for path in (sdk / directory).rglob('*'):
            if path.is_file() and runtime_file(path.relative_to(sdk / directory)):
                include(path.relative_to(sdk))
        require(any(p.name.lower().split('.')[0] == 'license' for p in (destination / directory).iterdir()),
                'SIWC 运行依赖缺少许可证 ' + name)
    require(dependencies == set(SIWC_DEPS), '请重新核对 SIWC 运行依赖。')


def stage_dependencies(source, resources):
    # Reuse only immutable third-party dependencies and engine builds. Never
    # copy the owner launcher, app code, web UI, settings or release records.
    runtime, code = resources / 'runtime', resources / 'app'
    clone(source / 'runtime', runtime)
    for binary in ('opennova-upgrade-progress', 'opennova-active-document', 'opennova-audio'):
        (runtime / 'bin' / binary).unlink(missing_ok=True)
    (runtime / 'models/silero_vad.onnx').unlink(missing_ok=True)
    app = source / 'app'
    for name in ('engine/harness', 'engine/bot', 'node_modules', 'services/bot/desktop/node_modules'):
        clone(app / name, code / name)
    native = code / build['CUA_NATIVE']
    shutil.rmtree(native)
    stage_siwc(app, code)
    clone(source / 'OpenNova.icns', resources / 'OpenNova.icns')
    # The standalone interpreter carries an absolute LC_ID_DYLIB. Dependents
    # already use @loader_path, so remove the machine-specific install ID.
    lib = runtime / 'python/lib/libpython3.11.dylib'
    run(['/usr/bin/install_name_tool', '-id', '@rpath/libpython3.11.dylib', lib])
    sign(lib)


def scrub_and_audit(app, *, scrub=False):
    code = app / 'Contents/Resources/app'
    require(all(not (code / path).exists() for path in FORBIDDEN), '检测到不适合外测的组件。')
    require(not (app / 'Contents/Helpers').exists(), '不能包含机主辅助应用。')
    native = []
    for root, dirs, names in os.walk(app):
        for name in dirs + names:
            path = Path(root) / name
            if path.is_symlink():
                require(not os.path.isabs(os.readlink(path)) and path.resolve(strict=True).is_relative_to(app),
                        '存在外部链接 ' + str(path.relative_to(app)))
                continue
            if path.is_dir():
                continue
            require(not (name.startswith('.env') or name.endswith(('.local.json', '.sqlite', '.key'))
                         or name in ('auth.json', 'client.token', 'spark-api.json', 'operation.json', 'credentials.json')),
                    '发现本机文件 ' + str(path.relative_to(app)))
            with path.open('rb') as handle:
                if handle.read(4) in build['MACH_MAGIC']:
                    native.append(path)
            if scrub and path.suffix in ('.js', '.py'):
                data = path.read_bytes()
                cleaned = re.sub(rb'/Users/[^/\s"\x27]+/(?=\.local/share/uv/python/|Documents/work/project/)', b'/Users/build/', data)
                if cleaned != data:
                    path.write_bytes(cleaned)
    return native


def verify_native(path):
    run(['/usr/bin/codesign', '--verify', '--strict', path], stdout=subprocess.DEVNULL)


def compile_client(resources, info):
    code = resources / 'app'
    node = resources / 'runtime/bin/node'
    web = ROOT / 'output/friends-beta/web'
    require(web.resolve() == web, '网页构建目录不能经过符号链接。')
    if web.exists():
        shutil.rmtree(web)
    run([node, ROOT / 'services/bot/web/build.mjs', '--friends-beta'], cwd=ROOT)
    scripts = b'\n'.join(path.read_bytes() for path in (web / 'assets').glob('*.js'))
    require(all(label.encode() not in scripts for label in ('高级连接设置', '批量创建邀请码', 'spark-access'))
            and all(label.encode() in scripts for label in ('邀请码已激活', 'https://acemusic.ai', '关于 OpenNova Beta',
                                                            '使用 ChatGPT 账号授权', 'model-chatgpt-account-select')),
            '内测网页包含机主入口或缺少访客功能。')
    clone(web, code / 'output/bot/web')
    swift = ['/usr/bin/xcrun', 'swiftc', '-O', '-D', 'FRIENDS_BETA', '-target', 'arm64-apple-macos15.0']
    helper = code / 'output/bin/siwc-keychain'
    helper.parent.mkdir(parents=True)
    run([*swift, ROOT / 'services/agent/keychain.swift', '-o', helper])
    sign(helper)
    exe = resources.parent / 'MacOS/OpenNova'
    exe.parent.mkdir()
    run([*swift, '-parse-as-library', ROOT / 'packaging/macos/Launcher.swift',
         ROOT / 'packaging/macos/ProductWindows.swift', '-o', exe])
    (resources.parent / 'Info.plist').write_bytes(plistlib.dumps(info))
    build['copy'](GUIDE, resources / GUIDE.name)


def assemble(base):
    meta = verify_base(base)
    info = info_for(meta)
    with tempfile.TemporaryDirectory(dir=OUT, suffix='.noindex') as tmp:
        bundle = Path(tmp) / 'OpenNova.payload'
        resources = bundle / 'Contents/Resources'
        code, runtime = resources / 'app', resources / 'runtime'
        stage_dependencies(base / 'Contents/Resources', resources)
        copy_source(code)
        guest_only(code)
        compile_client(resources, info)
        paths = scrub_and_audit(bundle, scrub=True)
        run(['/usr/bin/xattr', '-cr', bundle])
        run([runtime / 'bin/node', '--input-type=module', '-e',
             "import {recordBuild} from './scripts/build-record.mjs';recordBuild()"], cwd=code)
        receipt = json.loads((code / 'output/build/manifest.json').read_text())
        release = dict(meta, product=NAME, channel='friends-beta', bundleIdentifier=ID, chatgptOAuth=True,
                       builtAt=datetime.now().astimezone().isoformat(),
                       sourceDigest=receipt['sourceDigest'], sourceBase=build['capture'](['git', 'rev-parse', 'HEAD'], cwd=ROOT),
                       candidateManifest=sha(base / 'Contents/Resources/release.json'), notarized=False, developerID=False,
                       runtimeFiles={str(p.relative_to(runtime)): sha(p) for p in runtime.rglob('*')
                                     if p.is_file() and not p.is_symlink()})
        release.pop('computerUse', None)
        (resources / 'release.json').write_text(json.dumps(release, indent=2) + '\n')
        sign(bundle)
        with ThreadPoolExecutor(max_workers=5) as pool:
            list(pool.map(verify_native, paths))
        verify(bundle)
        require(APP.resolve() == APP, '外测暂存目录不能经过符号链接。')
        APP.parent.mkdir(parents=True, exist_ok=True)
        if APP.exists():
            APP.rename(Path(tmp) / 'previous.payload')
        bundle.rename(APP)
        print('已核对嵌套二进制', len(paths), flush=True)


def verify(app):
    build['verify_application'](app, ID, 'OpenNova')
    meta = json.loads((app / 'Contents/Resources/release.json').read_text())
    require(meta['channel'] == 'friends-beta' and meta['bundleIdentifier'] == ID and meta.get('chatgptOAuth') is True
            and not meta['notarized'] and not meta['developerID'], '外测版本标识不一致。')
    resources = app / 'Contents/Resources'
    with tempfile.TemporaryDirectory(dir=OUT) as home:
        run([resources / 'runtime/bin/node', ROOT / 'scripts/macos/check_friends_beta_siwc.mjs', app],
            cwd=home, env={'HOME': home, 'TMPDIR': home, 'PATH': '/usr/bin:/bin'}, timeout=45)
    raw = build['capture']([app / 'Contents/MacOS/OpenNova', '--diagnose'], timeout=40,
                           env={'PATH': '/usr/bin:/bin'})
    report = json.loads(raw)
    require(report['data'].endswith('/Library/Application Support/OpenNova Beta')
            and (report['port'], report['webPort']) == (19960, 19961)
            and all(value['exists'] for value in report['files'].values()), '外测启动器诊断失败。')
    return meta


def disk_image(base):
    meta = verify(APP)
    require(meta['candidateManifest'] == sha(base / 'Contents/Resources/release.json')
            and sha(GUIDE) == sha(APP / 'Contents/Resources' / GUIDE.name), '基线或说明已变更，请重建内测包。')
    release = OUT / 'release'
    require(release.resolve() == release, '外测输出目录不能经过符号链接。')
    release.mkdir(exist_ok=True)
    target = release / f"OpenNova-Beta-{meta['version']}-ChatGPT-mac-arm64.dmg"
    with tempfile.TemporaryDirectory(dir=OUT, suffix='.noindex') as temporary:
        stage = Path(temporary) / 'image'
        stage.mkdir()
        clone(APP, stage / (NAME + '.app'))
        guide = APP / 'Contents/Resources' / GUIDE.name
        build['copy'](guide, stage / GUIDE.name)
        # Local builds may run with umask 077. A copy to /Applications made
        # by an administrator must still be usable by a standard account.
        # The private outer temporary directory stays 0700. Do this before
        # creating the external shortcut and never follow internal symlinks.
        run(['/bin/chmod', '-R', '-P', 'u+rwX,go+rX,go-w', stage])
        (stage / 'Applications').symlink_to('/Applications')
        disk = stage.parent / target.name
        run(['/usr/bin/hdiutil', 'create', '-volname', NAME, '-srcfolder', stage, '-format', 'UDZO', disk])
        sign(disk)
        run(['/usr/bin/hdiutil', 'verify', disk])
        verify_native(disk)
        mount = stage.parent / 'mounted'
        mount.mkdir()
        run(['/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, disk])
        try:
            installed = mount / (NAME + '.app')
            verify(installed)
            for path in (installed, installed / 'Contents/MacOS/OpenNova',
                         installed / 'Contents/Resources/runtime/bin/node',
                         installed / 'Contents/Resources/app/output/bin/siwc-keychain'):
                require((path.stat().st_mode & 0o007) == 0o005, '普通账号无法运行内测包。')
            require(sha(mount / GUIDE.name) == sha(GUIDE), '安装说明校验失败。')
            require(os.readlink(mount / 'Applications') == '/Applications', '安装快捷方式异常。')
        finally:
            run(['/usr/bin/hdiutil', 'detach', mount])
        for name, content in [(GUIDE.name, guide.read_bytes()),
                              ('SHA256SUMS.txt', f'{sha(disk)}  {target.name}\n'.encode())]:
            entry = stage.parent / name
            entry.write_bytes(content)
            entry.replace(release / name)
        disk.replace(target)
    print(target)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate', type=Path, required=True, help='Signed candidate staging payload (read only)')
    parser.add_argument('--phase', choices=('assemble', 'dmg', 'all'), default='all')
    args = parser.parse_args()
    require(OUT.resolve() == OUT, '外测构建目录不能经过符号链接。')
    OUT.mkdir(parents=True, exist_ok=True)
    with build['exclusive'](OUT):
        if args.phase != 'dmg':
            assemble(args.candidate.resolve())
        if args.phase != 'assemble':
            disk_image(args.candidate.resolve())
