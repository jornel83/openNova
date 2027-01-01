"""Pair this Mac with its own preconfigured Spark. No bearer token crosses SSH."""
import argparse
from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import shlex
import subprocess
import time

HERE = Path(__file__).resolve().parent
# Share the exact release policy and .102 projection even under python -I.
STORE = runpy.run_path(str(HERE / 'store.py'))
IMAGE = HERE.parents[1] / 'tools/image/providers'
VIDEO = HERE.parents[1] / 'tools/video'
PENDING = Path.home() / '.local/share/opennova/spark-pairing/pending.json'
CONFIG = Path.home() / 'Library/Application Support/OpenNova Workbench Candidate/bot/credentials/spark-api.json'
SSH = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
       '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=25', '-o', 'ServerAliveInterval=10', '--', 'agent-gpu']


def check(condition, error):
    if not condition:
        raise RuntimeError(error)


def identity():
    status = json.loads(subprocess.check_output(['tailscale', 'status', '--json'], stderr=subprocess.DEVNULL))
    local = status['Self']
    login = status['User'][str(local['UserID'])]['LoginName'].strip().lower()
    info = subprocess.check_output(['ssh', '-G', 'agent-gpu'], stderr=subprocess.DEVNULL, text=True)
    addr = next(line.split()[1] for line in info.splitlines() if line.startswith('hostname '))
    peers = [p for p in status['Peer'].values() if addr in p['TailscaleIPs']]
    check(login and len(peers) == 1 and peers[0]['UserID'] == local['UserID'] and peers[0]['Online'],
          'Expected a connected Spark under the same Tailscale account')
    name = peers[0]['DNSName'].rstrip('.')
    check(re.fullmatch(r'[a-z0-9-]+\.[a-z0-9-]+\.ts\.net', name), 'Missing MagicDNS name')
    return 'https://' + name + ':9443', hashlib.sha256(login.encode()).hexdigest()


def write_private(path, config):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    check(path.parent.resolve() == path.parent and not path.parent.stat().st_mode & 0o077,
          'Private credential directory required')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as output:
        json.dump(config, output)
        output.flush()
        os.fsync(fd)


def pairing(endpoint, stage):
    path = CONFIG if CONFIG.exists() else PENDING
    if not path.exists():
        check(stage, 'Run --stage first')
        write_private(path, dict(endpoint=endpoint, token=secrets.token_hex(32),
                                 instanceId=secrets.token_hex(16), userId='owner'))
    check(path.resolve() == path and path.stat().st_uid == os.getuid() and not path.stat().st_mode & 0o077,
          'Unsafe credential file')
    config = json.loads(path.read_text())
    check(config.get('endpoint') == endpoint and config.get('userId') == 'owner' and
          re.fullmatch('[a-f0-9]{64}', config.get('token', '')) and
          re.fullmatch('[a-f0-9]{32}', config.get('instanceId', '')), 'Different or disabled pairing')
    return config


def bundle():
    files = {name: (HERE / name).read_text() for name in (
        'api.py', 'access.py', 'gateway.py', 'store.py', 'worker.py', 'music.py', 'resident.py',
        'opennova-spark-api.service', 'opennova-spark-worker.service', 'opennova-spark-gateway.service')}
    for name in ('spark_worker.py', 'spark_profile/generate.py', 'spark_profile/portrait_stage.py',
                 'spark_profile/edit_probe.py', 'spark_profile/portrait_pipeline.json'):
        files['image/' + name] = (IMAGE / name).read_text()
    for name in ('veda_worker.py', 'veda_workflow.json'):
        files['video/' + name] = (VIDEO / name).read_text()
    return files


def auth_record(config, login_hash):
    token_hash = hashlib.sha256(config['token'].encode()).hexdigest()
    return dict(instanceId=config['instanceId'], tokens={token_hash: config['userId']}, loginSha256=login_hash)


def parse_h3(raw, *, reference=False):
    try:
        return STORE['parse_h3_reference_capabilities' if reference else 'parse_h3_capabilities'](raw)
    except (ValueError, RecursionError, STORE['Error']) as exc:
        kind = 'reference' if reference else 'image'
        raise ValueError(f'Invalid H3 {kind} allowlist') from exc


def parse_h3_reference(raw):
    return parse_h3(raw, reference=True)


def checked_h3(values, require_native):
    """Validate the effective list and ensure .102 never sees newer sizes."""
    native = 'h3ImageNative' in values
    check(native or not require_native, 'Missing H3 native image allowlist')
    check('h3Image' in values, 'Missing H3 image allowlist')
    legacy = parse_h3(json.dumps(values['h3Image']))
    approved = parse_h3(json.dumps(values['h3ImageNative'])) if native else legacy
    check(legacy == STORE['legacy_h3_capabilities'](approved), 'Incorrect H3 legacy image allowlist')
    return approved


def install(config, login_hash, *, h3_image=None, h3_image_reference=None):
    payload = dict(files=bundle(), auth=auth_record(config, login_hash), endpoint=config['endpoint'])
    if h3_image is not None:
        payload['h3Image'] = h3_image
    if h3_image_reference is not None:
        payload['h3ImageReference'] = h3_image_reference
    remote_action(payload)


def remote_action(payload):
    remote = shlex.join(['python3', '-I', '-B', '-c', (HERE / 'install_host.py').read_text()])
    proc = subprocess.run([*SSH, remote], input=json.dumps(payload).encode(), timeout=150)
    check(proc.returncode == 0, 'Host installation unsuccessful. Check the services before retrying.')


def probe(config, *, require_veda=False, require_music=False, require_access=False,
          require_h3=False, expected_h3=None, expected_h3_reference=None):
    from urllib.parse import urlsplit
    address = urlsplit(config['endpoint'])
    for route, auth, expected in [('capabilities', False, 401), ('capabilities', True, 200), ('readiness', True, 200)]:
        with closing(http.client.HTTPSConnection(address.hostname, address.port, timeout=15)) as client:
            headers = {'Authorization': 'Bearer ' + config['token']} if auth else {}
            client.request('GET', '/v1/' + route, headers=headers)
            reply = client.getresponse()
            check(reply.status == expected, f'{route}: unexpected HTTP {reply.status}')
            if auth:
                try:
                    values = json.loads(reply.read(8192), object_pairs_hook=STORE['unique_keys'])
                except STORE['Error'] as exc:
                    raise ValueError('Duplicate response field') from exc
                if route == 'capabilities':
                    check(all(values.get(k) == config[k] for k in ('instanceId', 'userId')) and
                          values['version'] == 1 and 'minimax-h3-image' in values['models'], 'Incorrect pairing')
                    if require_h3 or expected_h3 is not None or 'h3Image' in values or 'h3ImageNative' in values:
                        approved = checked_h3(values, require_h3)
                        check(expected_h3 is None or approved == expected_h3, 'H3 image allowlist differs from request')
                        print('H3 Image native sizes:', json.dumps(approved))
                    # Older hosts and hosts with no verified reference sizes omit this capability.
                    reference = dict(version=1, sizes=[])
                    if 'h3ImageReference' in values:
                        reference = parse_h3_reference(json.dumps(values['h3ImageReference']))
                        check(reference['sizes'], 'Empty H3 reference capability must be omitted')
                    check(expected_h3_reference is None or reference == expected_h3_reference,
                          'H3 reference allowlist differs from request')
                    print('H3 Image reference sizes:', json.dumps(reference))
                    video = 'minimax-h3-veda' in values['models']
                    check(video or not require_veda, 'Veda is missing from installed capabilities')
                    if video:
                        limit = values.get('vedaMemoryGiB')
                        check(type(limit) is int and 48 <= limit <= 80, 'Invalid Veda memory policy')
                        print('H3 Image and H3 Veda available. Veda memory limit:', limit, 'GiB')
                    else:
                        print('Image-only host. Update the service to enable Veda.')
                    music = 'ace-music-v1-flash' in values['models']
                    check(music or not require_music, 'ACE Music is missing from installed capabilities')
                    if music:
                        print('ACE Music V1 Flash available.')
                    available = values.get('role') == 'owner'
                    check(available or not require_access, 'Missing owner access management')
                    if available:
                        print('Owner access management available.')
                else:
                    check(values.get('availableKiB', 0) > 0, 'Memory probe failed')
            print(route, 'authenticated' if auth else 'unauthenticated', reply.status)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    args = parser.add_mutually_exclusive_group(required=True)
    args.add_argument('--stage', action='store_true', help='Install/update Spark and verify the private connection')
    args.add_argument('--activate', action='store_true', help='Bind the verified endpoint to the idle candidate profile')
    args.add_argument('--check', action='store_true', help='Check the active or pending pairing without generating')
    args.add_argument('--funnel-on', action='store_true', help='Expose only the installed guest gateway on 8443')
    args.add_argument('--funnel-off', action='store_true', help='Remove only the OpenNova guest Funnel on 8443')
    parser.add_argument('--h3-image', type=parse_h3, metavar='JSON',
                        help='With --stage only, replace the full verified 1K/2K H3 v1 create/edit/multi allowlist. '
                             'Omit to preserve the installed list (initially empty).')
    parser.add_argument('--h3-image-reference', type=parse_h3_reference, metavar='JSON',
                        help='With --stage only, replace the independent H3 v1 reference sizes. '
                             'Omit to preserve the installed list (initially empty).')
    flags = parser.parse_args()
    if flags.h3_image is not None and not flags.stage:
        parser.error('--h3-image requires --stage')
    if flags.h3_image_reference is not None and not flags.stage:
        parser.error('--h3-image-reference requires --stage')
    os.umask(0o077)
    endpoint, login_hash = identity()
    if flags.funnel_off:
        remote_action(dict(funnel=False, endpoint=endpoint))
        return
    config = pairing(endpoint, flags.stage)
    if flags.stage:
        install(config, login_hash, h3_image=flags.h3_image, h3_image_reference=flags.h3_image_reference)
    for attempt in range(3):
        try:
            probe(config, require_veda=flags.stage, require_music=flags.stage, require_access=flags.stage,
                  require_h3=flags.stage, expected_h3=flags.h3_image, expected_h3_reference=flags.h3_image_reference)
            break
        except (OSError, http.client.HTTPException):
            if attempt == 2:
                raise
            time.sleep(2)
    if flags.activate and not CONFIG.exists():
        check(json.loads(PENDING.read_text()) == config, 'Pending credentials changed')
        write_private(CONFIG, config)
        PENDING.unlink()
        print('Activated private API for OpenNova Workbench Candidate')
    if flags.funnel_on:
        remote_action(dict(funnel=True, endpoint=endpoint, files=bundle()))


if __name__ == '__main__':
    main()
