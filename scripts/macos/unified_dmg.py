"""Explicit offline DMG stage for a finalized workbench candidate, invoked under build.py's lock."""
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile
from unicodedata import normalize


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CHECK = runpy.run_path(str(HERE / 'check_release.py'))
BUILD = CHECK['BUILD']
OUT = CHECK['STAGING'] / BUILD['CANDIDATE']
APP = OUT / BUILD['STAGE']
GUIDE = Path('packaging/macos/统一版安装说明.txt')
HELPERS = BUILD['PROFILE_HELPERS']
HELPER_PATHS = {name for name, _ in HELPERS.values()}
run, sha = BUILD['run'], BUILD['sha']


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def tracked_sources():
    # Local feature builds may legitimately have untracked inputs. A handoff
    # must not accidentally ship those files just because Git can see them.
    raw = subprocess.check_output(['/usr/bin/git', 'ls-files', '--cached', '-z'], cwd=ROOT)
    return {normalize('NFC', os.fsdecode(name)) for name in raw.split(b'\0') if name}


def generated(relative):
    return ('node_modules' in relative.parts
            or relative == Path('output/build/manifest.json')
            or relative.is_relative_to('output/bot/web')
            or relative.as_posix() in HELPER_PATHS
            or relative.is_relative_to(BUILD['CUA_NATIVE'] / 'bin' / BUILD['CUA_PLATFORM'])
            or relative == Path('engine/harness/native/system/packages/darwin-arm64/bin/system.node')
            or re.match(r'engine/(?:harness/(?:apps/[^/]+|packages/[^/]+/[^/]+|vendor/(?:im/)?[^/]+|'
                        r'native/system/packages/[^/]+)|siwc/packages/local)/(?:dist|lib|prebuilds)/',
                        relative.as_posix()))


def audit_payload(app, tracked):
    code = app / 'Contents/Resources/app'
    # Scan the build account paths, including a checkout outside its own HOME.
    blocked = {os.fsencode(ROOT) + b'/'}
    for path in (ROOT, Path.home()):
        if path.parts[:2] == ('/', 'Users') and len(path.parts) >= 3:
            blocked.add(os.fsencode(Path(*path.parts[:3])) + b'/')
    secrets = re.compile(rb'ON6\.[a-z0-9.-]{1,128}\.ts\.net\.[0-9a-f]{32}\.[0-9a-f]{64}|'
                         rb'-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----|'
                         rb'\bsk-[A-Za-z0-9_-]{32,}')
    for path in app.rglob('*'):
        relative = path.relative_to(app)
        name = path.name.lower()
        require(not (name.startswith('.env') or name.endswith(('.local.json', '.sqlite', '.sqlite3',
                     '.sqlite-wal', '.sqlite-shm', '.db', '.key', '.p12', '.pfx', '.token', '.keychain-db'))
                     or name in ('.git', '.ssh', '.netrc', '.git-credentials', 'auth.json', 'chatgpt-auth.json',
                                 'model-providers.json', 'spark-api.json', 'operation.json', 'credentials.json',
                                 'friends-beta.json')), f'发现本地数据或旧通道标记 {relative}')
        if path.is_symlink():
            require(not os.path.isabs(os.readlink(path)) and path.resolve(strict=True).is_relative_to(app),
                    f'包内链接异常 {relative}')
        elif path.is_dir():
            continue
        else:
            require(path.is_file(), f'包中存在特殊文件 {relative}')
        if path.is_relative_to(code):
            source = path.relative_to(code)
            require(generated(source) or normalize('NFC', source.as_posix()) in tracked,
                    f'发现未纳入源码清单的文件 {source}')
        if path.is_symlink():
            continue
        tail = b''
        with path.open('rb') as stream:
            while block := stream.read(1024 * 1024):
                data = tail + block
                require(not any(p in data for p in blocked), f'残留构建账户路径 {relative}')
                if b'ON6.' in data or b'PRIVATE KEY-----' in data or b'sk-' in data:
                    require(not secrets.search(data), f'疑似包含凭据 {relative}')
                if name == '.npmrc':
                    require(not re.search(rb'(?i)(?:_auth(?:token)?|_password)\s*=', data),
                            f'包管理器配置可能包含凭据 {relative}')
                tail = data[-512:]


def verify(app):
    manifest, _ = CHECK['metadata'](app, BUILD['CANDIDATE'])
    require(manifest.get('dataProfiles') == list(HELPERS) and manifest.get('developerID') is False
            and manifest.get('notarized') is False, '请先用 --candidate 构建并验收统一版')
    code = app / 'Contents/Resources/app'
    require(sha(code / GUIDE) == sha(ROOT / GUIDE), '安装说明已变更，请重新构建应用')
    CHECK['check'](app)
    # Compare the signed launcher and resource seal on the mounted copy.
    return (manifest['version'], sha(app / 'Contents/MacOS/OpenNova'),
            sha(app / 'Contents/_CodeSignature/CodeResources'))


def create():
    require(APP.resolve(strict=True) == APP, '候选暂存目录不能经过符号链接')
    release = OUT / 'release'
    require(release.resolve() == release, '镜像输出目录不能经过符号链接')
    audit_payload(APP, tracked_sources())
    identity = verify(APP)
    name = f'OpenNova-{identity[0]}-mac-arm64.dmg'
    with tempfile.TemporaryDirectory(dir=OUT, suffix='.noindex') as temporary:
        work = Path(temporary)
        stage = work / 'image'
        stage.mkdir()
        run(['/bin/cp', '-cR', APP, stage / 'OpenNova.app'])
        guide = stage / '安装说明.txt'
        BUILD['copy'](APP / 'Contents/Resources/app' / GUIDE, guide)
        # Normalize permissions only on the temporary copy, before the shortcut.
        run(['/bin/chmod', '-R', '-P', 'u+rwX,go+rX,go-w', stage])
        (stage / 'Applications').symlink_to('/Applications')
        disk = work / name
        run(['/usr/bin/hdiutil', 'create', '-volname', 'OpenNova', '-srcfolder', stage, '-format', 'UDZO', disk])
        run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', disk])
        run(['/usr/bin/hdiutil', 'verify', disk])
        run(['/usr/bin/codesign', '--verify', '--strict', disk])
        mount = work / 'mounted'
        mount.mkdir()
        run(['/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, disk])
        try:
            app = mount / 'OpenNova.app'
            require(list(mount.glob('*.app')) == [app] and verify(app) == identity, '镜像中的应用与暂存签名不一致')
            require(os.readlink(mount / 'Applications') == '/Applications', '安装快捷方式异常')
            require(sha(mount / guide.name) == sha(guide), '安装说明校验失败')
            for path in (app, app / 'Contents/MacOS/OpenNova', app / 'Contents/Resources/runtime/bin/node',
                         *(app / 'Contents/Resources/app' / relative for relative, _ in HELPERS.values())):
                require(path.stat().st_mode & 0o007 == 0o005, '镜像中的应用权限异常')
        finally:
            run(['/usr/bin/hdiutil', 'detach', mount])
        sums = work / 'SHA256SUMS.txt'
        sums.write_text(f'{sha(disk)}  {name}\n')
        release.mkdir(exist_ok=True)
        for path in (disk, guide, sums):
            path.chmod(0o644)
            path.replace(release / path.name)
    print('统一版镜像已通过离线复核', release / name, flush=True)
