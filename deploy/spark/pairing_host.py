"""One-shot owner credential update over trusted SSH. Never receive a bearer token."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


class Refused(RuntimeError):
    """Only fixed, non-sensitive messages may be reported to the owner."""


def require(condition, message='Pairing state is unexpected or changed. No overwrite allowed.'):
    if not condition:
        raise Refused(message)


def is_hex(value, size=64):
    return isinstance(value, str) and re.fullmatch(f'[0-9a-f]{{{size}}}', value) is not None


def private_directory(path):
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o077, 'Expected an owner-only directory without symbolic links.')


def check_file(info):
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077
            and info.st_nlink == 1 and info.st_size <= 8192, 'Unsafe pairing file.')


def unique_object(pairs):
    require(len(dict(pairs)) == len(pairs))
    return dict(pairs)


def read_private(path):
    private_directory(path.parent)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, 'rb') as f:
        check_file(os.fstat(fd))
        content = json.loads(f.read(8193), object_pairs_hook=unique_object)
        require(isinstance(content, dict))
        return content


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def replace_private(path, expected, value):
    private_directory(path.parent)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.pair-')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(json.dumps(value).encode())
            f.flush()
            os.fsync(f.fileno())
        require(read_private(path) == expected)
        os.replace(tmp, path)
        sync_directory(path.parent)
    finally:
        Path(tmp).unlink(missing_ok=True)


@contextmanager
def exclusive(path):
    private_directory(path.parent)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, 'wb') as lock:
        check_file(os.fstat(fd))
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def machine_identity():
    status = json.loads(subprocess.check_output(['tailscale', 'status', '--json'], timeout=15))
    local = status['Self']
    login = status['User'][str(local['UserID'])]['LoginName'].strip().lower()
    require(login)
    return 'https://' + local['DNSName'].rstrip('.') + ':9443', hashlib.sha256(login.encode()).hexdigest()


def handle(root, payload):
    """The install lock serializes credential changes with provision.py and other repairs."""
    require(isinstance(payload, dict) and payload.get('action') in ('inspect', 'reconnect', 'revoke'))
    action = payload['action']
    fields = {'action', 'endpoint', 'loginSha256'}
    if action != 'inspect':
        fields.update({'instanceId', 'expected'})
    if action == 'reconnect':
        fields.add('replacement')
    require(set(payload) == fields)
    endpoint, login_hash = machine_identity()
    require(endpoint == payload['endpoint'] and login_hash == payload['loginSha256'])
    with exclusive(root / 'install.lock'):
        path = root / 'data/auth.json'
        auth = read_private(path)
        require(auth and set(auth) == {'instanceId', 'loginSha256', 'tokens'} and
                auth['loginSha256'] == login_hash and is_hex(auth['instanceId'], 32))
        tokens = auth['tokens']
        require(isinstance(tokens, dict) and len(tokens) <= 1 and
                all(is_hex(key) and user == 'owner' for key, user in tokens.items()))
        old = next(iter(tokens), None)
        if action == 'inspect':
            return {'instanceId': auth['instanceId'], 'current': old}
        require(payload['instanceId'] == auth['instanceId'])
        target = payload.get('replacement')
        require(action == 'revoke' or is_hex(target))
        # A response lost after rename is safe. A third identity must never be overwritten.
        require(old == payload['expected'] or old == target)
        if old != target:
            after = dict(auth, tokens={target: 'owner'} if target else {})
            replace_private(path, auth, after)
        return {'updated': True}


if __name__ == '__main__':
    os.umask(0o077)
    try:
        request = json.load(sys.stdin, object_pairs_hook=unique_object)
        print(json.dumps(handle(Path.home() / 'opennova-api', request)))
    except Exception:
        sys.exit('Owner identity, token or pairing state could not be verified.')
