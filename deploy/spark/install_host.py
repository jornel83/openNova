"""Run over the existing trusted SSH connection, reading the fixed release from stdin."""
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing

ROOT = Path.home() / 'opennova-api'
UNITS = Path.home() / '.config/systemd/user'
SERVICES = ['opennova-spark-api.service', 'opennova-spark-worker.service', 'opennova-spark-gateway.service']
TARGET = 'http://127.0.0.1:18180'
GATEWAY = 'http://127.0.0.1:18181'


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def run(*cmd):
    return subprocess.check_output(cmd, text=True, timeout=30)


def ctl(*args):
    return run('systemctl', '--user', *args)


def private_listener(config, name):
    endpoint = name + ':9443'
    return (config.get('TCP', {}).get('9443', {}).get('HTTPS') is True and
            config.get('Web', {}).get(endpoint, {}).get('Handlers') == {'/': {'Proxy': TARGET}} and
            not config.get('AllowFunnel', {}).get(endpoint))


def gateway_state(config, name):
    """Distinguish our one proxy from an unrelated or partially configured port."""
    key = name + ':8443'
    web = {k: v for k, v in config.get('Web', {}).items() if k.endswith(':8443')}
    funnel = {k: v for k, v in config.get('AllowFunnel', {}).items() if k.endswith(':8443')}
    tcp = config.get('TCP', {}).get('8443')
    if not web and not funnel and tcp is None:
        return False
    require(tcp == {'HTTPS': True} and web == {key: {'Handlers': {'/': {'Proxy': GATEWAY}}}}
            and funnel == {key: True}, 'Port 8443 has another owner')
    return True


def gateway_check():
    require(ctl('is-active', SERVICES[2]).strip() == 'active', 'Guest gateway inactive')
    require('127.0.0.1:18181' in run('ss','-Hlnt','sport = :18181'), 'Missing loopback gateway')
    for path, expected in (('/v1/access', 404), ('/v1/capabilities', 401)):
        with closing(http.client.HTTPConnection('127.0.0.1', 18181, timeout=5)) as client:
            client.request('GET', path)
            require(client.getresponse().status == expected, 'Unsafe guest gateway')


def configure_funnel(payload):
    name = json.loads(run('tailscale', 'status', '--json'))['Self']['DNSName'].rstrip('.')
    require(payload['endpoint'] == 'https://' + name + ':9443', 'Unexpected host')
    before = json.loads(run('tailscale', 'serve', 'status', '--json'))
    enabled = gateway_state(before, name)
    requested = payload['funnel']
    if requested:
        require(private_listener(before, name), 'Private Serve must remain private')
        for filename, contents in payload['files'].items():
            path = ROOT / 'current' / filename
            require(path.resolve() == path and path.read_text() == contents, 'Stage the matching service first')
        gateway_check()
    command = ['tailscale', 'funnel', '--bg', '--https=8443']
    try:
        if enabled != requested:
            run(*command, GATEWAY if requested else 'off')
        after = json.loads(run('tailscale', 'serve', 'status', '--json'))
        require(gateway_state(after, name) == requested, 'Funnel configuration did not match')
        for section in ('TCP', 'Web', 'AllowFunnel'):
            def unrelated(status):
                return {k: v for k,v in status.get(section, {}).items() if k.split(':')[-1] != '8443'}
            require(unrelated(before) == unrelated(after), 'Other listeners changed')
    except BaseException:
        if requested and not enabled:
            # The CLI can fail after applying the change. Never remove an
            # unrelated service that may have claimed this port in the meantime.
            latest = json.loads(run('tailscale', 'serve', 'status', '--json'))
            if gateway_state(latest, name):
                run(*command, 'off')
        raise
    print('Invited HTTPS 8443:', 'enabled' if requested else 'disabled')


def stage_h3(staging, app, payload):
    """Keep both HTTP listeners' verified sizes in the atomically replaced release."""
    previous = app / 'h3-image.env'
    prefixes = ("OPENNOVA_H3_IMAGE='", "OPENNOVA_H3_IMAGE_REFERENCE='")
    native_raw = '{"version":1,"create":[],"edit":[],"multi":[]}'
    reference_raw = '{"version":1,"sizes":[]}'
    if os.path.lexists(previous) and ('h3Image' not in payload or 'h3ImageReference' not in payload):
        require(previous.resolve() == previous and previous.is_file() and previous.stat().st_uid == os.getuid()
                and not previous.stat().st_mode & 0o022 and previous.stat().st_size < 1024,
                'Unsafe H3 image configuration')
        # Earlier releases stored only the first line. Never infer reference
        # approval from any of the existing create/edit/multi permissions.
        lines = previous.read_text().splitlines(keepends=True)
        require(len(lines) in (1, 2) and all(
            line.startswith(prefix) and line.endswith("'\n") for line, prefix in zip(lines, prefixes)
        ), 'Unexpected H3 image configuration')
        native_raw = lines[0][len(prefixes[0]):-2]
        if len(lines) == 2:
            reference_raw = lines[1][len(prefixes[1]):-2]
    if 'h3Image' in payload:
        native_raw = json.dumps(payload['h3Image'])
    if 'h3ImageReference' in payload:
        reference_raw = json.dumps(payload['h3ImageReference'])
    # Revalidate inherited settings against the incoming version before stopping
    # any service. Never copy untrusted EnvironmentFile directives verbatim.
    store = runpy.run_path(str(staging / 'store.py'))
    try:
        policy = store['parse_h3_capabilities'](native_raw)
        reference = store['parse_h3_reference_capabilities'](reference_raw)
    except (ValueError, RecursionError, store['Error']) as exc:
        raise RuntimeError('Invalid H3 image configuration') from exc
    with (staging / previous.name).open('x') as env:
        os.fchmod(env.fileno(), 0o600)
        for prefix, value in zip(prefixes, (policy, reference)):
            env.write(prefix + json.dumps(value, separators=(',', ':')) + "'\n")
    print('Staged H3 Image native sizes:', json.dumps(policy))
    print('Staged H3 Image reference sizes:', json.dumps(reference))


def preflight_veda(staging, home):
    """Check the pinned image and workflow inputs before stopping either service."""
    video = staging / 'video'
    image = runpy.run_path(str(video / 'veda_worker.py'))['IMAGE']
    require(run('docker', 'image', 'inspect', '--format', '{{.Id}}', image).strip() == image,
            'The pinned Veda container image is not available')
    graph = json.loads((video / 'veda_workflow.json').read_bytes())
    models = home / 'h3-veda/data/models'
    for node, field, directory in (
            ('dit', 'unet_name', 'diffusion_models'), ('clip', 'clip_name', 'text_encoders'),
            ('lora', 'lora_name', 'loras'), ('video_vae', 'vae_name', 'vae'),
            ('audio_vae', 'vae_name', 'vae'), ('veda', 'predictor', 'veda')):
        name = graph[node]['inputs'][field]
        weight = models / directory / name
        require(Path(name).name == name and weight.is_file() and weight.stat().st_size > 0,
                'Missing Veda weights for ' + node)
    profile = home / 'h3-veda/control-t6-s90-20261122a'
    require(all((profile / f).is_file() for f in ('short_resources.py', 'veda_runtime_binding.py'))
            and (home / 'h3-deploy').is_dir(), 'Veda deployment or shared GPU lock directory missing')


def preflight_music(staging, home):
    """Check existing Flash resources without creating a job or starting a container."""
    root = home.resolve() / 'ace-music-v1-flash'
    for directory in ('tools', 'models', 'manifests', 'jobs', 'cache'):
        path = root / directory
        require(path.is_dir() and path.resolve() == path,
                'Invalid ACE Music directory: ' + directory)
    require(os.access(root / 'jobs', os.W_OK | os.X_OK), 'ACE Music job directory is not writable')
    require(not os.path.lexists(root / 'hold'), 'Previous ACE Music cleanup needs attention')
    release = runpy.run_path(str(staging / 'music.py'))
    for name, field in (('runner_v2.py', 'RUNNER_SHA'), ('studio_entry.py', 'ENTRY_SHA')):
        launcher = root / 'tools' / name
        require(launcher.is_file() and not launcher.is_symlink() and launcher.stat().st_nlink == 1 and
                hashlib.sha256(launcher.read_bytes()).hexdigest() == release[field],
                'Unexpected ACE Music launcher: ' + name)
    image = release['IMAGE']
    image_id = root / 'manifests/image.id'
    require(image_id.is_file() and not image_id.is_symlink() and image_id.stat().st_nlink == 1 and
            image_id.read_text().strip() == image and
            run('docker', 'image', 'inspect', '--format', '{{.Id}}', image).strip() == image,
            'The pinned ACE Music container image is not available')
    verified = json.loads((root / 'manifests/verified.json').read_bytes())
    require(isinstance(verified, dict) and len(verified) == 21, 'Incomplete ACE Music manifest')
    for name, metadata in verified.items():
        weight = root / 'models' / name
        require(not Path(name).is_absolute() and '..' not in Path(name).parts and
                weight.resolve() == weight and weight.is_file(),
                'Invalid ACE Music weight path')
        stat = weight.stat()
        require([stat.st_size, stat.st_mtime_ns] == metadata and stat.st_size > 0, 'Changed ACE Music weights')
    # Loading this pinned script checks the host and shared guards. Only its CLI starts jobs.
    run('python3', '-I', '-B', '-c', 'import runpy,sys;runpy.run_path(sys.argv[1])',
        str(root / 'tools/runner_v2.py'))


def snapshot_before_access(data):
    """Stop all writers and preserve the database before adding P5 or P6 tables."""
    path, pairing = data / 'jobs.sqlite3', data / 'auth.json'
    require(path.is_file() and not path.is_symlink() and pairing.is_file() and not pairing.is_symlink(),
            'Cannot locate the current queue and owner pairing')
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        require(not db.execute("SELECT 1 FROM jobs WHERE status IN ('queued','running')").fetchone(),
                'Existing work in progress, wait before upgrading')
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_codes'").fetchone():
            return
        p5 = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_members'").fetchone()
        folder = Path(tempfile.mkdtemp(prefix='before-invite-codes-' if p5 else 'before-guest-access-', dir=data.parent))
        try:
            target = folder / path.name
            with closing(sqlite3.connect(target)) as dest:
                db.backup(dest)
                require(dest.execute('PRAGMA integrity_check').fetchall() == [('ok',)] and
                        not dest.execute('PRAGMA foreign_key_check').fetchone(),
                        'Backup integrity check failed')
                query = 'SELECT seq,owner,id,internal,fingerprint,receipt,status FROM jobs ORDER BY seq'
                require(db.execute(query).fetchall() == dest.execute(query).fetchall(),
                        'Backup did not retain all original receipts')
            target.chmod(0o600)
            copy = folder / pairing.name
            shutil.copyfile(pairing, copy)
            copy.chmod(0o600)
            require(copy.read_bytes() == pairing.read_bytes(), 'Could not verify pairing backup')
        except BaseException:
            shutil.rmtree(folder)
            raise
    print('Verified private, offline pre-access backup:', folder.name)
    return folder


def deploy(payload):
    files, auth = payload['files'], payload['auth']
    data, app = ROOT / 'data', ROOT / 'current'
    data.mkdir(exist_ok=True, mode=0o700)
    for p in (ROOT, data, UNITS):
        require(p.resolve() == p and p.stat().st_uid == os.getuid() and not p.stat().st_mode & 0o002,
                'Unsafe deployment directory')
    require(not app.is_symlink(), 'Unexpected app link')
    for unit in SERVICES:
        path = UNITS / unit
        require(not path.is_symlink() and (not path.exists() or
                (app.is_dir() and path.read_bytes() == (app / unit).read_bytes())), 'Unexpected existing service')
    if (data / 'auth.json').exists():
        require(not (data / 'auth.json').is_symlink() and json.loads((data / 'auth.json').read_bytes()) == auth,
                'Refusing to replace an existing host identity or token')
    state = json.loads(run('tailscale','status','--json'))
    name = state['Self']['DNSName'].rstrip('.')
    require(payload['endpoint'] == 'https://' + name + ':9443' and name in state['CertDomains'],
            'Wrong host or HTTPS not configured')
    previous = json.loads(run('tailscale','serve','status','--json'))
    gateway_installed = (app / SERVICES[2]).is_file()
    if not gateway_installed:
        require(not gateway_state(previous, name) and not run('ss','-Hlnt','sport = :18181').strip(),
                'Guest listener already in use')
    prior_services = SERVICES if gateway_installed else SERVICES[:2]
    exists = private_listener(previous, name)
    require(exists or ('9443' not in previous.get('TCP', {}) and
                       not any(k.endswith(':9443') for kind in ('Web','AllowFunnel') for k in previous.get(kind, {}))),
            'Port 9443 has another owner')
    if not app.exists():
        require(not run('ss','-Hlnt','sport = :18180').strip(), 'Loopback port in use')
    require((Path.home() / 'h3-image-deploy/build').is_dir(), 'Install H3 Image first')
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        staging = Path(tmp) / 'next'
        saved = Path(tmp) / 'previous'
        for name_in_release, contents in files.items():
            path = staging / name_in_release
            require(staging in path.resolve().parents, 'Unsafe filename')
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents)
            if path.suffix == '.py':
                compile(contents, str(path), 'exec')
        stage_h3(staging, app, payload)
        run('python3','-I','-B','-c',
            'import sys;sys.path[:0]=sys.argv[1:];import generate,edit_probe,spark_worker,store\n'
            'pairs={f"{w}x{h}":base for (w,h),(base,_) in edit_probe.NATIVE.items()}\n'
            'if not store.H3_INPUTS == spark_worker.EDIT_INPUTS == pairs: raise RuntimeError("H3 geometry mismatch")',
            str(staging / 'image/spark_profile'), str(staging / 'image'), str(staging))
        run('python3','-I','-B','-c',
            'import sys;sys.path.insert(0,sys.argv[1]);import access,api,gateway,worker,resident', str(staging))
        preflight_veda(staging, Path.home())
        preflight_music(staging, Path.home())
        replacing = app.is_dir()
        if replacing:
            ctl('stop', SERVICES[0], *prior_services[2:])
            try:
                db_path = data / 'jobs.sqlite3'
                with closing(sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True)) as db:
                    require(not db.execute("SELECT 1 FROM jobs WHERE status IN ('queued','running')").fetchone(),
                            'Existing work in progress, wait before upgrading')
                ctl('stop', SERVICES[1])
                require(not os.path.lexists(data / 'work' / '.h3-resident'),
                        'H3 resident session cleanup unconfirmed, wait before upgrading')
                snapshot_before_access(data)
            except BaseException:
                ctl('start', *prior_services)
                raise
        else:
            if not (data / 'auth.json').exists():
                with (data / 'auth.json').open('x') as f:
                    json.dump(auth, f)
        def start(units):
            for unit in units:
                shutil.copyfile(app / unit, UNITS / unit)
            ctl('daemon-reload')
            ctl('enable','--now', *units)
            time.sleep(1.5)
            for unit in units:
                require(ctl('is-active', unit).strip() == 'active', 'Failed to start ' + unit)
            require('127.0.0.1:18180' in run('ss','-Hlnt','sport = :18180'), 'Loopback not ready')
            if SERVICES[2] in units:
                gateway_check()
        if replacing:
            app.rename(saved)
        try:
            staging.rename(app)
            start(SERVICES)
            if not exists:
                run('tailscale','serve','--bg','--https=9443',TARGET)
            now = json.loads(run('tailscale','serve','status','--json'))
            require(private_listener(now, name), 'Private proxy not active')
            for section in ('TCP','Web','AllowFunnel'):
                require(all(now.get(section, {}).get(k) == v for k,v in previous.get(section, {}).items()),
                        'Prior Serve settings changed')
        except BaseException:
            for unit in SERVICES:
                if (UNITS / unit).is_file():
                    ctl('stop', unit)
            if not gateway_installed and (UNITS / SERVICES[2]).is_file():
                ctl('disable', SERVICES[2])
                (UNITS / SERVICES[2]).unlink()
            if replacing:
                if app.exists():
                    app.rename(staging)
                saved.rename(app)
                start(prior_services)
            raise
    print('Spark host verified. Private Serve 9443, API loopback 18180, worker active.')


if __name__ == '__main__':
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, exist_ok=True)
    require(ROOT.resolve() == ROOT, 'Invalid deployment root')
    with (ROOT / 'install.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        payload = json.load(sys.stdin)
        if 'funnel' in payload:
            configure_funnel(payload)
        else:
            deploy(payload)
