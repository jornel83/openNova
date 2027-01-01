"""Explicit offline DMG stage for a finalized workbench candidate, invoked under build.py's lock."""
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile
from typing import NamedTuple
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

# Evidence for the reviewed arm64 inputs. Digests cover the entire files
# including bytes outside the PEM strings and the final local signatures.
# Pin both complete dependency locks (including package integrity records).
# Re-review on a dependency, relocation, or signing-toolchain change.
LOCKS = {
    'harness': ('pnpm-lock.yaml', '6b4957cad7f79eb81e18c46489795d718a91900b1300be880c4feb4d44d7917c'),
    'siwc': ('package-lock.json', 'c85320e7938f07b96ce7dcd44bda30b661a8f877cf49ec8666dd2119de7bfef5'),
}
PNPM = Path('app/engine/harness/node_modules/.pnpm')
CELLAR = Path('/opt/homebrew/Cellar')


class PemEvidence(NamedTuple):
    offsets: tuple[int, ...]
    original: str
    packaged: str
    formula: str | None = None


# Paths relative to Contents/Resources. The parser literals below contain
# no key bodies. GnuTLS additionally embeds twelve complete static fixtures.
REVIEWED_PEM = {
    PNPM / '@anthropic-ai+claude-agent-sdk-darwin-arm64@0.3.263/node_modules'
           '/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude': PemEvidence(
        (74269596, 178490852),
        'ef5d2909c8af49f31ab6d5487e90316777bc2fac170adfe8160716caa8aaf4f9',
        '8106e58f8e4dec650fccf80e04bb4bf1357c3c935e4ea2d4c5c85348c9f18837'),
    PNPM / '@deepseek-ai+libreoffice-kit-darwin-arm64@0.2.4/node_modules'
           '/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/dsoffice': PemEvidence(
        (125222460,),
        'bb41073dd48e5821ef6007d57104481f3756d36926ca1454dd2bf1f386d90d99',
        'df9c33866b5c9f2357bf945b61102156ade7ca54816175c8b8d0da49e7aaf609'),
    PNPM / '@img+sharp-libvips-darwin-arm64@1.3.4/node_modules'
           '/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.7.dylib': PemEvidence(
        (15177152,),
        'c1a5b5633b21aeb8a229abf7d062e07e4d778c0b44ed43cd1f93362bda58c322',
        'ac6e4cad6a2c1b27b6940c2eaa4caed82f6e593a869575143d5c51dde4b19416'),
    PNPM / 'jose@6.2.3/node_modules/jose/dist/webapi/key/import.js': PemEvidence(
        (916,),
        'b4e122bd70624cdbca8ca2e002e85540ac6f20e2c5c72c2b4b93e8e8ba4f2f5d',
        'b4e122bd70624cdbca8ca2e002e85540ac6f20e2c5c72c2b4b93e8e8ba4f2f5d'),
    Path('app/engine/siwc/node_modules/jose/dist/webapi/key/import.js'): PemEvidence(
        (945,),
        'ab2f57a9db99e8d48451a8d0a8adf75379381f65b0e3e28ba6c02aa5bb3ee5fa',
        'ab2f57a9db99e8d48451a8d0a8adf75379381f65b0e3e28ba6c02aa5bb3ee5fa'),
    Path('runtime/lib/libgnutls.30.dylib'): PemEvidence(
        (1270556, 1272489, 1273766, 1274066, 1274453, 1274948, 1275194, 1275461,
         1275646, 1277070, 1277223, 1277380),
        '4697cae7afc9deb01620da9bcd08a732d2257f9012ec1be13761ac40293f606b',
        'c6ac35d4b79aabf4695017b94762a454c36d11b1e82aaa22b22977a1a1b393df', 'gnutls/3.8.9'),
    Path('runtime/lib/libmbedcrypto.3.6.3.dylib'): PemEvidence(
        (285199, 285261, 285321, 285375, 285633, 285697, 285753),
        '6928c08cc04b7563474f24d6b847dabb0e085a5f66def3b3a1e9668d22a868be',
        'b2e7402b7b2abc1b61fb97920b960794b228680c4e8643c7ffb07acbe9284b47', 'mbedtls/3.6.3'),
    Path('runtime/lib/libssh.4.10.1.dylib'): PemEvidence(
        (310426, 310458, 311391),
        '63abfec7794156394d79f04a116880438a3db3214032d3ac3ee12ecbe891a261',
        '27a3ca7abecff8840e1a89ae883962baf16eee47eef4e4ff5d8af28a56688ed3', 'libssh/0.11.1'),
}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def verify_pem(app, relative, offsets):
    """Accept only exact upstream bytes at every recorded location. Never log a match."""
    evidence = REVIEWED_PEM[relative]
    message = f'依赖的 PEM 来源或签名内容已变更，请复核 {relative}'
    resources = app / 'Contents/Resources'
    path = resources / relative

    def regular(file):
        return file.resolve() == file and file.is_file()

    require(tuple(sorted(offsets)) == evidence.offsets and regular(path) and sha(path) == evidence.packaged,
            message)
    if evidence.formula:
        original = CELLAR / evidence.formula / 'lib' / path.name
        manifest = app.parent.parent / 'native-build-inputs.json'
        require(regular(manifest), message)
        records = [row for row in json.loads(manifest.read_text()) if row['file'] == relative.as_posix()]
        require(len(records) == 1 and records[0]['actualBuildSource'] == str(original)
                and records[0]['sourceSha256'] == evidence.original, message)
    else:
        original = ROOT / relative.relative_to('app')
        engine = relative.parts[2]
        name, digest = LOCKS[engine]
        for directory in (ROOT, resources / 'app'):
            lock = directory / 'engine' / engine / name
            require(regular(lock) and sha(lock) == digest, message)
    require(regular(original) and sha(original) == evidence.original, message)
    # Include the full body of every library fixture, plus surrounding
    # context. The longest reviewed item terminates within 1,675 bytes.
    with original.open('rb') as before, path.open('rb') as after:
        for offset in offsets:
            start = max(0, offset - 64)
            before.seek(start)
            after.seek(start)
            require(before.read(4160) == after.read(4160), message)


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
    invite = re.compile(rb'ON6\.[a-z0-9.-]{1,128}\.ts\.net\.[0-9a-f]{32}\.[0-9a-f]{64}')
    api_key = re.compile(rb'\bsk-[A-Za-z0-9_-]{32,}')
    pem = re.compile(rb'-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----')
    for path in app.rglob('*'):
        relative = path.relative_to(app)
        resource = Path(*relative.parts[2:]) if relative.parts[:2] == ('Contents', 'Resources') else None
        name = path.name.lower()
        require(not (name.startswith('.env') or name.endswith(('.local.json', '.sqlite', '.sqlite3',
                     '.sqlite-wal', '.sqlite-shm', '.db', '.key', '.p12', '.pfx', '.token', '.keychain-db'))
                     or name in ('.git', '.ssh', '.netrc', '.git-credentials', 'auth.json', 'chatgpt-auth.json',
                                 'model-providers.json', 'spark-api.json', 'operation.json', 'credentials.json',
                                 'friends-beta.json')), f'发现本地数据或旧通道标记 {relative}')
        if resource in REVIEWED_PEM:
            require(not path.is_symlink() and path.is_file(), f'依赖的 PEM 来源路径异常 {relative}')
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
        offsets = set()
        message = f'疑似包含凭据 {relative}'
        with path.open('rb') as stream:
            while block := stream.read(1024 * 1024):
                data = tail + block
                require(not any(p in data for p in blocked), f'残留构建账户路径 {relative}')
                if b'ON6.' in data:
                    require(not invite.search(data), message)
                if b'sk-' in data:
                    require(not api_key.search(data), message)
                if b'PRIVATE KEY-----' in data:
                    for match in pem.finditer(data):
                        offset = stream.tell() - len(data) + match.start()
                        require(resource in REVIEWED_PEM and offset in REVIEWED_PEM[resource].offsets, message)
                        offsets.add(offset)  # Overlapping reads may see the same marker twice.
                if name == '.npmrc':
                    require(not re.search(rb'(?i)(?:_auth(?:token)?|_password)\s*=', data),
                            f'包管理器配置可能包含凭据 {relative}')
                tail = data[-512:]
        if resource in REVIEWED_PEM:
            verify_pem(app, resource, offsets)


def verify(app):
    manifest, _ = CHECK['metadata'](app, BUILD['CANDIDATE'])
    require(manifest.get('dataProfiles') == list(HELPERS) and manifest.get('developerID') is False
            and manifest.get('notarized') is False, '请先用 --candidate 构建并验收统一版')
    require('browserNative' in manifest, '请先用 --candidate 重新构建带浏览器本机助手的统一版')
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
                         app / 'Contents/Resources/runtime' / BUILD['BROWSER_HOST'],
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
