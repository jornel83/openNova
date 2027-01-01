"""Compile only small temporary helpers. No registration, browser or user profile."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('builder', Path(__file__).parents[1] / 'build.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
ID = 'cmdbmkpmhcgehnhjgdmhlogjlciapmnd'
ORIGIN = 'chrome-extension://' + ID + '/'
SOURCE = Path('packaging/macos/BrowserNative.c')


@unittest.skipUnless(sys.platform == 'darwin' and os.uname().machine == 'arm64', 'macOS arm64 only')
class NativeBrowserTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.resources = root / 'Test Browser/Contents/Resources'
        self.code = self.resources / 'app'
        self.binary = self.resources / 'runtime' / builder.BROWSER_HOST
        self.binary.parent.mkdir(parents=True)
        self.entry = self.code / builder.BROWSER_ENTRY
        self.entry.parent.mkdir(parents=True)
        self.entry.write_text('inert worker')
        self.entry.chmod(0o600)
        self.source = self.code / SOURCE
        self.source.parent.mkdir(parents=True)
        self.node = self.binary.with_name('node')
        self.enterContext(patch.object(builder, 'RUNTIME', self.resources / 'runtime'))
        self.enterContext(patch.object(builder, 'CODE', self.code))

    def compile(self, *, relocate=False, mock_chrome=False):
        # Test-only substitutions in disposable C sources. The shipped binary
        # accepts neither a configurable root nor an alternate parent identity.
        source = (builder.ROOT / SOURCE).read_text()
        if relocate:
            source = source.replace('/Applications/OpenNova.app/Contents/Resources', str(self.resources))
        if mock_chrome:
            source = source.replace('SecCodeCheckValidity(parent, kSecCSDefaultFlags, requirement)',
                                    '(parent && requirement ? errSecSuccess : errSecParam)')
        self.source.write_text(source)
        builder.compile_browser_native()
        builder.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', '--options', 'runtime',
                     self.binary], stderr=subprocess.PIPE)

    def node_fixture(self):
        # Echo the synthetic frame only if the child receives exactly the
        # expected invocation, parent image, stdio, sanitized environment and cwd.
        stub = self.code / 'fixture.c'
        stub.write_text(r'''
#include <libproc.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
int main(int argc, char **argv) {
    char path[PROC_PIDPATHINFO_MAXSIZE], data[128];
    if (argc != 3 || strcmp(argv[0], "NODE_PATH") || strcmp(argv[1], "ENTRY_PATH") ||
        strcmp(argv[2], "SOURCE_ORIGIN") || !getcwd(path, sizeof(path)) || strcmp(path, "/") ||
        proc_pidpath(getppid(), path, sizeof(path)) <= 0 || strcmp(path, "PARENT_PATH") ||
        getenv("HOME") || getenv("NODE_OPTIONS") || getenv("OPENNOVA_DATA_PROFILE") ||
        getenv("HTTPS_PROXY") || strcmp(getenv("PATH"), "/usr/bin:/bin") || umask(077) != 077)
        return 2;
    ssize_t n = read(0, data, sizeof(data));
    return n <= 0 || write(1, data, n) != n;
}
'''.replace('NODE_PATH', str(self.node)).replace('ENTRY_PATH', str(self.entry))
            .replace('SOURCE_ORIGIN', ORIGIN).replace('PARENT_PATH', str(self.binary)))
        builder.run(['/usr/bin/xcrun', 'clang', stub, '-o', self.node])

    def invoke(self, *args, allow=False):
        frame = b'\x02\x00\x00\x00{}'
        result = subprocess.run([self.binary, *args], input=frame, timeout=5,
                                capture_output=True, cwd=self.resources,
                                env={'PATH': '/foreign', 'HOME': str(self.code), 'HTTPS_PROXY': 'invalid',
                                     'NODE_OPTIONS': '--invalid', 'OPENNOVA_DATA_PROFILE': 'beta'})
        self.assertEqual(result.returncode, 0 if allow else 1, result.stderr)
        self.assertEqual(result.stdout, frame if allow else b'')
        self.assertEqual(result.stderr, b'')

    def test_only_trusted_parent_and_exact_origin_reach_the_child(self):
        self.node_fixture()
        self.compile()
        self.invoke(ORIGIN)  # Not installed in the allowed location.
        self.compile(relocate=True)
        self.invoke(ORIGIN)  # Python is not signed Google Chrome.
        self.compile(relocate=True, mock_chrome=True)
        for args in ([], ['chrome-extension://' + 'a' * 32 + '/'], [ORIGIN + '?site=foo'], [ORIGIN, '--extra']):
            self.invoke(*args)
        self.invoke(ORIGIN, allow=True)
        self.entry.chmod(0o666)
        self.invoke(ORIGIN)
        self.entry.chmod(0o600)
        backup = self.entry.rename(self.entry.with_suffix('.old'))
        self.entry.symlink_to(backup)
        self.invoke(ORIGIN)
        self.entry.unlink()
        os.link(backup, self.entry)
        self.invoke(ORIGIN)

    def test_check_signed_binary_and_identity_without_starting_it(self):
        self.compile()
        # Also check the real worker once the extension-side changes are in
        # this checkout. A stand-alone Infra checkout still has the old worker.
        source = builder.ROOT / 'extensions/browser'
        if (source / 'bridge-worker.mjs').exists():
            builder.verify_browser_worker(source)
        extension = self.code / 'extensions/browser'
        extension.mkdir(parents=True)
        guide = self.source.parent / '浏览器扩展安装说明.txt'
        entry, worker, session, access, site = (extension / name for name in (
            'service-worker.mjs', 'bridge-worker.mjs', 'bridge-session.mjs', 'access.mjs', 'video-site.mjs'))
        for path in (self.entry, self.entry.with_name('browser-native-wire.mjs'), guide,
                     *(extension / name for name in builder.BROWSER_FILES)):
            if path in (entry, worker, session, access, site):
                continue
            shutil.copyfile(builder.ROOT / path.relative_to(self.code), path)
            path.chmod(0o600)
        # Synthetic worker and transport. No Chrome APIs execute during preflight.
        entry.write_text("""import * as identity from './native-id.mjs';
import {startBridgeWorker} from './bridge-worker.mjs';
startBridgeWorker(chrome,{identity});""")
        worker.write_text("""import {discover} from './access.mjs';
import {bridgeSession} from './bridge-session.mjs';
export function startBridgeWorker(api,{identity}){
  return discover(api,identity).then(config=>bridgeSession(api,config));
}""")
        session.write_text("""import {discover} from './access.mjs';
export function bridgeSession(api,config){return config;}""")
        access.write_text("""import {observationSite} from './video-site.mjs';
export async function discover(api,{NATIVE_HOST}){
  return api.runtime.sendNativeMessage(NATIVE_HOST,{version:1,action:'discover'});
}""")
        site.write_text('export const observationSite=host=>host;')
        for path in (entry, worker, session, access, site):
            path.chmod(0o600)
        record = builder.browser_native_record(self.resources)
        self.assertEqual(record['extensionId'], ID)
        self.assertEqual(record['files'][builder.BROWSER_ENTRY], builder.sha(self.entry))
        manifest = extension / 'manifest.json'
        original = json.loads(manifest.read_text())
        for overrides in ({'key': 'AAAA'}, {'permissions': []}, {'background': {}}, {'version': '0.3.9'}):
            manifest.write_text(json.dumps({**original, **overrides}))
            with self.assertRaisesRegex(RuntimeError, '身份'):
                builder.browser_native_record(self.resources)
        manifest.write_text(json.dumps(original))
        for path in (worker, session, access, site, extension / 'dom.mjs', extension / 'content.js', extension / 'short-video-ui.mjs'):
            with self.subTest(missing=path.name):
                absent = path.rename(path.with_suffix('.absent'))
                with self.assertRaisesRegex(RuntimeError, '缺失'):
                    builder.browser_native_record(self.resources)
                absent.rename(path)
        for path, stale in ((entry, "import {createWindowManager} from './windows.mjs';"),
                            (entry, entry.read_text().split('startBridgeWorker(chrome')[0]),
                            (worker, worker.read_text().split('return discover')[0]),
                            (worker, worker.read_text().replace('bridgeSession(api,config)', 'config')),
                            (session, session.read_text().replace('export function', 'function')),
                            (worker, worker.read_text() + "\nimport {extra} from './missing.mjs';"),
                            (access, access.read_text().replace('sendNativeMessage', 'sendMessage')),
                            (access, access.read_text().replace("action:'discover'", "action:'other'")),
                            (site, 'export const canObserveVideo=()=>false;')):
            with self.subTest(stale=path.name):
                saved = path.read_text()
                path.write_text(stale)
                with self.assertRaisesRegex(RuntimeError, '扩展'):
                    builder.browser_native_record(self.resources)
                path.write_text(saved)
        guide.unlink()
        with self.assertRaisesRegex(RuntimeError, '缺失'):
            builder.browser_native_record(self.resources)
