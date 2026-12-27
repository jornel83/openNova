"""Trusted two-stage adapter for the locally installed ACE Music Flash runner."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import sys
import time

RUNNER_SHA = 'd8203adcd6d2df01142a865947f132cee5e7fc000dd0f8bb9245f506214f4343'
ENTRY_SHA = '3eac2df16c1fe683fe277fa4d74414efa2827bfee1fee8c5bd1417e733f8c019'
IMAGE = 'sha256:ee44bc479fb01732e27f0585f2964d97f92d4b5a544cb1f18019a474ec8cd362'
# Inputs are text only. Never accept an executable path or runner options from a request.
CHECK_FAILED = 'spark_music_preflight_failed'
SONG_FAILED = 'spark_music_generation_failed'
UNAVAILABLE = 'spark_music_deployment_unavailable'
BAD_OUTPUT = 'spark_music_output_invalid'
INVALID = (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError)


class Failed(Exception):
    """A definitive failure with no running container left to reconcile."""

    def __init__(self, code, phase):
        self.code, self.phase = code, phase
        super().__init__(code)


def verify(ok):
    if not ok:
        raise ValueError('inconsistent ACE receipt')


def read(path, limit=32768):
    info = path.lstat()
    verify(path.resolve() == path and stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit)
    return path.read_bytes()


def receipt(path):
    value = json.loads(read(path))
    verify(isinstance(value, dict))
    return value


def location(internal):
    # runner_v2 supports lower-case letters, digits and hyphens only.
    verify(re.fullmatch('music_[0-9a-f]{32}', internal))
    path = Path.home() / 'ace-music-v1-flash/jobs' / ('nova-' + internal[6:])
    verify(path.resolve() == path)
    return path


def remove(internal):
    # Never sweep the owner's older CLI jobs, even if an aborted/cancelled ID collides.
    path = location(internal)
    marker = path / '.opennova'
    if marker.is_file() and read(marker) == internal.encode():
        shutil.rmtree(path)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def deployment(base):
    runner = base / 'tools/runner_v2.py'
    verify(digest(read(runner, 1024 * 1024)) == RUNNER_SHA
           and digest(read(base / 'tools/studio_entry.py', 1024 * 1024)) == ENTRY_SHA
           and read(base / 'manifests/image.id').decode().strip() == IMAGE)
    return runner


def inputs(spec):
    request = dict(caption=spec['prompt'], duration=spec['seconds'], seed=spec['seed'], abc=False)
    return {'request.json': json.dumps(request, ensure_ascii=False).encode(), 'lyrics.txt': spec['lyrics'].encode()}


def check_inputs(work, config):
    incoming = work / 'input'
    verify(set(p.name for p in incoming.iterdir()) == set(config['input']))
    for name, expected in config['input'].items():
        verify(digest(read(incoming / name)) == expected)


def admission(runner):
    # Recheck host boot, GPU reservations, memory pressure and P2 state using the
    # pinned guard. The runner itself holds the shared locks and rechecks at start.
    program = "import json,runpy,sys;print(json.dumps(runpy.run_path(sys.argv[1])['idle']()))"
    result = subprocess.run([sys.executable, '-I', '-B', '-c', program, str(runner)],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            check=True, timeout=20)
    state = json.loads(result.stdout)
    verify(isinstance(state, list) and len(state) == 2 and all(isinstance(s, str) and s for s in state))
    return state


def confirm(proc, folder, runner, config, prior):
    # The proof stays on the host. Write it atomically so the runner never sees
    # an empty dispatch file. No second delivery of a proof after an interruption.
    expires = time.monotonic() + 45
    ready = folder / 'ready.json'
    while not ready.is_file():
        if proc.poll() is not None or time.monotonic() >= expires:
            raise ValueError('ACE admission unavailable')
        time.sleep(.1)
    data = receipt(ready)
    verify(data['configuration'] == config and re.fullmatch('[0-9a-f]{40}', data['nonce']))
    verify(prior is None or prior == data['admission'])
    verify(data['admission'] == admission(runner))
    check_inputs(folder.parent, config)
    verify(time.monotonic() < expires and 0 <= time.time() - ready.stat().st_mtime < 45
           and proc.poll() is None and not (runner.parents[1] / 'hold').exists())
    pending = folder / '.confirmation'
    with pending.open('x') as proof:
        proof.write(data['nonce'])
    os.link(pending, folder / 'dispatch')
    pending.unlink()


def launch(work, phase, config, prior, seconds):
    folder = work / phase
    base = work.parents[1]
    code = CHECK_FAILED if phase == 'check' else SONG_FAILED
    try:
        runner = deployment(base)
        check_inputs(work, config)
        verify(not (base / 'hold').exists())
        proc = subprocess.Popen([sys.executable, '-I', '-B', str(runner), work.name, phase], cwd=base,
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except INVALID as exc:
        raise Failed(code, phase) from exc
    try:
        confirm(proc, folder, runner, config, prior)
    except INVALID:
        # Withhold the proof. Let the guard release its own locks normally.
        # A timeout or ambiguous launch leaves our dispatch fence in place.
        proc.wait(timeout=60)
        verify(not (folder / 'dispatch').exists() and not (folder / 'run.json').exists())
        raise Failed(code, phase) from None
    budget = 100 if phase == 'check' else max(600, 300 + seconds * 3)
    # The host guard owns container deadlines and cleanup. A wait timeout
    # does not imply the job stopped and must never permit a second launch.
    proc.wait(timeout=budget + 180)


def passed(work, phase, config, prior):
    """Read existing evidence only. A restart must never dispatch a second check or song."""
    folder = work / phase
    verify(not (work.parents[1] / 'hold').exists())
    if (folder / 'failed.log').is_file():
        # The pinned runner writes run.json before docker start and failed.log
        # after its cleanup handler. Require matching release for a started job.
        if (folder / 'run.json').exists():
            verify(receipt(folder / 'run.json')['id'] == receipt(folder / 'released.json')['id'])
        raise Failed(CHECK_FAILED if phase == 'check' else SONG_FAILED, phase)
    ready = receipt(folder / 'ready.json')
    run = receipt(folder / 'run.json')
    released = receipt(folder / 'released.json')
    done = receipt(folder / 'passed.json')
    exit_state = receipt(folder / 'exit.json')
    verify(run['mode'] == phase and re.fullmatch('[a-f0-9]{64}', run['id'])
           and run['id'] == released['id'] and ready['admission'] == released['admission']
           and (prior is None or ready['admission'] == prior))
    verify(done['configuration'] == run['configuration'] == ready['configuration'] == config
           and re.fullmatch('[0-9a-f]{40}', ready['nonce'])
           and read(folder / 'dispatch').decode() == ready['nonce'])
    verify(not exit_state['Running'] and not exit_state['OOMKilled'] and exit_state['ExitCode'] == 0
           and math.isfinite(done['elapsed']) and 0 <= done['elapsed'] <= run['window'])
    return ready['admission']


def run(internal, spec, *, fresh, progress):
    work = location(internal)
    files = inputs(spec)
    config = dict(image=IMAGE, entry=ENTRY_SHA, input={name: digest(data) for name, data in files.items()})
    if fresh:
        try:
            deployment(work.parents[1])
            work.mkdir(mode=0o700)
            (work / '.opennova').write_bytes(internal.encode())
            (work / 'input').mkdir(mode=0o700)
            for name, data in files.items():
                (work / 'input' / name).write_bytes(data)
        except INVALID as exc:
            raise Failed(UNAVAILABLE, 'check') from exc
    verify(read(work / '.opennova') == internal.encode())
    prior = None
    for phase in ('check', 'song'):
        if fresh:
            progress(phase)
            launch(work, phase, config, prior, spec['seconds'])
        prior = passed(work, phase, config, prior)
    try:
        path, = (work / 'song/output').glob('*/music.wav')
        verify(path.resolve() == path)
        return path
    except INVALID as exc:
        raise Failed(BAD_OUTPUT, 'song') from exc


def frames(source, size):
    """The pinned Flash writer emits a standard 44-byte header and stereo PCM24."""
    samples, rest = divmod(size - 44, 6)
    verify(not rest and 0 < samples <= 600 * 48000)
    verify(source.read(44) == struct.pack('<4sI8sIHHIIHH4sI', b'RIFF', size - 8, b'WAVEfmt ', 16,
                                          1, 2, 48000, 288000, 6, 24, b'data', size - 44))
    return samples
