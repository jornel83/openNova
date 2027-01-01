"""Single dispatcher. Only this process and its installed runners need GPU access."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import uuid

import access
import music
import resident
from store import (Error, JOB, MAX_IMAGE, MAX_VIDEO, PART, SHA, VEDA_MEMORY_GIB, VEDA_SIZES, cancel,
                   check_h3_reference, cleanup, data_root, database, digest, encode, frame_name, image_job,
                   initialize, music_job, png_size, read_input, require, space, veda_job)

IMAGE = Path(__file__).resolve().parent / 'image'
TERMINAL = {'succeeded', 'failed'}
REASONS = {'spark_image_worker_start_failed', 'spark_image_worker_interrupted', 'spark_image_gpu_reserved',
           'spark_image_output_publish_failed', 'spark_image_deployment_unavailable', 'spark_image_memory_pressure',
           'spark_image_generation_failed'}


@contextmanager
def dispatcher(root):
    initialize(root)
    (root / 'work').mkdir(mode=0o700, exist_ok=True)
    with (root / 'worker.lock').open('a') as lock:
        # This lease is independent from the GPU locks taken by the deployed profile.
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # A daemonized Docker process can outlive the previous dispatcher,
        # even if this startup disables resident inference.
        if os.path.lexists(root / 'work' / resident.MARKER):
            resident.reconcile(root / 'work')
        yield


def next_job(root, db):
    row = db.execute("SELECT * FROM jobs WHERE status='running' ORDER BY seq LIMIT 1").fetchone()
    if row:
        return row
    while True:
        row = db.execute("""SELECT jobs.* FROM jobs, scheduler WHERE status='queued'
                            ORDER BY owner<=previous,owner,seq LIMIT 1""").fetchone()
        if not row or access.can_dispatch(root, db, row):
            return row
        cancel(db, row['owner'], row['id'])


def mark_running(db, row, reuse):
    receipt = row['receipt']
    if reuse:
        receipt = encode(dict(json.loads(receipt), status='running'))
    db.execute("UPDATE jobs SET status='running',started=?,receipt=? WHERE seq=?",
               (int(time.time()), receipt, row['seq']))
    db.execute("UPDATE scheduler SET previous=?", (row['owner'],))


def _claim(root, pool, stopping):
    """Release incompatible sessions before committing a one-way dispatch decision."""
    released = pool is None
    while True:
        with database(root, write=True) as db:
            row = next_job(root, db)
            if not row or (stopping and stopping()):
                return None, False, False, False
            fresh = row['status'] == 'queued'
            reuse = (pool is not None and fresh and row['internal'].startswith('h3-image-')
                     and resident.eligible(row) and resident.enabled_size(row))
            if released or (reuse and pool.compatible(row)):
                # A compatible session can expire during preparation. Leave
                # the cursor and job untouched until its monitor is ready.
                handoff = reuse and pool.session is not None
                if fresh and not handoff:
                    mark_running(db, row, reuse)
                return row, fresh, reuse, handoff
        # A failed release must leave the next job queued. Keep the API usable
        # during shutdown, then recheck cancellation, authorization and order.
        pool.close()
        released = True


def claim(root):
    row, fresh, _, _ = _claim(root, None, None)
    return row, fresh


def work_dir(root, internal):
    require(re.fullmatch(JOB, internal))
    path = root / 'work' / internal
    require(path.resolve() == path)
    return path


def prepare_veda(root, row, spec, video):
    """Materialize the trusted workflow. The container expects its runner inside /run/job."""
    checked = veda_job(row['internal'], spec)
    folder = work_dir(root, row['internal'])
    folder.mkdir(mode=0o700, exist_ok=False)
    for directory in ('input', 'output', 'user', 'temp'):
        (folder / directory).mkdir(mode=0o700)
    job = dict(id=row['internal'], memory_limit_gib=VEDA_MEMORY_GIB)
    graph = json.loads((video / 'veda_workflow.json').read_bytes())
    conditioning = graph['conditioning']['inputs']
    frames = checked['seconds'] * 24
    frames += (5 - frames) % 17
    if 'ratio' in checked:
        job['ratio'] = checked['ratio']
    width, height = VEDA_SIZES[checked.get('ratio', '9:16')]
    conditioning.update(prompt=spec['prompt'], length=frames, width=width, height=height)
    graph['summary']['inputs'].update(frames=frames, width=width, height=height)
    graph['noise']['inputs']['noise_seed'] = checked['seed']
    graph['sample']['inputs']['request_id'] = str(uuid.UUID(row['id'][5:]))
    if 'first_frame_sha256' in checked:
        key = checked['first_frame_sha256']
        with database(root) as db:
            data = read_input(db, row['owner'], key)
        name = frame_name(data)
        (folder / 'input' / name).write_bytes(data)
        graph['first_frame']['inputs']['image'] = name
        job['first_frame_sha256'] = key
    else:
        del graph['first_frame'], conditioning['first_frame']
    shutil.copyfile(video / 'veda_worker.py', folder / 'worker.py')
    (folder / 'job.json').write_text(encode(job))
    (folder / 'workflow.json').write_text(encode(graph))


def prepare(root, row, image, *, staging=None):
    """Build a private working directory from DB content and server-owned files only."""
    space(root)
    spec = json.loads(row['request'])
    require(digest(encode(spec).encode()) == row['fingerprint'])
    if row['internal'].startswith('veda_'):
        return prepare_veda(root, row, spec, image.parent / 'video')
    job = image_job(row['internal'], spec)
    folder = work_dir(root, row['internal']) if staging is None else staging / row['internal']
    folder.mkdir(mode=0o700, exist_ok=False)
    (folder / 'profile').symlink_to((image / 'spark_profile').resolve(strict=True), target_is_directory=True)
    (folder / 'job.json').write_text(encode(job))
    (folder / 'prompt.txt').write_bytes(spec['prompt'].encode())
    with database(root) as db:
        for n, key in enumerate(spec['references'], 1):
            data = read_input(db, row['owner'], key)
            check_h3_reference(spec, n - 1, data)
            target = 'reference.png' if n == 1 else f'reference-{n:02d}.png'
            (folder / target).write_bytes(data)


def invoke(image, folder, action):
    # Never execute a script from the writable job directory on the host.
    runner = image.parent / 'video/veda_worker.py' if folder.name.startswith('veda_') else image / 'spark_worker.py'
    result = subprocess.run([sys.executable, '-I', '-B', str(runner), action],
                            cwd=folder, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=30, check=True)
    return json.loads(result.stdout)


def store_media(db, seq, path, result, *, audio=False):
    """Validate and stream one bounded regular file in the receipt transaction."""
    require(path.resolve() == path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        size = info.st_size
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 12 <= size <= MAX_VIDEO)
        if audio:
            frames = music.frames(source, size)
            source.seek(0)
            expected = hashlib.file_digest(source, 'sha256').hexdigest()
        else:
            require(source.read(8)[4:] == b'ftyp')
            expected = result['sha256']
        source.seek(0)
        rid = db.execute('INSERT INTO outputs VALUES(?,0,?,zeroblob(?))', (seq, expected, size)).lastrowid
        h = hashlib.sha256()
        with db.blobopen('outputs', 'data', rid) as blob:
            while block := source.read(PART):
                h.update(block)
                blob.write(block)
            require(blob.tell() == size and h.hexdigest() == expected)
        result.update(bytes=size, sha256=expected)
        if audio:
            result['frames'] = frames


def veda_diagnostics(state, result):
    for field in ('exit_code', 'memory_peak_bytes'):
        if type(state.get(field)) is int:
            result[field] = state[field]
    if re.fullmatch(SHA, str(state.get('container_id'))):
        result['container_id'] = state['container_id']
    if state['status'] != 'failed':
        return
    # The original runner may include private paths and excerpts from generation.log.
    # Return only stable codes and resource diagnostics to the remote client.
    result.update(error_code='spark_veda_failed', error='Spark Veda generation failed.')
    if state.get('exit_code') == 137:
        if (state.get('error_code') == 'spark_veda_oom' and state.get('oom_killed') is True
                and state.get('oom_source') in ('docker_events', 'cgroup_memory_events')):
            result.update(error_code='spark_veda_oom', oom_killed=True, oom_source=state['oom_source'],
                          error=f'Spark Veda 内存不足（上限 {VEDA_MEMORY_GIB} GiB），系统已终止本次生成（退出码 137）。')
        else:
            result.update(error_code='spark_veda_killed', error='Spark Veda 进程被终止（退出码 137），未查到内存不足的证据。')


def publish_veda(root, row, state):
    spec = json.loads(row['request'])
    result = veda_job(row['id'], spec)
    status = state['status']
    require(status in ('queued', 'in_progress', 'completed', 'failed') and state['id'] == row['internal']
            and state['memory_limit_gib'] == result['memory_limit_gib']
            and state.get('ratio', '9:16') == result.get('ratio', '9:16')
            and state.get('first_frame_sha256') == result.get('first_frame_sha256'))
    result['status'] = status
    veda_diagnostics(state, result)
    if encode(result) == row['receipt']:
        return
    durable_status = {'completed': 'succeeded', 'failed': 'failed'}.get(status, 'running')
    with database(root, write=True) as db:
        if status == 'completed':
            require(state.get('exit_code') == 0 and re.fullmatch(SHA, state['sha256'])
                    and state['request_id'] == str(uuid.UUID(row['id'][5:]))
                    and re.fullmatch('sha256:' + SHA, state['image_id'])
                    and math.isfinite(state['inference_time_s']) and state['inference_time_s'] >= 0
                    and isinstance(state['veda_runs'], list) and len(encode(state['veda_runs'])) < 16384)
            for field in ('request_id', 'image_id', 'inference_time_s', 'veda_runs', 'sha256'):
                result[field] = state[field]
            folder = work_dir(root, row['internal'])
            store_media(db, row['seq'], folder / 'output/clip_00001_.mp4', result)
        db.execute("""UPDATE jobs SET status=?,receipt=?,finished=? WHERE seq=? AND status='running'""",
                   (durable_status, encode(result), int(time.time()) if durable_status in TERMINAL else None,
                    row['seq']))


def publish(root, row, state):
    """Translate an internal worker ID and atomically publish each verified PNG with its receipt."""
    spec = json.loads(row['request'])
    job = image_job(row['internal'], spec)
    require(isinstance(state, dict) and all(k in state and state[k] == v for k, v in job.items() if k != 'size'))
    status = state['status']
    require(status in {'queued', 'running', *TERMINAL})
    previous = json.loads(row['receipt'])
    committed = previous.get('outputs', [])
    expected = job.get('size') if status == 'succeeded' or state.get('outputs') else None
    if (('size' in state) != ('size' in job) or state.get('size') != job.get('size')
            or ('samplingSize' in state) != (expected is not None) or state.get('samplingSize') != expected):
        # Keep the dispatch fence until the original supervisor has finished.
        require(status in TERMINAL)
        status = 'failed'
        state = dict(reason='spark_image_output_publish_failed')
    result = dict(job, id=row['id'], status=status)
    if status == 'failed':
        reason = state.get('reason')
        result['reason'] = reason if reason in REASONS else 'spark_image_generation_failed'
    if 'count' in job:
        outputs = state.get('outputs', committed if status == 'failed' else [])
        require(isinstance(outputs, list) and len(outputs) <= job['count'])
        require(status != 'succeeded' or len(outputs) == job['count'])
        if outputs:
            result['outputs'] = outputs
    elif status == 'succeeded':
        result.update(bytes=state['bytes'], sha256=state['sha256'])
        outputs = [result]
    else:
        outputs = []
    require(outputs[:len(committed)] == committed)
    evidence = state.get('samplingSize', previous.get('samplingSize'))
    if outputs and 'size' in job:
        # A failed recovery can expose only the prefix and evidence already
        # committed by the original supervisor, never a guessed canvas.
        require(evidence == job['size'])
        result['samplingSize'] = evidence
    if result == previous:
        return
    folder = work_dir(root, row['internal'])
    pending = []
    for idx, item in enumerate(outputs[len(committed):], len(committed)):
        filename = 'output.png'
        if 'count' in job:
            require(set(item) == {'index', 'seed', 'bytes', 'sha256'} and item['index'] == idx
                    and item['seed'] == job.get('seed', 42) + idx)
            filename = f'output-{idx}.png'
        path = folder / filename
        require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= MAX_IMAGE)
        data = path.read_bytes()
        try:
            require(len(data) == item['bytes'] and digest(data) == item['sha256'])
            width, height = png_size(data)
            require('size' not in job or job['size'] == f'{width}x{height}')
        except Error:
            # A terminal native job cannot repair an invalid deliverable.
            # Retain any verified prefix and never enqueue a replacement.
            if status not in TERMINAL or 'size' not in job:
                raise
            status = 'failed'
            result = dict(job, id=row['id'], status=status, reason='spark_image_output_publish_failed')
            if idx:
                result.update(outputs=outputs[:idx], samplingSize=evidence)
            break
        pending.append((row['seq'], idx, item['sha256'], data))
    with database(root, write=True) as db:
        db.executemany('INSERT INTO outputs VALUES(?,?,?,?)', pending)
        db.execute("""UPDATE jobs SET status=?,receipt=?,finished=? WHERE seq=? AND status='running'""",
                   (status if status in TERMINAL else 'running', encode(result),
                    int(time.time()) if status in TERMINAL else None, row['seq']))


def process_music(root, row, fresh):
    # Keep the sole dispatcher lease for both phases. The API remains responsive
    # because no database transaction spans a wait for the runner or GPU.
    spec = json.loads(row['request'])
    require(digest(encode(spec).encode()) == row['fingerprint'])
    result = music_job(row['id'], spec)

    def update(db, status, phase, **fields):
        receipt = dict(result, status=status, phase=phase, **fields)
        db.execute("""UPDATE jobs SET status=?,receipt=?,finished=? WHERE seq=? AND status='running'""",
                   (status, encode(receipt), int(time.time()) if status in TERMINAL else None, row['seq']))

    def progress(phase):
        with database(root, write=True) as db:
            update(db, 'running', phase)

    try:
        if fresh:
            try:
                space(root)
            except Error as exc:
                raise music.Failed(music.UNAVAILABLE, 'check') from exc
        path = music.run(row['internal'], spec, fresh=fresh, progress=progress)
        # Once the runner has reported both passes and cleanup, an invalid
        # deliverable is a terminal failure, not an unknown dispatch.
        try:
            with database(root, write=True) as db:
                store_media(db, row['seq'], path, result, audio=True)
                update(db, 'succeeded', 'song')
        except (Error, ValueError, OSError) as exc:
            raise music.Failed(music.BAD_OUTPUT, 'song') from exc
    except music.Failed as failure:
        with database(root, write=True) as db:
            update(db, 'failed', failure.phase, error_code=failure.code)


def handoff_image(root, row, image, pool, stopping):
    """Prepare privately while queued. Only the original monitor can commit a send."""
    target = work_dir(root, row['internal'])
    with tempfile.TemporaryDirectory(dir=root / 'work', prefix='.prepare-') as temp:
        staging = Path(temp)
        folder = staging / row['internal']
        committed = False
        promoted = False

        def accept():
            nonlocal committed, promoted
            if os.path.lexists(target):
                raise OSError('existing image supervisor')
            with database(root, write=True) as db:
                current = next_job(root, db)
                if (not current or current['seq'] != row['seq'] or current['status'] != 'queued'
                        or current['internal'] != row['internal'] or current['owner'] != row['owner']
                        or current['fingerprint'] != row['fingerprint'] or (stopping and stopping())):
                    return False
                mark_running(db, current, True)
                # The open lease follows the rename. Keep this inside the
                # short write transaction so an I/O error rolls back both
                # the claim and the scheduler cursor. No ready signal yet.
                folder.rename(target)
                promoted = True
            committed = True
            return True

        try:
            prepare(root, row, image, staging=staging)
            result = pool.handoff(row, folder, target, accept)
        except Exception as exc:
            if committed:
                # The caller can only reconcile this original supervisor.
                raise OSError('spark_resident_result_unknown') from exc
        else:
            if committed:
                return result
        if promoted:
            # A database commit itself may fail after the atomic move.
            # Keep the supervisor intact on an uncertain or durable claim.
            with database(root, write=True) as db:
                current = db.execute('SELECT internal,status FROM jobs WHERE seq=?', (row['seq'],)).fetchone()
                if current and current['internal'] == row['internal'] and current['status'] == 'queued':
                    target.rename(folder)
    # No signal was sent. Re-enter the regular scheduler only after cleanup.
    # A failed cleanup leaves this job queued, cancellable and in its old place.
    pool.close()
    return None


def step(root, image=IMAGE, pool=None, *, stopping=None):
    row, fresh, reuse, handoff = _claim(root, pool, stopping)
    if not row:
        if pool is not None and not (stopping and stopping()):
            pool.poll()
        return False
    veda = row['internal'].startswith('veda_')
    song = row['internal'].startswith('music_')
    if handoff:
        state = handoff_image(root, row, image, pool, stopping)
        if state is None:
            return False
    elif fresh and not song:
        try:
            prepare(root, row, image)
        except (Error, ValueError, KeyError, TypeError, OSError):
            receipt = dict(json.loads(row['receipt']), status='failed')
            if veda:
                receipt.update(error_code='spark_veda_failed', error='Spark Veda preparation failed.')
            else:
                receipt.update(reason='spark_image_deployment_unavailable')
            with database(root, write=True) as db:
                db.execute("UPDATE jobs SET status='failed',receipt=?,finished=? WHERE seq=?",
                           (encode(receipt), int(time.time()), row['seq']))
            return True
    try:
        if song:
            process_music(root, row, fresh)
            return True
        folder = work_dir(root, row['internal'])
        # Never replay start. If it may have run, only inspect the original supervisor.
        if reuse:
            if not handoff:
                try:
                    state = pool.run(row, folder)
                except Exception as exc:
                    # The supervisor may already have received this job. Keep the
                    # original dispatch fence and reconcile through status only.
                    raise OSError('spark_resident_result_unknown') from exc
            require(isinstance(state, dict) and state.get('status') in TERMINAL)
        else:
            state = invoke(image, folder, 'start' if fresh else 'status')
        if veda:
            # Veda's start acknowledgement only contains the ID, unlike the image runner.
            if not (fresh and state == {'id': row['internal']}):
                publish_veda(root, row, state)
        else:
            publish(root, row, state)
    except (Error, ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError):
        # Keep the dispatch fence and pause further generation until the original
        # state can be reconciled. Status calls cannot launch another container.
        receipt = dict(json.loads(row['receipt']), status='in_progress' if veda else 'running', phase='manual_check')
        if encode(receipt) != row['receipt']:
            with database(root, write=True) as db:
                db.execute("UPDATE jobs SET receipt=? WHERE seq=? AND status='running'",
                           (encode(receipt), row['seq']))
            print('spark_worker_reconciliation_required', flush=True)
    return True


def collect(root, now):
    # Never retire the first job's identity while cleanup is still disputed.
    if os.path.lexists(root / 'work' / resident.MARKER):
        return
    for _ in range(32):
        with database(root, write=True) as db:
            retired, cleared = cleanup(db, now)
        for internal in retired:
            if internal.startswith('music_'):
                try:
                    music.remove(internal)
                except (OSError, RuntimeError, ValueError):
                    # An unexpected ACE path must not stop the shared dispatcher.
                    print('spark_music_cleanup_requires_review', flush=True)
                continue
            path = work_dir(root, internal)
            if path.exists():
                shutil.rmtree(path)
        if not retired and not cleared:
            break


def resident_pool(image):
    seconds = os.getenv('OPENNOVA_H3_RESIDENT_SECONDS', '')
    if not re.fullmatch(r'[1-9][0-9]{0,2}', seconds) or int(seconds) > resident.MAX_IDLE_SECONDS:
        return None
    return resident.Pool(image, int(seconds))


def main():
    os.umask(0o077)
    root = data_root()
    with dispatcher(root):
        collected = 0
        pool = resident_pool(IMAGE)
        stopped = False

        def stop(signum, frame):
            nonlocal stopped
            stopped = True

        if pool is not None:
            previous = signal.signal(signal.SIGTERM, stop)
        try:
            while not stopped:
                try:
                    now = int(time.time())
                    if now >= collected + 3600:
                        collect(root, now)
                        collected = now
                    busy = step(root, IMAGE, pool=pool, stopping=lambda: stopped)
                except (sqlite3.Error, OSError, Error):
                    print('spark_worker_storage_unavailable', flush=True)
                    if not stopped:
                        time.sleep(5)
                    continue
                if not stopped:
                    time.sleep(2 if busy else 1)
        finally:
            if pool is not None:
                try:
                    pool.close()
                finally:
                    signal.signal(signal.SIGTERM, previous)


if __name__ == '__main__':
    main()
