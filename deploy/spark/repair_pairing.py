"""Explicitly replace or revoke the sole owner's Spark token after disconnecting the Mac."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shlex
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import provision
from pairing_host import (Refused, exclusive, is_hex, private_directory, read_private, replace_private,
                          require, sync_directory)


def contact(payload):
    # Only identity fields and SHA-256 digests cross SSH, all via stdin.
    command = shlex.join(['python3', '-I', '-B', '-c', (HERE / 'pairing_host.py').read_text()])
    reply = subprocess.run([*provision.SSH, command], input=json.dumps(payload).encode(),
                           capture_output=True, timeout=60)
    require(reply.returncode == 0 and len(reply.stdout) < 1024,
            'Spark refused the operation. Verify the SSH host, login and single-owner configuration.')
    return json.loads(reply.stdout)


def disconnected(config):
    return config is None or (set(config) == {'disabled'} and config['disabled'] is True)


def repair(action):
    require(action in ('revoke', 'reconnect'))
    config = provision.CONFIG
    folder = provision.PENDING.parent
    pending = folder / 'reconnect.json'
    for directory in (folder, config.parent):
        require(directory.resolve() == directory and not directory.is_relative_to(HERE.parents[1]))
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        private_directory(directory)
    with exclusive(folder / 'reconnect.lock'):
        require(not os.path.lexists(provision.PENDING), 'Resolve the initial pending pairing first.')
        original, staged = read_private(config), read_private(pending)
        # A crash after installing the exact staged credential may leave only cleanup to do.
        cleanup = action == 'reconnect' and staged is not None and original == staged.get('config')
        require(disconnected(original) or cleanup, 'Disconnect Spark in the workbench first. Existing settings retained.')
        endpoint, login_hash = provision.identity()
        identity = dict(endpoint=endpoint, loginSha256=login_hash)
        host = contact(dict(identity, action='inspect'))
        require(set(host) == {'instanceId', 'current'} and is_hex(host['instanceId'], 32) and
                (host['current'] is None or is_hex(host['current'])))
        common = dict(identity, action=action, instanceId=host['instanceId'])
        if staged is not None:
            candidate = staged.get('config')
            require(set(staged) == {'config', 'expected', 'loginSha256'} and staged['loginSha256'] == login_hash and
                    (staged['expected'] is None or is_hex(staged['expected'])) and isinstance(candidate, dict) and
                    set(candidate) == {'endpoint', 'instanceId', 'userId', 'token'} and
                    candidate['instanceId'] == host['instanceId'] and candidate['endpoint'] == endpoint and
                    candidate['userId'] == 'owner' and is_hex(candidate['token']))
        if action == 'revoke':
            if staged is not None:
                pending_hash = next(iter(provision.auth_record(candidate, login_hash)['tokens']))
                require(host['current'] in (None, staged['expected'], pending_hash),
                        'Spark authorization changed. Check the pending pairing.')
            require(disconnected(read_private(config)))
            require(contact(dict(common, expected=host['current'])) == {'updated': True})
            if staged is not None:
                pending.unlink()
                sync_directory(folder)
            print('Spark owner token revoked. Stored jobs retained.')
            return
        if staged is None:
            candidate = dict(endpoint=endpoint, instanceId=host['instanceId'], userId='owner', token=secrets.token_hex(32))
            staged = dict(config=candidate, expected=host['current'], loginSha256=login_hash)
            replace_private(pending, None, staged)
        target = next(iter(provision.auth_record(candidate, login_hash)['tokens']))
        require(host['current'] in (staged['expected'], target), 'Spark authorization changed. Check the pending pairing.')
        if cleanup:
            require(host['current'] == target)
        else:
            current = read_private(config)
            require(disconnected(current) and current == original)
            request = dict(common, expected=staged['expected'], replacement=target)
            require(contact(request) == {'updated': True})
        # A failed HTTPS probe leaves the durable candidate untouched for a later retry.
        provision.probe(candidate)
        require(read_private(pending) == staged)
        if not cleanup:
            replace_private(config, original, candidate)
        require(read_private(config) == candidate)
        pending.unlink()
        sync_directory(folder)
        print('Reconnected the candidate workbench. The previous owner token is no longer valid.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--reconnect', action='store_true', help='Rotate the owner token and reconnect this Mac')
    group.add_argument('--revoke', action='store_true', help='Revoke the owner token without issuing a replacement')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        repair('reconnect' if args.reconnect else 'revoke')
    except Refused as exc:
        sys.exit(str(exc))
    except Exception:
        sys.exit('Pairing could not finish. Preserve pending files, verify both devices, and retry the same operation.')


if __name__ == '__main__':
    main()
