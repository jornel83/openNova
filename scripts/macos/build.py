#!/usr/bin/env python3
"""Build an internal arm64 macOS app from the current OpenNova working tree.

The build never reads local configuration or user account data. Build inputs may
include uncommitted source changes. Runtime tools are staged independently of
the developer's Homebrew installation; target machines do not run installers.
"""
import argparse
import base64
from contextlib import contextmanager
from datetime import date, datetime
import fcntl
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
CUA_NATIVE = Path('engine/harness/packages/computer-use/cua-macos/native')
CUA_OUTPUT = ROOT / 'output/macos/computer-use/bundles.noindex'
CUA_PLATFORM = 'darwin-arm64'
PRACTICE = 'OpenNova Practice.app'
PRACTICE_ID = 'local.opennova.computer-practice'
INTERNAL = 'internal'
CANDIDATE = 'workbench-candidate'
TRIAL = 'workbench-trial'
WORKBENCH_BUILD = '85'
STAGE = Path('stage.noindex/OpenNova.payload')
BROWSER_HOST = 'bin/opennova-browser-native'
BROWSER_ENTRY = 'services/runtime/browser-native.mjs'
# Distinct entry points include scripts injected by Chrome, not only worker imports.
BROWSER_FILES = (
    'manifest.json', 'native-id.mjs', 'service-worker.mjs', 'bridge-worker.mjs', 'bridge-session.mjs',
    'access.mjs', 'connection.mjs',
    'content.js', 'dom.mjs', 'pages.mjs', 'windows.mjs', 'options.html', 'options.mjs',
    'short-video.html', 'short-video-ui.mjs', 'short-video-observe.mjs', 'short-video-window.mjs',
    'video-session.mjs', 'video-player.mjs', 'video-site.mjs',
)
PROFILE_HELPERS = {
    'main': ('output/bin/siwc-keychain', None),
    'beta': ('output/bin/siwc-keychain-beta', 'FRIENDS_BETA'),
    'test': ('output/bin/siwc-keychain-test', 'TEST_PROFILE'),
}
PROFILE_SERVICES = {
    'main': b'OpenNova.SIWC.Probe',
    'beta': b'local.opennova.friends-beta.device-key',
    'test': b'local.opennova.test.device-key',
}


@contextmanager
def exclusive(directory):
    """Lock the directory itself. No stale lock file after a killed build."""
    if directory.resolve() != directory:
        raise ValueError(f'目录不能经过符号链接 {directory}')
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError(f'已有打包或安装任务正在使用 {directory}') from None
        yield
    finally:
        os.close(fd)


def configure_output(channel=INTERNAL):
    global OUT, APP, RESOURCES, CODE, RUNTIME, BIN, CACHE
    OUT = ROOT / 'output/macos'
    if channel != INTERNAL:
        OUT = OUT / channel
    # A signed bundle doesn't need the .app extension until installation.
    APP = OUT / STAGE
    RESOURCES = APP / 'Contents/Resources'
    CODE = RESOURCES / 'app'
    RUNTIME = RESOURCES / 'runtime'
    BIN = RUNTIME / 'bin'
    CACHE = OUT / 'cache'


configure_output()
NODE_VERSION = '24.24.0'
FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'
FACE_SHA256 = '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff'
FACE_WHEEL = ('https://files.pythonhosted.org/packages/aa/c2/439e948d2a9a542498aee5d8fa3fb91ac6f4478be5d502f0c78ca3fb2333/'
              'mediapipe-0.10.35-py3-none-macosx_11_0_arm64.whl')
FACE_WHEEL_SHA256 = '3b31376f34ca3665e34b834565996464cd66c9c91316e914fa7f149c891ce7ac'
NODE_SHA256 = 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14'
VAD_SHA256 = '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3'
VAD_REV = '1e261b036686cd0017d500ee96acd1c4ba572a9d'
MACH_MAGIC = {b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe', b'\xca\xfe\xba\xbe', b'\xca\xfe\xba\xbf'}


def run(args, **kwargs):
    return subprocess.run([str(x) for x in args], check=True, **kwargs)


def capture(args, **kwargs):
    return subprocess.check_output([str(x) for x in args], text=True, **kwargs).strip()


def sha(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def copy(source, target):
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_symlink():
        target.unlink()
    elif target.exists():
        target.chmod(target.stat().st_mode | 0o200)
    shutil.copy2(source, target)
    return target


def fetch(url, target, expected=None):
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.is_file() or expected and sha(target) != expected:
        temporary = target.with_suffix('.download')
        run(['/usr/bin/curl', '--fail', '--location', '--retry', '2', '--connect-timeout', '20',
             '--max-time', '300', '--silent', '--show-error', url, '-o', temporary])
        if expected and sha(temporary) != expected:
            raise RuntimeError('Download checksum mismatch: ' + target.name)
        temporary.replace(target)
    return target


def macho(path):
    if not path.is_file() or path.is_symlink():
        return False
    with path.open('rb') as stream:
        return stream.read(4) in MACH_MAGIC


def system_artifact(root):
    """The platform package is a workspace: pnpm staging does not copy its bin/."""
    package = Path(root) / 'engine/harness/native/system/packages/darwin-arm64'
    metadata = package / 'prebuilds.json'
    try:
        manifest = json.loads(metadata.read_text())
    except (OSError, ValueError) as error:
        raise RuntimeError('Missing/invalid macOS system prebuild manifest: ' + str(metadata)) from error
    required = {'tool': 'flock', 'kind': 'node-api', 'napi': 8, 'path': 'bin/system.node'}
    if manifest.get('platform') != 'darwin-arm64' or required not in manifest.get('binaries', []):
        raise RuntimeError('Unsupported macOS system prebuild manifest: ' + str(metadata))
    binary = package / required['path']
    if not binary.is_file() or binary.is_symlink() or not macho(binary):
        raise RuntimeError('Required macOS native lock binary missing/invalid: ' + str(binary)
                           + '; build the Harness darwin-arm64 system prebuild before packaging.')
    return binary


def verify_system_artifact(root):
    binary = system_artifact(root)
    run(['/usr/bin/lipo', binary, '-verify_arch', 'arm64'], stdout=subprocess.DEVNULL)
    run(['/usr/bin/codesign', '--verify', '--strict', binary])
    return binary


def cua_application(directory):
    """Read the same immutable generation as the macOS provider, checking all signed bytes."""
    receipt = directory / 'current.json'
    if directory.is_symlink() or receipt.is_symlink() or not receipt.is_file():
        raise RuntimeError('Missing/unsafe Computer Use receipt: ' + str(receipt))
    record = json.loads(receipt.read_text())
    if not isinstance(record, dict) or set(record) != {'bundle'} or not isinstance(record['bundle'], str) \
            or not re.fullmatch('[a-f0-9]{64}', record['bundle']):
        raise RuntimeError('Invalid Computer Use generation: ' + str(receipt))
    application = directory / record['bundle'] / 'DSH Computer Use.app'
    if application.parent.is_symlink() or application.is_symlink() or not application.is_dir():
        raise RuntimeError('Missing/unsafe Computer Use application: ' + str(application))
    digest = runpy.run_path(str(ROOT / CUA_NATIVE / 'build_app.py'))['bundle_digest']
    if digest(application) != record['bundle']:
        raise RuntimeError('Computer Use bundle digest mismatch: ' + str(application))
    return application


def verify_application(application, identifier, executable, companion=None):
    """Check the two independent applications without starting either or asking for permissions."""
    contents = application / 'Contents'
    info = plistlib.loads((contents / 'Info.plist').read_bytes())
    if application.is_symlink() or info.get('CFBundleIdentifier') != identifier or info.get('CFBundleExecutable') != executable:
        raise RuntimeError('Unexpected nested application identity: ' + str(application))
    binaries = [contents / 'MacOS' / executable]
    if companion:
        binaries.append(contents / 'Helpers' / companion)
    for binary in binaries:
        if not macho(binary) or not os.access(binary, os.X_OK):
            raise RuntimeError('Missing/invalid application binary: ' + str(binary))
        run(['/usr/bin/lipo', binary, '-verify_arch', 'arm64'], stdout=subprocess.DEVNULL)
    run(['/usr/bin/codesign', '--verify', '--deep', '--strict', application])


def verify_computer_use(directory, practice):
    helper = cua_application(directory)
    verify_application(helper, 'com.deepseek.harness.computer-use', 'dsh-cua-native', 'dsh-app-cast-helper')
    verify_application(practice, PRACTICE_ID, 'OpenNovaPractice')
    return helper, practice


def build_computer_use():
    """Local candidate only. Keep all SwiftPM scratch files and signed generations outside engine/."""
    native = ROOT / CUA_NATIVE
    scratch = CUA_OUTPUT / 'scratch'
    output = CUA_OUTPUT / CUA_PLATFORM
    CUA_OUTPUT.mkdir(parents=True, exist_ok=True)
    # The bundled upstream target hits actor-isolation errors in Swift 6 mode on
    # Xcode 16 and CLT 6.2.4. Keep diagnostics visible in Swift 5 language mode.
    run(['/usr/bin/xcrun', 'swift', 'build', '--package-path', native, '--scratch-path', scratch,
         '--configuration', 'release', '--product', 'dsh-cua-native', '--arch', 'arm64',
         '-Xswiftc', '-swift-version', '-Xswiftc', '5'])
    run([BIN / 'node' if (BIN / 'node').exists() else 'node',
         native.parents[1] / 'app-cast/native/build.mjs', '--arch', 'arm64',
         '--output-directory', scratch / 'app-cast'])
    # Use upstream's signer, receipt writer and digest format, including the
    # nested capture companion. Local signing requires no Keychain identity.
    publish = runpy.run_path(str(native / 'build_app.py'))['publish']
    with tempfile.TemporaryDirectory(dir=CUA_OUTPUT) as stage:
        # SwiftPM release binaries retain absolute source and object paths
        # in the debug map. Strip only the temporary input to upstream's
        # signer, before it computes the immutable generation receipt.
        executable = Path(stage) / 'dsh-cua-native'
        run(['/usr/bin/strip', '-S', '-o', executable, scratch / 'release/dsh-cua-native'])
        publish(executable, output, '-', native / 'Info.plist',
                scratch / 'app-cast/dsh-app-cast-helper', variant='release')
        practice = Path(stage) / PRACTICE
        executable = practice / 'Contents/MacOS/OpenNovaPractice'
        executable.parent.mkdir(parents=True)
        run(['/usr/bin/xcrun', 'swiftc', '-O', '-parse-as-library', '-target', 'arm64-apple-macos15.0',
             ROOT / 'packaging/macos/Practice.swift', '-o', executable])
        info = dict(CFBundleIdentifier=PRACTICE_ID, CFBundleName=practice.stem, CFBundleDisplayName=practice.stem,
                    CFBundleExecutable=executable.name, CFBundlePackageType='APPL', CFBundleVersion='1',
                    LSMinimumSystemVersion='15.0', NSHighResolutionCapable=True, LSMultipleInstancesProhibited=True)
        (practice / 'Contents/Info.plist').write_bytes(plistlib.dumps(info))
        run(['/usr/bin/codesign', '--force', '--sign', '-', '--options', 'runtime', '--timestamp=none', practice])
        helper, _ = verify_computer_use(output, practice)
        if (CUA_OUTPUT / PRACTICE).exists():
            shutil.rmtree(CUA_OUTPUT / PRACTICE)
        practice.rename(CUA_OUTPUT / PRACTICE)
    print('Verified Computer Use helper and practice app:', helper, CUA_OUTPUT / PRACTICE, flush=True)


def stage_computer_use(code, app):
    """Only ship the selected generation. Do not copy caches, toolchains or earlier builds."""
    source = CUA_OUTPUT / CUA_PLATFORM
    helper, practice = verify_computer_use(source, CUA_OUTPUT / PRACTICE)
    destination = code / CUA_NATIVE / 'bin' / CUA_PLATFORM
    target = app / 'Contents/Helpers' / PRACTICE
    shutil.copytree(helper, destination / helper.parent.name / helper.name)
    copy(source / 'current.json', destination / 'current.json')
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(practice, target)
    verify_computer_use(destination, target)


def dependencies(path):
    result = capture(['/usr/bin/otool', '-L', path])
    identifiers = set(line.strip() for line in capture(['/usr/bin/otool', '-D', path]).splitlines()
                      if line and not line.endswith(':'))
    return list(dict.fromkeys(line.strip().split(' (compatibility')[0]
                             for line in result.splitlines() if line.startswith('\t')
                             and line.strip().split(' (compatibility')[0] not in identifiers))


def original_dependency(dep, source, identity):
    if dep.startswith(('/System/', '/usr/lib/')):
        return None
    if dep.startswith('/'):
        return Path(dep).resolve()
    if dep.startswith('@loader_path/'):
        return (identity.parent / dep.removeprefix('@loader_path/')).resolve(strict=True)
    if dep.startswith('@rpath/'):
        tail = dep.removeprefix('@rpath/')
        commands = capture(['/usr/bin/otool', '-l', source])
        paths = re.findall(r'cmd LC_RPATH\s+cmdsize \d+\s+path (.*?) \(offset', commands)
        for value in [*paths, str(identity.parent)]:
            value = value.replace('@loader_path', str(identity.parent)).replace('@executable_path', str(identity.parent))
            candidate = Path(value) / tail
            if candidate.is_file():
                return candidate.resolve()
            if str(candidate).startswith(('/System/', '/usr/lib/')):
                return None
        raise RuntimeError('Unresolved original dylib: ' + str(identity) + ': ' + dep)
    raise RuntimeError('Unsupported original dylib path: ' + dep)


class Dylibs:
    """Copy Homebrew dynamic dependencies and rewrite only the staged binaries."""
    def __init__(self):
        self.seen = {}
        self.destinations = {}
        self.records = []
        mapping = OUT / 'compat-libs/mapping.json'
        self.compatibility = json.loads(mapping.read_text()) if mapping.exists() else {}

    def collect(self, source, target):
        identity = Path(source).resolve()
        source = Path(self.compatibility.get(str(identity), identity))
        target = Path(target)
        if identity in self.seen:
            return self.seen[identity]
        prior = self.destinations.get(target)
        if prior and prior != identity:
            raise RuntimeError('Conflicting library basename: ' + target.name)
        self.destinations[target] = identity
        self.seen[identity] = target
        if source != target.resolve():
            copy(source, target)
        for dep in dependencies(source):
            original = original_dependency(dep, source, identity)
            if original is None:
                continue
            if original == identity:
                continue
            library = RUNTIME / 'lib' / original.name
            self.collect(original, library)
            relative = os.path.relpath(library, target.parent)
            run(['/usr/bin/install_name_tool', '-change', dep, '@loader_path/' + relative, target],
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if target.suffix == '.dylib':
            run(['/usr/bin/install_name_tool', '-id', '@rpath/' + target.name, target],
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.records.append({'file': str(target.relative_to(RESOURCES)), 'source': str(identity),
                             'actualBuildSource': str(source), 'sourceSha256': sha(source)})
        return target


def face_runtime():
    """Bundle the pinned CPU task and its Python bindings, without GUI imports."""
    model = fetch(FACE_MODEL, CACHE / 'face_landmarker.task', FACE_SHA256)
    wheel = fetch(FACE_WHEEL, CACHE / Path(FACE_WHEEL).name, FACE_WHEEL_SHA256)
    copy(model, RUNTIME / 'models/face_landmarker.task')
    site = RUNTIME / 'python/lib/python3.11/site-packages'
    # Use namespace packages instead of the wheel's convenience importers.
    # No plotting, camera capture, OpenCV, or other task front ends are used.
    with zipfile.ZipFile(wheel) as archive:
        license_path = RUNTIME / 'licenses/mediapipe-LICENSE'
        license_path.parent.mkdir(parents=True, exist_ok=True)
        license_path.write_bytes(archive.read('mediapipe-0.10.35.dist-info/licenses/LICENSE'))
        for name in archive.namelist():
            if name not in ('mediapipe/tasks/c/libmediapipe.dylib', 'mediapipe/tasks/c/__init__.py',
                            'mediapipe/tasks/python/vision/face_landmarker.py'):
                if (name.endswith('/__init__.py') or
                        not re.fullmatch(r'mediapipe/tasks/python/(?:core|vision/core|components/containers)/[a-z_]+\.py', name)):
                    continue
            target = site / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read(name))


def runtime():
    BIN.mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    run([sys.executable, ROOT / 'scripts/macos/prepare-compat.py', '--output', OUT / 'compat-libs'])
    print('Preparing standalone Node and Python...', flush=True)
    archive = fetch(f'https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-darwin-arm64.tar.gz',
                    CACHE / f'node-v{NODE_VERSION}-darwin-arm64.tar.gz', NODE_SHA256)
    with tarfile.open(archive) as bundle:
        prefix = f'node-v{NODE_VERSION}-darwin-arm64'
        for name, destination in [('bin/node', BIN / 'node'), ('LICENSE', RUNTIME / 'licenses/node-LICENSE')]:
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(bundle.extractfile(prefix + '/' + name).read())
    (BIN / 'node').chmod(0o755)
    standalone = Path(capture([sys.executable, '-c', 'import sys; print(sys.base_prefix)']))
    if (standalone / 'Python').exists() or not (standalone / 'bin/python3.11').exists():
        raise RuntimeError('Run with uv-managed standalone Python 3.11, not a Framework Python.')
    python_root = RUNTIME / 'python'
    python_root.mkdir(parents=True, exist_ok=True)
    run(['/usr/bin/rsync', '-a', '--exclude', '__pycache__', '--exclude', '*.pyc',
         str(standalone) + '/', str(python_root) + '/'])
    python = python_root / 'bin/python3.11'
    uv = shutil.which('uv')
    if not uv:
        raise RuntimeError('Build requires uv.')
    lock = ROOT / 'packaging/macos/requirements.lock.txt'
    if not lock.exists():
        run([uv, 'pip', 'compile', '--python-version', '3.11', '--generate-hashes', '--no-header',
             ROOT / 'packaging/macos/requirements.in', '-o', lock], stdout=subprocess.DEVNULL)
    # This is our private copied interpreter, never the developer's installation.
    run([uv, 'pip', 'install', '--python', python, '--break-system-packages', '--require-hashes', '--only-binary', ':all:',
         '-r', lock], stdout=subprocess.DEVNULL)
    # Python's runtime is relocatable; console-script shebangs from installers are not.
    # OpenNova invokes modules through this interpreter, so drop nonessential scripts.
    for path in (python_root / 'bin').iterdir():
        if path.name not in ('python', 'python3', 'python3.11'):
            path.unlink()
    for name in ('python', 'python3', 'python3.11'):
        target = BIN / name
        if target.exists() or target.is_symlink():
            target.unlink()
        target.symlink_to('../python/bin/python3.11')
    for path in python_root.rglob('direct_url.json'):
        if 'file://' in path.read_text():
            path.unlink()
    copy(lock, RUNTIME / 'requirements.lock.txt')
    model = fetch(f'https://raw.githubusercontent.com/snakers4/silero-vad/{VAD_REV}/src/silero_vad/data/silero_vad.onnx',
                  CACHE / 'silero_vad.onnx', VAD_SHA256)
    copy(model, RUNTIME / 'models/silero_vad.onnx')
    face_runtime()
    copy(ROOT / 'tools/asr/LICENSE.silero', RUNTIME / 'licenses/silero-LICENSE')
    libs = Dylibs()
    print('Collecting FFmpeg and its dynamic libraries...', flush=True)
    for name in ('ffmpeg', 'ffprobe'):
        binary = shutil.which(name)
        if not binary:
            raise RuntimeError('Build requires ' + name)
        libs.collect(binary, BIN / name)
    # /usr/bin/git is an Xcode selector stub. Ship the real Git executable and
    # its helpers so background Git work also works without Command Line Tools.
    git_core = Path(capture(['/usr/bin/git', '--exec-path']))
    git = git_core.parents[1] / 'bin/git'
    copy(git, BIN / 'git')
    core_target = RUNTIME / 'libexec/git-core'
    core_target.mkdir(parents=True, exist_ok=True)
    for name in ('git-remote-http', 'git-remote-https', 'git-sh-setup', 'git-sh-i18n',
                 'git-sh-i18n--envsubst', 'git-credential-osxkeychain'):
        source = git_core / name
        if source.exists():
            copy(source, core_target / name)
    rg = shutil.which('rg')
    if rg:
        libs.collect(rg, BIN / 'rg')
    fontconfig = RUNTIME / 'share/fonts.conf'
    fontconfig.parent.mkdir(parents=True, exist_ok=True)
    fontconfig.write_text('<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">'
                          '<fontconfig><dir>/System/Library/Fonts</dir><dir>/Library/Fonts</dir>'
                          '<dir prefix="xdg">fonts</dir><cachedir prefix="xdg">fontconfig</cachedir></fontconfig>\n')
    # Keep dependency source records locally for rebuild/audit; no machine paths
    # are shipped in the app's public version inventory.
    (OUT / 'native-build-inputs.json').write_text(json.dumps(libs.records, indent=2) + '\n')
    license_root = RUNTIME / 'licenses/homebrew'
    for record in libs.records:
        parts = Path(record['source']).parts
        if 'Cellar' in parts:
            index = parts.index('Cellar')
            package = Path(*parts[:index + 3])
            for name in ('LICENSE', 'COPYING', 'COPYING.GPLv2', 'COPYING.GPLv3', 'COPYING.LGPLv2.1', 'COPYING.LGPLv3'):
                if (package / name).is_file():
                    copy(package / name, license_root / parts[index + 1] / name)
    print('Runtime prepared.', flush=True)


def public_version(release_date, build):
    return f'{date.fromisoformat(release_date):%y.%m%d}.{build}'


def bundle_info(channel, release_date=None):
    info = plistlib.loads((ROOT / 'packaging/macos/Info.plist').read_bytes())
    if channel in (CANDIDATE, TRIAL):
        info.update(CFBundleIdentifier='local.opennova.' + channel, CFBundleVersion=WORKBENCH_BUILD,
                    OpenNovaNativeWindows=True, NSAppTransportSecurity={'NSAllowsLocalNetworking': True})
        if channel == TRIAL:
            info.update(CFBundleName='OpenNova 试用版', CFBundleDisplayName='OpenNova 试用版')
        else:
            day = release_date or date.today().isoformat()
            info.update(OpenNovaReleaseDate=day, CFBundleShortVersionString=public_version(day, WORKBENCH_BUILD))
    elif channel != INTERNAL:
        raise ValueError('Unknown packaging channel')
    return info


def compile_keychains(channel):
    for profile, (relative, flag) in PROFILE_HELPERS.items():
        if profile != 'main' and channel != CANDIDATE:
            continue
        helper = CODE / relative
        helper.parent.mkdir(parents=True, exist_ok=True)
        run(['/usr/bin/xcrun', 'swiftc', '-O', '-target', 'arm64-apple-macos15.0',
             *(['-D', flag] if flag else []), ROOT / 'services/agent/keychain.swift', '-o', helper])


def compile_browser_native():
    run(['/usr/bin/xcrun', 'clang', '-O2', '-Wall', '-Wextra', '-Werror', '-target', 'arm64-apple-macos15.0',
         '-framework', 'Security', '-framework', 'CoreFoundation', CODE / 'packaging/macos/BrowserNative.c',
         '-o', RUNTIME / BROWSER_HOST])


def verify_browser_worker(extension):
    """Check the signed package statically. Never start a worker or import its code."""
    imports = re.compile(r"""^\s*(?:import|export)\s+(?:[^;'"]*?\bfrom\s*)?['"]([^'"]+)['"]""", re.M)
    scripts = {}
    for name in BROWSER_FILES:
        file = extension / name
        if file.resolve() != file or not file.is_file():
            raise RuntimeError('浏览器扩展文件缺失或路径异常 ' + name)
        if not name.endswith('.mjs'):
            continue
        scripts[name] = '\n'.join(line for line in file.read_text().splitlines()
                                  if not line.lstrip().startswith(('//', '/*', '*')))
        if any(not dep.startswith('./') or dep[2:] not in BROWSER_FILES for dep in imports.findall(scripts[name])):
            raise RuntimeError('浏览器扩展脚本依赖未纳入清单 ' + name)
    # The earlier 0.3 worker is a valid module but supports only manual pairing.
    # A new manifest/key or an unreferenced access.mjs does not upgrade that worker.
    entry, worker = scripts['service-worker.mjs'], scripts['bridge-worker.mjs']
    session, access = scripts['bridge-session.mjs'], scripts['access.mjs']
    if (not {'./native-id.mjs', './bridge-worker.mjs'}.issubset(imports.findall(entry))
            or not re.search(r'\bstartBridgeWorker\s*\(\s*chrome\s*,', entry)
            or not {'./access.mjs', './bridge-session.mjs'}.issubset(imports.findall(worker))
            or not re.search(r'\bexport\s+function\s+startBridgeWorker\s*\(', worker)
            or not re.search(r'\bdiscover\s*\(\s*api\s*,\s*identity\s*\)', worker)
            or not re.search(r'\bbridgeSession\s*\(', worker)
            or not re.search(r'\bexport\s+function\s+bridgeSession\s*\(', session)
            or './access.mjs' not in imports.findall(session)
            or './video-site.mjs' not in imports.findall(access)
            or not re.search(r'\bexport\s+async\s+function\s+discover\s*\(', access)
            or not re.search(r"""\.runtime\.sendNativeMessage\s*\(\s*NATIVE_HOST\s*,\s*\{\s*version:\s*1\s*,\s*action:\s*['"]discover['"]\s*\}\s*\)""", access)
            or not re.search(r'\bexport\s+(?:const|function)\s+observationSite\b', scripts['video-site.mjs'])):
        raise RuntimeError('浏览器扩展缺少本机发现或站点权限接线')


def browser_native_record(resources):
    """Validate the signed host and the packaged extension without launching either."""
    code = resources / 'app'
    helper = resources / 'runtime' / BROWSER_HOST
    required = [BROWSER_ENTRY, 'services/runtime/browser-native-wire.mjs', 'packaging/macos/浏览器扩展安装说明.txt',
                *('extensions/browser/' + name for name in BROWSER_FILES)]
    for path in [helper, *(code / name for name in required)]:
        if (path.resolve() != path or not path.is_file() or not path.stat().st_size
                or path.stat().st_nlink != 1 or path.stat().st_mode & 0o022):
            raise RuntimeError('浏览器桥接组件缺失或路径、权限异常 ' + str(path.relative_to(resources)))
    if not macho(helper) or not os.access(helper, os.X_OK):
        raise RuntimeError('浏览器本机助手不可执行')
    run(['/usr/bin/codesign', '--verify', '--strict', helper], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    extension = code / 'extensions/browser'
    manifest = json.loads((extension / 'manifest.json').read_text())
    key = base64.b64decode(manifest['key'], validate=True)
    identity = hashlib.sha256(key).hexdigest()[:32].translate(
        str.maketrans('0123456789abcdef', 'abcdefghijklmnop'))
    constants = (extension / 'native-id.mjs').read_text()
    host = 'local.opennova.browser'
    version = manifest.get('version')
    if (not isinstance(version, str) or not re.fullmatch(r'(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){0,3}', version)
            or tuple(map(int, version.split('.'))) < (0, 4) or any(int(n) > 65535 for n in version.split('.'))
            or manifest.get('manifest_version') != 3 or 'nativeMessaging' not in manifest.get('permissions', [])
            or manifest.get('background', {}).get('type') != 'module'
            or manifest.get('background', {}).get('service_worker') != 'service-worker.mjs'
            or manifest.get('options_page') != 'options.html'
            or not re.search(rf"""^export const EXTENSION_ID\s*=\s*['"]{identity}['"];""", constants, re.M)
            or not re.search(rf"""^export const NATIVE_HOST\s*=\s*['"]{re.escape(host)}['"];""", constants, re.M)
            or f'chrome-extension://{identity}/\0'.encode() not in helper.read_bytes()):
        raise RuntimeError('浏览器扩展身份或本机通信配置不符')
    verify_browser_worker(extension)
    return {'version': 1, 'host': host, 'extensionId': identity,
            'files': {name: sha(code / name) for name in required}}


def verify_keychains(code, artifacts):
    hashes = set()
    for profile, (relative, _) in PROFILE_HELPERS.items():
        helper = code / relative
        if helper.resolve() != helper or not macho(helper) or not os.access(helper, os.X_OK) or \
                sha(helper) != artifacts.get(relative) or artifacts[relative] in hashes:
            raise RuntimeError('数据空间钥匙串助手缺失、重复或与签名清单不一致 ' + relative)
        # Signing and executable names can change a digest even when a
        # missing Swift condition routed two helpers to the same key.
        binary = helper.read_bytes()
        if [name for name, service in PROFILE_SERVICES.items() if service in binary] != [profile]:
            raise RuntimeError('数据空间钥匙串服务不匹配 ' + relative)
        hashes.add(artifacts[relative])


def record_artifacts(channel):
    # Add only packaged helpers. A source build and archived editions still use one helper.
    extra = [path for path, flag in PROFILE_HELPERS.values() if flag and channel == CANDIDATE]
    run([BIN / 'node', '--input-type=module', '-e',
         "import {buildArtifacts,recordBuild} from './scripts/build-record.mjs';"
         "recordBuild(process.cwd(),buildArtifacts().concat(" + json.dumps(extra) + "));"], cwd=CODE)
    if channel == CANDIDATE:
        verify_keychains(CODE, json.loads((CODE / 'output/build/manifest.json').read_text())['artifacts'])


def clean_generated_paths():
    """Remove known build-machine references before signing. Never modify first-party sources."""
    lib = RUNTIME / 'python/lib/libpython3.11.dylib'
    if lib.parent.resolve() != lib.parent or CODE.resolve() != CODE:
        raise RuntimeError('暂存目录中的运行时路径不能经过符号链接')
    if lib.is_file() and not lib.is_symlink():
        ids = capture(['/usr/bin/otool', '-D', lib]).splitlines()[1:]
        if any(value.strip().startswith('/Users/') for value in ids):
            run(['/usr/bin/install_name_tool', '-id', '@rpath/' + lib.name, lib])
    for root, suffix in ((RUNTIME / 'python', '*.py'), (CODE, '*.js')):
        for path in root.rglob(suffix):
            if path.is_symlink() or not path.is_file():
                continue
            if root == CODE:
                parts = path.relative_to(CODE).parts
                if 'node_modules' not in parts and not (parts[0] == 'engine' and ('lib' in parts or 'dist' in parts)):
                    continue
            raw = path.read_bytes()
            if b'/Users/' in raw:
                cleaned = re.sub(rb'/Users/[^/\s"\x27]+/(?=\.local/share/uv/python/|Documents/work/project/)',
                                 b'/Users/build/', raw)
                if cleaned != raw:
                    path.chmod(path.stat().st_mode | 0o200)
                    path.write_bytes(cleaned)


def assemble(channel=INTERNAL):
    candidate = channel in (CANDIDATE, TRIAL)
    # Fail before changing staging when the ignored native build output is absent.
    system_binary = verify_system_artifact(ROOT)
    if channel == CANDIDATE:
        verify_browser_worker(ROOT / 'extensions/browser')
    if candidate:
        build_computer_use()
    if CODE.is_symlink():
        raise RuntimeError('Staging code directory must not be a symlink.')
    if CODE.exists():
        shutil.rmtree(CODE)
    CODE.mkdir(parents=True, exist_ok=True)
    print('Staging current source and built engine artifacts...', flush=True)
    directories = ['engine', 'services', 'tools', 'scripts', 'skills', 'extensions', 'patches', 'packaging']
    excluded = ['node_modules', '.git', '.env*', '*.local.json', '.DS_Store', '__pycache__', '*.pyc',
                '.venv', '.cache', '.pytest_cache', '*.log', 'snapshots', 'tests', 'test', '.agents', '.claude',
                'website', 'benchmarks', 'coverage', '.dsh-build', '*.tsbuildinfo']
    # Only Git-visible source plus an explicit build-output allowlist can ship.
    # Copying directories wholesale could accidentally include ignored state.
    raw = subprocess.check_output(['/usr/bin/git', 'ls-files', '--cached', '--others',
                                   '--exclude-standard', '-z', '--', *directories], cwd=ROOT)
    names = {name.decode() for name in raw.split(b'\0') if name}
    for pattern in ['engine/harness/apps/*/{kind}/**/*',
                    'engine/harness/packages/*/*/{kind}/**/*',
                    'engine/harness/vendor/*/{kind}/**/*',
                    'engine/harness/vendor/im/*/{kind}/**/*',
                    'engine/harness/native/system/packages/*/{kind}/**/*',
                    'engine/siwc/packages/local/{kind}/**/*']:
        for kind in ('lib', 'dist', 'prebuilds'):
            names.update(str(path.relative_to(ROOT)) for path in ROOT.glob(pattern.format(kind=kind))
                         if path.is_file() or path.is_symlink())
    names.add(str(system_binary.relative_to(ROOT)))
    for name in sorted(names):
        source = ROOT / name
        if any(fnmatch.fnmatch(part, pattern) for part in Path(name).parts for pattern in excluded):
            continue
        if not source.exists() and not source.is_symlink():
            continue
        target = CODE / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_symlink():
            if not source.resolve().is_relative_to(ROOT):
                raise RuntimeError('External source symlink: ' + name)
            target.symlink_to(os.readlink(source))
        elif source.is_file():
            copy(source, target)
    for name in ('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'upstream.lock.json',
                 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'start.command'):
        if (ROOT / name).exists():
            copy(ROOT / name, CODE / name)
    (CODE / 'config').mkdir(exist_ok=True)
    for source in (ROOT / 'config').glob('*.example.json'):
        copy(source, CODE / 'config' / source.name)
    run([BIN / 'node', ROOT / 'scripts/macos/stage-node.mjs', '--source', ROOT, '--target', CODE])
    verify_system_artifact(CODE)
    if candidate:
        stage_computer_use(CODE, APP)
    for path in CODE.rglob('*'):
        if path.is_file() and path.name in ('.modules.yaml', '.pnpm-workspace-state-v1.json', '.package-lock.json'):
            path.unlink()
    root_shims = CODE / 'node_modules/.bin'
    if root_shims.exists():
        shutil.rmtree(root_shims)
    # Build tooling belongs on the build machine, not in the installed closure.
    run([BIN / 'node', ROOT / 'services/bot/web/build.mjs'], cwd=ROOT)
    shutil.copytree(ROOT / 'output/bot/web', CODE / 'output/bot/web', dirs_exist_ok=True)
    # Runtime helper paths are stable. Sources remain available for executor hashes.
    compile_jobs = {
        'opennova-audio': ['tools/voice/native/PlaybackQueue.swift', 'tools/voice/native/AudioDevices.swift', 'tools/voice/native/AudioBridge.swift'],
        'opennova-active-document': ['tools/desktop/active-document.swift'],
        'opennova-pdf-pages': ['tools/documents/read_pdf_pages.swift'],
        'opennova-portrait-geometry': ['skills/aesthetic-video-workflow/scripts/portrait_geometry.swift'],
        'opennova-model-document': ['tools/documents/model_document.swift'],
        'opennova-pdf-evidence': ['tools/documents/pdf_evidence.swift'],
        'opennova-generate-pdf': ['tools/documents/generate_pdf.swift'],
    }
    for name, sources in compile_jobs.items():
        print('Compiling ' + name, flush=True)
        run(['/usr/bin/xcrun', 'swiftc', '-O', '-target', 'arm64-apple-macos15.0',
             *[ROOT / source for source in sources], '-o', BIN / name])
    if channel == CANDIDATE:
        compile_browser_native()
        for source, name in [('UpgradeProgress.swift', 'opennova-upgrade-progress'),
                             ('ProjectTrash.swift', 'opennova-project-trash')]:
            run(['/usr/bin/xcrun', 'swiftc', '-O', '-parse-as-library', '-target', 'arm64-apple-macos15.0',
                 ROOT / 'packaging/macos' / source, '-o', BIN / name])
    compile_keychains(channel)
    executable = APP / 'Contents/MacOS/OpenNova'
    executable.parent.mkdir(parents=True, exist_ok=True)
    run(['/usr/bin/xcrun', 'swiftc', '-O', '-parse-as-library', '-target', 'arm64-apple-macos15.0',
         ROOT / 'packaging/macos/Launcher.swift', ROOT / 'packaging/macos/ProductWindows.swift', '-o', executable])
    (APP / 'Contents/Info.plist').write_bytes(plistlib.dumps(bundle_info(channel)))
    run(['/usr/bin/swift', ROOT / 'packaging/macos/make-icon.swift', RESOURCES / 'OpenNova.icns'])
    print('App assembled.', flush=True)


def finalize(channel=INTERNAL):
    print('Auditing relocatability and applying local signatures...', flush=True)
    system_artifact(CODE)
    info = plistlib.loads((APP / 'Contents/Info.plist').read_bytes())
    if info != bundle_info(channel, info.get('OpenNovaReleaseDate')):
        raise RuntimeError('Staged metadata does not match channel/build. Run assemble for this channel first.')
    candidate = info.get('OpenNovaNativeWindows', False)
    nested = (CODE / CUA_NATIVE / 'bin' / CUA_PLATFORM, APP / 'Contents/Helpers' / PRACTICE)
    sealed = verify_computer_use(*nested) if candidate else ()
    if channel == CANDIDATE:
        clean_generated_paths()
    native = [path for path in APP.rglob('*') if macho(path)]
    libs = Dylibs()
    for name in ('ffmpeg', 'ffprobe'):
        libs.collect(shutil.which(name), BIN / name)
    for original in libs.compatibility:
        libs.collect(original, RUNTIME / 'lib' / Path(original).name)
    compatibility_licenses = OUT / 'compat-libs/licenses'
    if compatibility_licenses.exists():
        shutil.copytree(compatibility_licenses, RUNTIME / 'licenses/macos15-bottles', dirs_exist_ok=True)
    for path in native:
        if any(path.is_relative_to(bundle) for bundle in sealed):
            continue
        if any(dep.startswith('/') and not dep.startswith(('/System/', '/usr/lib/')) for dep in dependencies(path)):
            libs.collect(path, path)
    for path in APP.rglob('*'):
        if path.is_symlink():
            resolved = path.resolve()
            if not resolved.is_relative_to(APP.resolve()) or not resolved.exists():
                raise RuntimeError('External/broken symlink in app: ' + str(path.relative_to(APP)))
    native = [path for path in APP.rglob('*') if macho(path)]
    deployment = {}
    for path in native:
        external = [dep for dep in dependencies(path) if dep.startswith('/') and not dep.startswith(('/System/', '/usr/lib/'))]
        if external:
            raise RuntimeError('External native dependency: ' + str(path) + ': ' + repr(external))
        commands = capture(['/usr/bin/xcrun', 'vtool', '-show-build', path])
        versions = re.findall(r'\bminos\s+(\d+(?:\.\d+)+)', commands)
        versions += re.findall(r'cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version (\d+(?:\.\d+)+)', commands)
        if any(tuple(map(int, value.split('.'))) > (15, 0, 0) for value in versions):
            raise RuntimeError('Native binary requires newer macOS: ' + str(path.relative_to(APP)) + ': ' + ','.join(versions))
        deployment[str(path.relative_to(APP))] = versions
        # Audit dependencies and minimum OS above, but preserve nested signatures.
        if any(path.is_relative_to(bundle) for bundle in sealed):
            continue
        hardened = ['--options', 'runtime'] if path == RUNTIME / BROWSER_HOST else []
        run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', *hardened, path],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    probe_env = {**os.environ, 'DYLD_BIND_AT_LAUNCH': '1', 'PATH': str(BIN) + ':/usr/bin:/bin'}
    for name in ('ffmpeg', 'ffprobe'):
        run([BIN / name, '-version'], env=probe_env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    # The loader dynamically resolves a platform package through pnpm's hoisted
    # production aliases; checking CLI --help alone does not exercise that path.
    run([BIN / 'node', '--input-type=module', '-e',
         "import {createRequire} from 'node:module'; const require=createRequire(process.cwd()+'/engine/harness/apps/cli/package.json'); require('node-addon-require-builtin').getBindingInfo();"],
        cwd=CODE, stdout=subprocess.DEVNULL)
    verify_system_artifact(CODE)
    run([BIN / 'node', CODE / 'scripts/macos/probe-system-lock.mjs', '--code', CODE], cwd=CODE)
    record_artifacts(channel)
    version = json.loads((CODE / 'package.json').read_text())['version']
    manifest = {'product': 'OpenNova', 'version': version, 'channel': channel, 'architecture': 'arm64',
                'build': info['CFBundleVersion'], 'bundleIdentifier': info['CFBundleIdentifier'],
                'minimumMacOS': '15.0', 'node': NODE_VERSION, 'python': '3.11.15',
                'developerID': False, 'notarized': False,
                'runtimeFiles': {str(path.relative_to(RUNTIME)): sha(path) for path in RUNTIME.rglob('*')
                                 if path.is_file() and not path.is_symlink()}}
    if candidate:
        manifest['computerUse'] = {'helperBundle': sealed[0].parent.name, 'practiceBundleId': PRACTICE_ID,
                                   'signing': 'ad-hoc', 'swiftLanguageMode': '5'}
    if channel == CANDIDATE:
        manifest.update(dataProfiles=list(PROFILE_HELPERS), browserNative=browser_native_record(RESOURCES),
                        version=info['CFBundleShortVersionString'],
                        releaseDate=info['OpenNovaReleaseDate'],
                        packageVersion=version, builtAt=datetime.now().astimezone().isoformat(timespec='seconds'))
    (RESOURCES / 'release.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
    (OUT / 'deployment-targets.json').write_text(json.dumps(deployment, indent=2) + '\n')
    for path in APP.rglob('*'):
        if path.is_file() and not path.is_symlink():
            path.chmod(path.stat().st_mode | 0o200)
    run(['/usr/bin/xattr', '-cr', APP])
    run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', APP],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', APP])
    if candidate and verify_computer_use(*nested) != sealed:
        raise RuntimeError('Computer Use generation changed during packaging.')
    if channel == CANDIDATE:
        # Keep a small identity record even after staging is replaced by the next build.
        record = {key: manifest[key] for key in ('version', 'build', 'releaseDate', 'builtAt', 'channel', 'packageVersion')}
        record['sourceDigest'] = json.loads((CODE / 'output/build/manifest.json').read_text())['sourceDigest']
        record['launcherSha256'] = sha(APP / 'Contents/MacOS/OpenNova')
        history = OUT / 'releases'
        history.mkdir(exist_ok=True)
        receipt = history / f"{record['version']}-{record['launcherSha256'][:12]}.json"
        receipt.write_text(json.dumps(record, indent=2) + '\n')
        print('OpenNova ' + record['version'] + ' · ' + str(receipt), flush=True)
    print('App signature and dependency checks passed.', flush=True)


def disk_image():
    run(['/usr/bin/codesign', '--verify', '--deep', '--strict', APP])
    version = json.loads((CODE / 'package.json').read_text())['version']
    release = OUT / 'release'
    release.mkdir(parents=True, exist_ok=True)
    readme = ROOT / 'packaging/macos/安装说明.txt'
    target = release / f'OpenNova-{version}-internal-mac-arm64.dmg'
    # The legacy internal DMG alone needs a Finder-launchable app in its image.
    with tempfile.TemporaryDirectory(suffix='.noindex') as temporary:
        stage = Path(temporary)
        run(['/bin/cp', '-cR', APP, stage / 'OpenNova.app'])
        (stage / 'Applications').symlink_to('/Applications')
        copy(readme, stage / readme.name)
        run(['/usr/bin/hdiutil', 'create', '-volname', 'OpenNova 内部测试版', '-srcfolder', stage,
             '-ov', '-format', 'UDZO', target])
    run(['/usr/bin/hdiutil', 'verify', target])
    (release / 'SHA256SUMS.txt').write_text(sha(target) + '  ' + target.name + '\n')
    copy(readme, release / readme.name)
    print(str(target), flush=True)


def main():
    global WORKBENCH_BUILD
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--feature-build', type=int, help='Build number for a confirmed local main workbench upgrade.')
    parser.add_argument('--phase', choices=['runtime', 'computer-use', 'assemble', 'finalize', 'dmg', 'all'], default='all')
    variants = parser.add_mutually_exclusive_group()
    variants.add_argument('--candidate', dest='channel', action='store_const', const=CANDIDATE,
                          help='Build the native workbench .app using the existing candidate profile.')
    variants.add_argument('--trial', dest='channel', action='store_const', const=TRIAL,
                          help='Build a daily trial .app with its own bundle ID, data directory and ports.')
    parser.set_defaults(channel=INTERNAL)
    args = parser.parse_args()
    if args.feature_build is not None:
        if args.channel != CANDIDATE or args.phase != 'all' or not int(WORKBENCH_BUILD) <= args.feature_build < 2**31:
            parser.error('--feature-build requires a complete --candidate build and a current or newer build number.')
        WORKBENCH_BUILD = str(args.feature_build)
    if sys.platform != 'darwin' or capture(['/usr/bin/uname', '-m']) != 'arm64':
        parser.error('This internal builder requires Apple Silicon macOS.')
    if args.channel == TRIAL and args.phase == 'dmg':
        parser.error('The archived trial edition has no DMG target.')
    configure_output(args.channel)
    OUT.mkdir(parents=True, exist_ok=True)
    phases = {'runtime': runtime, 'assemble': lambda: assemble(args.channel), 'finalize': lambda: finalize(args.channel)}
    if args.channel == INTERNAL:
        phases['dmg'] = disk_image
    elif args.channel == CANDIDATE and args.phase == 'dmg':
        # Explicit only. A normal local upgrade must not produce a distribution image.
        phases['dmg'] = runpy.run_path(str(ROOT / 'scripts/macos/unified_dmg.py'))['create']
    with exclusive(ROOT / 'output/macos'):
        if APP.resolve() != APP or CUA_OUTPUT.resolve() != CUA_OUTPUT:
            parser.error('打包目录不能经过符号链接')
        if args.phase == 'computer-use':
            build_computer_use()
            return
        legacy = OUT / 'stage/OpenNova.app'
        if legacy.exists() or legacy.is_symlink():
            parser.error(f'请核对旧构建并将其移到 .noindex 目录内改为 .payload 后再打包。{legacy}')
        for name, callback in phases.items():
            if args.phase in (name, 'all'):
                callback()
        print(f'构建目录 {APP}')


if __name__ == '__main__':
    main()
