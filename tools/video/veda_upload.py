"""Spark receiver shipped over SSH with the trusted launcher, never taken from the job.

One invocation holds the dispatch lease for a single probe, append or commit.
Only the commit command may start a worker. SSH arguments contain metadata and
hashes only. The first frame, prompt and code archive travel on stdin.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


def require(condition):
    if not condition:
        raise ValueError('conflicting upload')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def check(path, *, directory=False):
    info = path.lstat()
    require(info.st_uid == os.geteuid() and not info.st_mode & 0o022)
    if directory:
        require(stat.S_ISDIR(info.st_mode))
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    return info.st_size


def read_file(path, limit):
    require(check(path) <= limit)
    return path.read_bytes()


def receive(job, action, manifest, offset, prefix, count, checksum):
    require(re.fullmatch(r'veda_[0-9a-f]{32}', job))
    require(action in ('new', 'probe', 'append', 'start'))
    specs = json.loads(manifest)
    worker, settings, workflow, frame = map(Path, specs)
    require(list(specs)[:3] == ['worker.py', 'job.json', 'workflow.json'])
    require(frame.as_posix() in ('input/frame.png', 'input/frame.jpg'))
    total, expected = specs[str(frame)]
    marker = Path('.upload-' + sha(manifest.encode()))
    lock = Path('dispatch.lock')
    dirs = {Path(name) for name in ('input', 'user', 'output', 'temp')}
    metadata = (worker, settings, workflow)

    def verify(path):
        length, digest = specs[str(path)]
        require(sha(read_file(path, length)) == digest)

    os.umask(0o077)
    root = Path('opennova-video')
    fresh = action == 'new'
    if fresh:
        root.mkdir(exist_ok=True)
    check(root, directory=True)
    folder = root / job
    if fresh:
        folder.mkdir()  # An existing or previously used ID is never clobbered.
    check(folder, directory=True)
    os.chdir(folder)
    if fresh:
        lock.touch(exist_ok=False)
    require(check(lock) == 0)
    with lock.open('rb') as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'status': 'busy'}
        if fresh:
            marker.touch(exist_ok=False)
            for path in dirs:
                path.mkdir()
        for path in dirs:
            check(path, directory=True)
        entries = set(Path('.').iterdir())
        state = Path('state.json')
        if state in entries:
            # Reply loss after dispatch. Read the original receipt only, even
            # if the old worker would change it on a status query.
            for path in (*metadata, frame):
                verify(path)
            saved = json.loads(read_file(state, 1024 * 1024))
            require(saved['id'] == job and saved['status'] in ('queued', 'in_progress', 'completed', 'failed'))
            return saved

        # Anything left by start(), other outputs or unknown files prevent a
        # second launch. Legacy uploads only qualify at the first-frame step.
        require(entries <= dirs | {lock, marker, *metadata})
        require(all(not any(path.iterdir()) for path in dirs if path != frame.parent))
        require(set(frame.parent.iterdir()) <= {frame})
        for path in metadata:
            if path in entries:
                verify(path)
        data = read_file(frame, total) if os.path.lexists(frame) else b''
        if marker in entries:
            require(check(marker) == 0)
        else:
            require(entries == dirs | {lock, worker} and 0 < len(data) < total)

        def receipt():
            return {'status': 'partial', 'offset': len(data), 'prefix': sha(data),
                    'needMetadata': not all(path in entries for path in metadata)}

        if action == 'probe':
            return receipt()
        require(len(data) == offset and sha(data) == prefix)
        if action == 'start':
            require(marker in entries and len(data) == total and prefix == expected)
            for path in metadata:
                verify(path)
            # A crash at any point after this exclusive fence must never
            # permit dispatch again, even if no state.json was written yet.
            Path('.dispatching').touch(exist_ok=False)
            subprocess.run([sys.executable, '-I', '-B', 'worker.py', 'start'],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)
            return {'status': 'queued'}

        require(0 < count <= total - offset)
        incoming = {}
        if receipt()['needMetadata']:
            for path in metadata:
                size, digest = specs[str(path)]
                payload = sys.stdin.buffer.read(size)
                if len(payload) != size:
                    return {'status': 'interrupted'}
                require(sha(payload) == digest)
                incoming[path] = payload
        block = sys.stdin.buffer.read(count)
        if len(block) != count:
            return {'status': 'interrupted'}
        require(sha(block) == checksum and not sys.stdin.buffer.read(1))
        if marker not in entries:
            marker.touch(exist_ok=False)
        for path, payload in incoming.items():
            if path not in entries:
                with path.open('xb') as out:
                    out.write(payload)
                entries.add(path)
            verify(path)
        with frame.open('ab') as out:
            out.write(block)
            out.flush()
            os.fsync(out.fileno())
        data = read_file(frame, total)
        require(len(data) == offset + count and (len(data) < total or sha(data) == expected))
        return receipt()


if __name__ == '__main__':
    task, op, manifest, offset, prefix, length, checksum = sys.argv[1:]
    try:
        result = receive(task, op, manifest, int(offset), prefix, int(length), checksum)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError):
        result = {'status': 'conflict'}
    print(json.dumps({**result, 'id': task}))
