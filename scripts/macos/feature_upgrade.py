#!/usr/bin/env python3
"""Finish a confirmed workbench upgrade outside the process being replaced."""
from contextlib import ExitStack, closing, contextmanager, redirect_stderr, redirect_stdout
import argparse
import errno
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import select
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time


APP = Path('/Applications/OpenNova.app')
BUNDLE = 'local.opennova.workbench-candidate'
DATA = Path.home() / 'Library/Application Support/OpenNova Workbench Candidate'
BACKUPS = Path.home() / '.local/share/opennova/backups'
HISTORY = runpy.run_path(str(Path(__file__).with_name('upgrade_backup.py')))
SPACE = runpy.run_path(str(Path(__file__).with_name('upgrade_space.py')))
snapshot = HISTORY['snapshot']
PYTHON = ['python3.11', '-I', '-B']
INSTALLER = [*PYTHON, 'scripts/macos/install.py']
WEB = re.compile(r'services/bot/web/(?:[\w-]+/)*[\w-][\w.-]*\.(?:jsx|mjs|css)', re.ASCII)
BINDING = ('actionId', 'taskId', 'runId', 'reportId')
STAGES = {
    'preflight': '核对当前版本、任务、已应用的文件和磁盘空间',
    'build': '构建本机工作台',
    'package': '打包正式版',
    'verify': '校验签名并执行离线回归',
    'quit': '确认任务空闲并正常退出工作台',
    'backup': '备份并校验工作台数据与外部项目',
    'install': '预演并安装正式版',
    'restart': '启动正式版并检查服务',
    'recovery': '恢复原版本并检查工作台服务',
    'installed': '已安装并验证正式版',
}


class Stopped(RuntimeError):
    """Only controlled messages from this script may reach the UI."""


def require(ok, message):
    if not ok:
        raise Stopped(message)


def read(path):
    require(path.resolve() == path and path.is_file(), '配置或回执路径无效。')
    return json.loads(path.read_bytes())


def write(path, value):
    with tempfile.NamedTemporaryFile('w', dir=path.parent, delete=False) as out:
        try:
            json.dump(value, out, ensure_ascii=False)
            out.close()
            os.replace(out.name, path)
        except BaseException:
            Path(out.name).unlink(missing_ok=True)
            raise


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def progress_window(status):
    # The app is about to be exchanged. Run only the signed progress executable
    # from a private temporary location so it cannot pin the old application.
    resources = APP / 'Contents/Resources'
    name = 'bin/opennova-upgrade-progress'
    helper = resources / 'runtime' / name
    message = '无法打开独立升级窗口，已停止升级。请检查正式版安装文件。'
    try:
        expected = read(resources / 'release.json')['runtimeFiles'][name]
        require(helper.resolve() == helper and helper.is_file(), message)
        with tempfile.TemporaryDirectory(prefix='opennova-upgrade-') as directory:
            program = Path(directory) / helper.name
            shutil.copyfile(helper, program)
            program.chmod(0o700)
            require(digest(program) == expected, message)
            subprocess.run(['/usr/bin/codesign', '--verify', '--strict', program],
                           check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            child = subprocess.Popen([program, '--status', status, '--pid', str(os.getpid())],
                                     cwd='/', stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
            try:
                with child.stdout as pipe:
                    require(select.select([pipe], [], [], 12)[0] and os.read(pipe.fileno(), 32) == b'READY\n'
                            and child.poll() is None, message)
            except BaseException:
                if child.poll() is None:
                    child.kill()
                child.wait()
                raise
            return child
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        raise Stopped(message) from error


@contextmanager
def block_launches(root):
    # Separate from both the installer's short exchange lock and the upgrade
    # request lock. Drop this lock only when it is safe to load the bundle.
    gate = root / '.launch-lock'
    gate.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(gate, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def identity(bundle, version):
    require(bundle.resolve() == bundle, '程序路径异常。')
    info = plistlib.loads((bundle / 'Contents/Info.plist').read_bytes())
    require(info['CFBundleIdentifier'] == BUNDLE and info['CFBundleVersion'] == str(version),
            '正式版标识或版本已变化，请重新核对。')
    return digest(bundle / 'Contents/MacOS/OpenNova')


def web_files(root, files):
    """Check real regular files, including intentional deletions. Never follow aliases."""
    for item in files:
        path = root / item['path']
        expected = item['sha256']
        require(path.resolve() == path and not path.is_symlink() and
                (not os.path.lexists(path) if expected is None else path.is_file() and digest(path) == expected),
                '已应用的文件与本次升级不一致，请检查源码和构建产物。')


def require_main_profile():
    # A cold launch can open a different library under the same bundle ID.
    # Do not let the upgrade or its automatic recovery launch/quit that instance.
    message = '请将下次启动设置为主数据空间，再从主数据空间升级。'
    require(os.environ.get('OPENNOVA_DATA_PROFILE', 'main') == 'main', message)
    try:
        fd = os.open(DATA.parent / 'OpenNova Data Space', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return  # Original candidate, no profile preference.
    except OSError as error:
        raise Stopped(message) from error
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and not info.st_mode & 0o022 and info.st_size == 4 and os.read(fd, 5) == b'main', message)
    finally:
        os.close(fd)


def request_for(path):
    require_main_profile()
    base = DATA / 'feature-upgrades'
    require(path.parent.parent == base and path.name == 'request.json' and path.resolve() == path and
            path.is_file() and path.stat().st_size <= 1_000_000, '升级请求位置无效。')
    for entry in (base, path.parent, path):
        info = entry.stat()
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022, '升级请求权限异常。')
    doc = read(path)
    require(all(re.fullmatch('[a-zA-Z0-9_-]{1,100}', doc[key]) for key in BINDING) and
            path.parent.name == doc['actionId'] and re.fullmatch('[a-f0-9]{64}', doc['patchSha256']) and
            type(doc['build']) is int and 0 < doc['build'] < 2**31-1, '升级任务标识无效。')
    files = doc['files']
    require(files and len({f['path'] for f in files}) == len(files) and all(
        WEB.fullmatch(f['path']) and f['path'].lower() != 'services/bot/web/build.mjs' and
        'node_modules' not in f['path'].lower().split('/') and
        (f['sha256'] is None or re.fullmatch('[a-f0-9]{64}', f['sha256'])) for f in files),
        '升级文件清单无效。')
    return doc


def service(route):
    token = (DATA / 'bot/client.token').read_text().strip()
    with closing(http.client.HTTPConnection('127.0.0.1', 19760, timeout=5)) as conn:
        conn.request('POST', route, '{}', {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        response = conn.getresponse()
        require(response.status == 200, '本机工作台无法响应升级检查。')
        return json.loads(response.read())


def healthy(health):
    # Match the controller's readiness criteria, including the live runtime ID.
    return (isinstance(health, dict) and health.get('ready') is True and
            health.get('workspace') == str(DATA / 'Workspace') and
            isinstance(health.get('runtimeId'), str) and bool(health['runtimeId']))


def ready():
    return healthy(service('/health'))


# Compare the actual entry points returned by the freshly started profile, including
# both windows. A source receipt alone cannot tell us which web build is being served.
WEB_ENTRIES = {'/workbench': 'workbench.html', '/': 'index.html',
               **{f'/assets/{name}': 'assets/' + name for name in
                  ('workbench.js', 'workbench.css', 'app.js', 'app.css')}}


def entry_digests(root):
    web = root / 'output/bot/web'
    return {route: digest(web / name) for route, name in WEB_ENTRIES.items()}


def verify_running(version, signed, files, entries):
    # A detached Bot may continue answering HTTP after its native parent exited.
    owner = live_owner()
    require(owner is not None, '工作台控制器已退出。')
    health = service('/health')
    require(healthy(health) and
            health.get('workbenchBuild') == version and identity(APP, version) == signed,
            '重启后的版本或服务与本次安装不一致，请完全退出后重新启动正式版。')
    web_files(APP / 'Contents/Resources/app', files)
    for route, expected in entries.items():
        with closing(http.client.HTTPConnection('127.0.0.1', 19760, timeout=8)) as conn:
            conn.request('GET', route, headers={'Cache-Control': 'no-cache'})
            response = conn.getresponse()
            require(response.status == 200 and hashlib.file_digest(response, 'sha256').hexdigest() == expected,
                    '运行中的页面资源与安装包不一致，请重新启动正式版后核对。')
    end = service('/health')
    require(healthy(end) and end['runtimeId'] == health['runtimeId'] and end.get('workbenchBuild') == version,
            '检查页面期间工作台服务已变化。')
    check_native_parent(owner)


def idle(db):
    for table in ('background_task', 'background_run', 'background_job', 'opennova_ai_edit', 'opennova_image_edit'):
        busy = db.execute(f"""SELECT 1 FROM {table} WHERE COALESCE(json_extract(body,'$.status'),'') NOT IN
                           ('cancelled','completed','failed','waiting_event','waiting_input','paused','ready','interrupted') LIMIT 1""")
        require(not busy.fetchone(), '有未结束的任务，请稍后重新升级。')
    require(not db.execute("SELECT 1 FROM task_video_remote WHERE json_extract(body,'$.following')=1").fetchone(),
            '有生成任务正在跟进，请稍后重新升级。')
    require(not db.execute("""SELECT 1 FROM records WHERE kind='social_image'
                           AND json_extract(body,'$.status')='running' LIMIT 1""").fetchone(),
            '图片创作正在生成或取回结果，请稍后重新升级。')
    require(not db.execute("""SELECT 1 FROM records WHERE kind='music_job'
                           AND json_extract(body,'$.status') IN ('queued','running') LIMIT 1""").fetchone(),
            '有音乐生成任务正在跟进，请稍后重新升级。')
    require(not db.execute("""SELECT 1 FROM records WHERE kind='request' AND json_extract(body,'$.status')
                           NOT IN ('completed','cancelled','failed','interrupted')""").fetchone(),
            '有请求正在执行，请稍后重新升级。')


def validated_projects(source, doc):
    """Recheck the task after the build, and again while the profile is offline."""
    with closing(sqlite3.connect((DATA / 'bot/bridge.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        idle(db)
        task_id = doc['taskId']
        task = json.loads(db.execute('SELECT body FROM background_task WHERE id=?', (task_id,)).fetchone()[0])
        version = task.get('assignmentVersion', 1)
        require(task['runId'] == doc['runId'] and task['status'] == 'completed' and
                task.get('selfDevelopment') is True and task.get('mode') == 'edit' and
                task['sourceWorkspace'] == task['candidateReview']['source'] == str(source) and
                (task.get('closure') or {}).get('status') not in ('closing', 'closed'),
                '开发任务已变化，无法继续升级。')
        params = (task_id, doc['runId'], version)
        report = json.loads(db.execute("""SELECT body FROM team_report WHERE json_extract(body,'$.taskId')=?
            AND json_extract(body,'$.runId')=? AND json_extract(body,'$.assignmentVersion')=?
            ORDER BY json_extract(body,'$.version') DESC LIMIT 1""", params).fetchone()[0])
        gate = report['evidence']['candidateReview']
        require(report['id'] == doc['reportId'] and gate['kind'] == 'workbench-feature' and
                gate['status'] == 'passed' and gate['patchSha256'] == doc['patchSha256'],
                '验收补丁已变化，请重新确认。')
        review = db.execute("""SELECT json_extract(body,'$.status') FROM team_review WHERE
            json_extract(body,'$.taskId')=? AND json_extract(body,'$.runId')=? AND
            json_extract(body,'$.assignmentVersion')=? AND json_extract(body,'$.reportId')=?
            ORDER BY json_extract(body,'$.createdAt') DESC, rowid DESC LIMIT 1""", (*params, report['id'])).fetchone()
        require(review == ('accepted',), '当前开发成果尚未验收。')
        key = task_id if version == 1 else f'{task_id}\0assignment:{version}'
        folder = DATA / 'bot/tasks/agents' / hashlib.sha256(key.encode()).hexdigest()
        receipts = read(folder / 'applications.json')
        require(any(r['status'] == 'applied' and r.get('patchSha256') == doc['patchSha256'] and
                    [f for f in r.get('files', []) if WEB.fullmatch(f['path'])] == doc['files']
                    for r in receipts.values()), '请核对应用到原工程的回执。')
        return [json.loads(row[0]) for row in db.execute('SELECT body FROM opennova_project')]


def check_native_parent(owner, *, terminate=False):
    """Only the controller's live, identified native parent may be asked to quit."""
    require(read(DATA / 'application.lock/owner.json') == owner, '工作台已重启，请重新确认。')
    pid = owner['pid']
    require(type(pid) is int and pid > 1, '工作台进程信息无效。')
    parent = int(subprocess.check_output(['/bin/ps', '-p', str(pid), '-o', 'ppid='], timeout=5))
    require(parent > 1, '工作台主程序已退出。')
    script = f"""ObjC.import('AppKit');
    const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier({parent});
    if (ObjC.unwrap(a.bundleIdentifier) !== '{BUNDLE}' || ObjC.unwrap(a.bundleURL.path) !== '{APP}')
        throw Error('unexpected workbench');"""
    if terminate:
        script += "if (!a.terminate) throw Error('quit denied');"
    subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', '-e', script], check=True, timeout=15)


def quit_workbench(owner):
    check_native_parent(owner, terminate=True)


def live_owner():
    lock = DATA / 'application.lock'
    if not os.path.lexists(lock):
        return None
    owner = read(lock / 'owner.json')
    pid = owner['pid']
    require(type(pid) is int and 1 < pid < 2**31, '工作台进程信息无效。')
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return None  # Only the controller may remove a stale application.lock.
    return owner


def offline():
    if live_owner() is not None:
        return False
    processes = subprocess.check_output(['/bin/ps', '-axww', '-o', 'comm='], text=True)
    if any(p.strip().startswith(str(APP) + '/Contents/') for p in processes.splitlines()):
        return False
    for port in (19760, 19761):
        with socket.socket() as sock:
            sock.settimeout(0.5)
            if sock.connect_ex(('127.0.0.1', port)) == 0:
                return False
    return True


def stop_for_recovery():
    if offline():
        return
    # Do not interrupt work started while the new application was being verified.
    offline_projects()
    try:
        responsive = ready()
    except (OSError, http.client.HTTPException, json.JSONDecodeError, Stopped):
        responsive = False
    if responsive:
        require(service('/background-task-admission').get('foregroundBusy') is False,
                '工作台正在处理请求，已暂停自动恢复。')
    owner = live_owner()
    require_main_profile()
    if owner:
        quit_workbench(owner)
    else:
        # A failed controller may already have released its lock and left only
        # the native error window. Never kill a process by port or by name.
        script = f"""ObjC.import('AppKit');
        const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('{BUNDLE}');
        if (apps.count === 1) {{
            const a = apps.objectAtIndex(0);
            if (ObjC.unwrap(a.bundleURL.path) !== '{APP}' || !a.terminate) throw Error('quit denied');
        }}"""
        subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', '-e', script], check=True, timeout=15)
    wait_until(offline, 70, '工作台未完全退出，无法安全恢复。')


def wait_until(check, seconds, message):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            if check():
                return
        except (OSError, http.client.HTTPException, json.JSONDecodeError, Stopped):
            pass
        time.sleep(0.5)
    raise Stopped(message)


def archive(folder, path, source=False):
    """BSD tar keeps symlinks as links. Verify against a second independent source read."""
    excludes = SPACE['ARCHIVE_EXCLUDES'] + (SPACE['SOURCE_EXCLUDES'] if source else ())
    args = ['/usr/bin/tar', *('--exclude=' + name for name in excludes)]
    args += ['-cf', '-', '.']
    env = dict(os.environ, COPYFILE_DISABLE='1')
    with path.open('xb') as dest:
        try:
            subprocess.run(args, check=True, cwd=folder, env=env, stdout=dest, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as exc:
            if no_space(exc.stderr or b''):
                raise Stopped(FULL_DISK) from exc
            raise Stopped(f'无法写入备份 {path.name}，请检查磁盘空间及项目读取权限。') from exc
    saved = digest(path)
    with subprocess.Popen(args, cwd=folder, env=env, stdout=subprocess.PIPE) as child:
        actual = hashlib.file_digest(child.stdout, 'sha256').hexdigest()
        require(child.wait() == 0 and actual == saved, '备份与原文件不一致，已停止升级。')
    return {'directory': str(folder), 'archive': path.name, 'sha256': saved}


def archive_plan(source, projects):
    """Use precisely the same directories for estimation and for offline backup."""
    # Project paths may be registered outside Workspace. Never pull another
    # profile into the main snapshot, even via a link or a differently cased
    # name on macOS. No need to open or enumerate either sibling library.
    separate = [Path(str(DATA.parent / name).casefold()) for name in ('OpenNova Beta', 'OpenNova Test')]

    def separate_from_profiles(path):
        root = Path(os.path.abspath(path).casefold())
        require(not any(root.is_relative_to(other) or other.is_relative_to(root) for other in separate),
                '源码或外部项目与其他数据空间重叠，请检查后再升级。')

    separate_from_profiles(source)
    require(source.resolve() == source and not source.is_relative_to(BACKUPS)
            and not BACKUPS.is_relative_to(source) and (DATA / 'bot').resolve() == DATA / 'bot',
            '工作台源码、数据或备份路径异常。')
    roots, absent = {source}, []
    for project in projects:
        for location in {project.get('directory'), project.get('workspace')}:
            if not location:
                continue
            separate_from_profiles(location)
            root = Path(location).resolve()
            separate_from_profiles(root)
            if root.is_relative_to(DATA / 'bot') or root.is_relative_to(DATA / 'Workspace'):
                continue
            require(not BACKUPS.is_relative_to(root) and not root.is_relative_to(BACKUPS)
                    and not DATA.is_relative_to(root) and not root.is_relative_to(DATA),
                    '外部项目与正式版数据或备份目录重叠，请检查。')
            if not root.is_dir():
                require(project['status'] == 'archived', '外部项目目录不可用，无法完成备份。')
                absent.append(str(root))
                continue
            roots.add(root)
    entries = []
    for name in ('config', 'Workspace', 'accounts', 'auth'):
        directory = DATA / name
        if os.path.lexists(directory) or name in ('config', 'Workspace'):
            require(directory.resolve() == directory and directory.is_dir(), '工作台目录异常。')
            entries.append((directory, name + '.tar'))
    # Keep an explicit project under the source tree separate, including its own output.
    for i, root in enumerate(sorted(roots)):
        if root != source and any(other not in (root, source) and root.is_relative_to(other) for other in roots):
            continue
        entries.append((root, f'project-{i}.tar'))
    return entries, absent


FULL_DISK = '磁盘空间不足，写入失败。请释放空间后重试升级，已应用的源码会保留。'


def no_space(output):
    return any(marker in output.lower() for marker in (b'no space left', b'enospc', b'disk is full',
                                                       b'disk quota exceeded', '磁盘空间不足'.encode()))


def preflight_space(source, payload, projects=None, *, building=False):
    archives = None if projects is None else [path for path, name in archive_plan(source, projects)[0]]
    try:
        return SPACE['check_space'](source, DATA, BACKUPS, APP, payload, archives, building=building)
    except ValueError as error:
        raise Stopped(str(error)) from error


def backup(source, projects, dest, run):
    plan, absent = archive_plan(source, projects)
    entries = [archive(folder, dest / name, source=folder == source) for folder, name in plan]
    hint = DATA / 'config/development-source.json'
    run(['node', 'tools/bot/state-backup.mjs', 'backup', '--home', DATA / 'bot', '--destination', dest / 'bot',
         '--port', '19760', *(['--reference', hint] if hint.exists() else [])])
    run(['node', 'tools/bot/state-backup.mjs', 'verify', '--directory', dest / 'bot'])
    manifest = read(dest / 'bot/manifest.json')
    database = dest / 'bot/payload/bridge.sqlite'
    require(manifest['version'] == 1 and manifest['originalHome'] == str(DATA / 'bot')
            and database.resolve() == database and database.is_file(), '数据备份与正式版不匹配。')
    require(all(digest(dest / item['archive']) == item['sha256'] for item in entries),
            '归档文件在数据校验期间发生变化。')
    write(dest / 'projects.json', {'archives': entries, 'missingArchived': absent})


def feature_backup(build):
    """Match the direct parent process, including drivers shipped before retention."""
    for path in (DATA / 'feature-upgrades').glob('*/status.json'):
        try:
            status = read(path)
        except (OSError, Stopped, ValueError):
            continue
        if not isinstance(status, dict) or status.get('pid') != os.getppid() or status.get('build') != build \
                or status.get('stage') != 'install' or status.get('status') != 'running':
            continue
        request = request_for(path.with_name('request.json'))
        require(request['build'] + 1 == build and all(request[k] == status[k] for k in (*BINDING, 'patchSha256')),
                '升级备份与本次请求不匹配。')
        dest = Path(read(path.with_name('backup.json'))['destination'])
        require(dest.parent == BACKUPS and dest.resolve() == dest and HISTORY['NAME'].fullmatch(dest.name),
                '升级备份位置无效。')
        if dest.name.startswith('workbench-candidate-feature-'):
            # Legacy drivers published projects.json only after Bot verification.
            archives = read(dest / 'projects.json')['archives']
            names = {entry['archive'] for entry in archives}
            require({'Workspace.tar', 'config.tar'} <= names and
                    any(re.fullmatch(r'project-[0-9]+\.tar', name) for name in names) and
                    {p.name for p in dest.iterdir()} == names | {'projects.json', 'bot'} and
                    read(dest / 'bot/manifest.json')['originalHome'] == str(DATA / 'bot') and
                    all((dest / name).is_file() and not (dest / name).is_symlink() for name in names),
                    '旧版升级备份清单无效。')
        HISTORY['feature_handoff'](BACKUPS, DATA, dest)
        return dest


def offline_projects():
    with closing(sqlite3.connect((DATA / 'bot/bridge.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        idle(db)
        return [json.loads(row[0]) for row in db.execute('SELECT body FROM opennova_project')]


@contextmanager
def installer_backup(source, profile, node, feature_build=None):
    """Offline CLI upgrades use the same verified snapshot as in-app upgrades."""
    require(profile == DATA and (DATA / 'bot/bridge.sqlite').resolve() == DATA / 'bot/bridge.sqlite',
            '正式版数据目录异常。')
    if feature_build:
        confirmed = feature_backup(feature_build)
        if confirmed:
            yield confirmed
            return

    def run(args):
        subprocess.run([node, *args[1:]], cwd=source, stdin=subprocess.DEVNULL, check=True)

    projects = offline_projects()
    with snapshot(BACKUPS, DATA, lambda dest: backup(source, projects, dest, run), print) as dest:
        require(offline_projects() == projects, '项目列表在备份后发生变化。')
        print(f'已校验正式版升级数据备份 {dest}', flush=True)
        yield dest


class Upgrade:
    def __init__(self, source, path):
        self.source, self.path = source, path
        self.request = request_for(path)
        self.stage = 'preflight'
        self.target = self.request['build'] + 1
        self.version = None
        self.payload = source / 'output/macos/workbench-candidate/stage.noindex/OpenNova.payload'
        self.status = path.with_name('status.json')
        self.log = path.with_name('upgrade.log')
        self.previous = self.request['build']
        self.quit_requested = False
        self.install_requested = False
        self.recovery = None

    def publish(self, stage, status='running', message=None):
        self.stage = stage
        write(self.status, {**{key: self.request[key] for key in (*BINDING, 'patchSha256')},
                            'pid': os.getpid(), 'updatedAt': int(time.time() * 1000), 'build': self.target,
                            **({'version': self.version} if self.version else {}),
                            'stage': stage, 'status': status, 'message': message or STAGES[stage] + '…',
                            **({'recovery': self.recovery} if self.recovery else {})})

    def run(self, args, env=None):
        with self.log.open('a+b') as log:
            start = log.tell()
            try:
                subprocess.run(args, cwd=self.source, stdin=subprocess.DEVNULL, stdout=log,
                               stderr=subprocess.STDOUT, check=True, env=env)
            except subprocess.CalledProcessError as exc:
                # Only report known diagnostics to the UI. Build output may contain private data.
                log.seek(max(start, log.tell() - 8192))
                output = log.read()
                if no_space(output):
                    raise Stopped(FULL_DISK) from exc
                if self.stage == 'backup' and b'state_changed_during_backup' in output:
                    raise Stopped('备份期间工作台数据发生变化，已停止安装。请关闭其他写入数据的程序后重试。') from exc
                raise

    def notify(self, message):
        with self.log.open('a') as log:
            print(message, file=log)

    def warn(self, message):
        try:
            self.notify(message)
        except OSError:
            pass  # Log failures must not mask an error or prevent recovery.

    def validate(self, live):
        require(request_for(self.path) == self.request and self.source.resolve() == self.source and
                read(DATA / 'config/development-source.json') == {'version': 1, 'source': str(self.source)},
                '本机登记的源码或授权内容已改变，请重新确认。')
        require(identity(APP, self.request['build']) == self.original, '运行的正式版已改变，请重新确认。')
        web_files(self.source, self.request['files'])
        projects = validated_projects(self.source, self.request)
        if live:
            # The host releases requests.exclusive only after handing this process its PID.
            wait_until(lambda: ready() and service('/background-task-admission').get('foregroundBusy') is False,
                       3, '工作台正在处理请求，请稍后重新升级。')
        else:
            # A Dock click can briefly appear in ps before the native gate exits.
            wait_until(offline, 3, '工作台仍在运行，已停止升级。')
        return projects

    def open_app(self):
        require_main_profile()
        env = {k: os.environ[k] for k in ('HOME', 'TMPDIR', 'USER', 'LOGNAME', 'LANG') if k in os.environ}
        subprocess.run(['/usr/bin/open', APP], env=env, timeout=30, check=True)
        wait_until(ready, 90, '工作台服务在 90 秒内未就绪。')

    def installer_action(self, action):
        # Use the same checkout and installer as the confirmed --candidate
        # command. No rollback path or arbitrary build is accepted from a receipt.
        installer = runpy.run_path(str(self.source / 'scripts/macos/install.py'))
        with self.log.open('a') as log, redirect_stdout(log), redirect_stderr(log):
            installer[action](self.previous, self.original, self.original_stat, self.signed)

    def recover(self, gate):
        failed_stage = self.stage
        try:
            try:
                self.publish('recovery', message='正在恢复并检查原正式版…')
            except OSError:
                pass
            fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require_main_profile()
            previous_in_place = os.path.samestat(self.original_stat, APP.lstat())
            if previous_in_place:
                require(identity(APP, self.previous) == self.original, '原程序已变化，无法安全重启。')
                if not offline():
                    try:
                        verify_running(self.previous, self.original, [], self.previous_entries)
                        return
                    except (Stopped, OSError, http.client.HTTPException, json.JSONDecodeError, subprocess.SubprocessError):
                        pass
            else:
                require(self.install_requested and identity(APP, self.target) == self.signed,
                        '安装位置已变化，无法自动回退。')
            stop_for_recovery()
            if not previous_in_place:
                offline_projects()  # Recheck after shutdown, before exchanging any bundle.
                self.installer_action('recover_candidate')
            require(os.path.samestat(self.original_stat, APP.lstat()) and
                    identity(APP, self.previous) == self.original, '未能确认原正式版，已停止自动启动。')
            fcntl.flock(gate, fcntl.LOCK_UN)
            self.open_app()
            verify_running(self.previous, self.original, [], self.previous_entries)
        finally:
            self.stage = failed_stage

    def execute(self, gate):
        self.publish('preflight')
        require_main_profile()
        self.original_stat = APP.lstat()
        self.original = identity(APP, self.previous)
        self.previous_entries = entry_digests(APP / 'Contents/Resources/app')
        progress = progress_window(self.status)
        projects = self.validate(live=True)
        self.notify(preflight_space(self.source, self.payload, projects, building=True))
        owner = read(DATA / 'application.lock/owner.json')
        self.publish('build')
        self.run(['pnpm', 'run', 'build'])
        self.publish('package')
        self.run([*PYTHON, 'scripts/macos/build.py', '--candidate', '--feature-build', str(self.target)])
        self.publish('verify')
        self.signed = signed = identity(self.payload, self.target)
        packaged = self.payload / 'Contents/Resources/app'
        web_files(packaged, self.request['files'])
        entries = entry_digests(packaged)
        require(entries == entry_digests(self.source), '打包的页面资源与本次构建不一致，请重新构建。')
        self.run([*PYTHON, 'scripts/macos/check_release.py', self.payload])
        self.version = plistlib.loads((self.payload / 'Contents/Info.plist').read_bytes()).get('CFBundleShortVersionString')
        self.run([*PYTHON, 'scripts/macos/smoke.py', self.payload])
        self.publish('quit', message='正在复核备份和安装所需的磁盘空间…')
        projects = self.validate(live=True)
        self.notify(preflight_space(self.source, self.payload, projects))
        require(self.validate(live=True) == projects, '项目在空间检查期间发生变化，请重新升级。')
        require(identity(self.payload, self.target) == signed, '已验证的安装包发生变化。')
        require(progress.poll() is None, '进度窗口已退出，工作台保持打开。请重试升级。')
        require(os.path.samestat(self.original_stat, APP.lstat()), '正式版在构建期间发生变化，请重新确认。')
        self.publish('quit')
        require_main_profile()
        quit_workbench(owner)
        self.quit_requested = True
        wait_until(offline, 70, '工作台未完全退出，已停止升级。')
        self.publish('backup')
        projects = self.validate(live=False)
        with snapshot(BACKUPS, DATA, lambda dest: backup(self.source, projects, dest, self.run),
                      self.notify) as dest:
            write(self.path.with_name('backup.json'), {'destination': str(dest)})
            self.publish('install')
            env = dict(os.environ, OPENNOVA_EXPECTED_PAYLOAD_SHA256=signed,
                       OPENNOVA_EXPECTED_INSTALLED_BUILD=str(self.previous), OPENNOVA_DEFER_ROLLBACK_PRUNE='1')
            self.run([*INSTALLER, '--candidate', '--dry-run'], env)
            require(self.validate(live=False) == projects, '项目列表在备份后发生变化。')
            require(identity(self.payload, self.target) == signed, '预演后安装包发生变化。')
            self.install_requested = True
            self.run([*INSTALLER, '--candidate'], env)
            require(identity(APP, self.target) == signed, '安装后正式版与验证版本不一致。')
            web_files(APP / 'Contents/Resources/app', self.request['files'])
            self.run([*INSTALLER, '--audit'])
            self.publish('restart')
            fcntl.flock(gate, fcntl.LOCK_UN)
            self.open_app()
            verify_running(self.target, signed, self.request['files'], entries)
            self.quit_requested = False  # Never roll back a healthy app on a housekeeping error.
            try:
                self.installer_action('finalize_candidate')
            except Exception as error:
                self.warn(f'旧程序回滚包清理未完成 {error}')
            label = '正式版' + (f' {self.version}' if self.version else '')
            self.publish('installed', 'installed', label + ' 已启动并通过检查。')

    def start(self):
        root = self.path.parent.parent
        with self.log.open('xb'):
            pass
        with ExitStack() as stack:
            request_lock = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
            stack.callback(os.close, request_lock)
            try:
                fcntl.flock(request_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                gate = stack.enter_context(block_launches(root))
                self.execute(gate)
                return 0
            except Exception as exc:
                if isinstance(exc, BlockingIOError):
                    message = '另一个任务正在升级，请稍后重试。'
                elif isinstance(exc, OSError) and exc.errno in (errno.ENOSPC, errno.EDQUOT):
                    message = FULL_DISK
                elif isinstance(exc, Stopped):
                    message = str(exc)
                else:
                    message = f'{STAGES[self.stage]}失败，请查看本次升级日志。'
                self.warn(f'{self.stage} {type(exc).__name__} {exc}')
                if self.quit_requested:
                    try:
                        self.recover(gate)
                        self.recovery = 'verified'
                        message += ' 已恢复原正式版，服务与页面检查通过。'
                    except Exception as error:
                        self.recovery = 'unverified'
                        self.warn(f'recovery {type(error).__name__} {error}')
                        message += ' 未能确认原版本恢复正常，请查看升级日志，核对后再启动。'
                self.publish(self.stage, 'failed', message)
                return 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate', action='store_true', required=True)
    parser.add_argument('--request', required=True, type=Path)
    parser.add_argument('--source', required=True, type=Path)
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('仅支持本机 macOS 正式版')
    os.umask(0o077)
    return Upgrade(args.source, args.request).start()


if __name__ == '__main__':
    raise SystemExit(main())
