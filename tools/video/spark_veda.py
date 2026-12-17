"""Submit Spark ComfyUI text or first-frame generation without a public server."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shlex
import tarfile
import time
import uuid

if __package__:
    from . import spark_h3
else:
    import spark_h3

MODEL = 'minimax-h3-veda'
ROOT = Path(__file__).resolve().parent
MEMORY_ENV = 'OPENNOVA_VEDA_MEMORY_GIB'


def memory_limit_gib():
    # Executor policy, never part of the model-authored generation config.
    value = os.environ.get(MEMORY_ENV, '64')
    if not re.fullmatch('[0-9]{2}', value) or not 48 <= int(value) <= 80:
        raise ValueError(f'{MEMORY_ENV} 必须是 48 到 80 之间的整数，单位为 GiB。')
    return int(value)


def prepare(config, directory):
    frame, prompt, duration, seed = spark_h3.first_frame_settings(
        config, directory, max_duration=15, profile='Veda', optional_frame=True)
    target_frames = duration * 24
    # The H3 conditioning node needs frame counts on its 17k+5 grid.
    native_frames = target_frames + (5 - target_frames) % 17
    return frame, {'prompt': prompt, 'seconds': duration, 'seed': seed, 'width': 576, 'height': 1024,
                   'memory_limit_gib': memory_limit_gib(),
                   'fps': 24, 'frames': native_frames, 'steps': 4,
                   'generated_sparsity': '90%', 'reference_sparsity': '90%'}


def job_directory(task_id):
    if not re.fullmatch(r'veda_[a-f0-9]{32}', task_id):
        raise ValueError('Invalid Veda job ID.')
    return 'opennova-video/' + task_id


def _files(task_id, frame, fields):
    graph = json.loads((ROOT / 'veda_workflow.json').read_text())
    conditioning = graph['conditioning']['inputs']
    conditioning.update(prompt=fields['prompt'], length=fields['frames'])
    graph['summary']['inputs']['frames'] = fields['frames']
    graph['noise']['inputs']['noise_seed'] = fields['seed']
    graph['sample']['inputs']['request_id'] = str(uuid.UUID(task_id[5:]))
    job = {'id': task_id, 'memory_limit_gib': fields['memory_limit_gib']}
    files = [('worker.py', (ROOT / 'veda_worker.py').read_bytes())]
    if frame is None:
        # The deployed T6 text workflow uses this node with its optional image disconnected.
        del graph['first_frame'], conditioning['first_frame']
    else:
        image = frame if isinstance(frame, bytes) else frame.read_bytes()
        if (not image.startswith((b'\x89PNG\r\n\x1a\n', b'\xff\xd8\xff')) or
                'expected_frame_sha256' in fields and fields['expected_frame_sha256'] != hashlib.sha256(image).hexdigest()):
            raise spark_h3.transport.SparkError('spark_upload_conflict')
        name = 'frame.png' if image.startswith(b'\x89PNG') else 'frame.jpg'
        graph['first_frame']['inputs']['image'] = name
        job['first_frame_sha256'] = hashlib.sha256(image).hexdigest()
    files.extend([('job.json', json.dumps(job).encode()),
                  ('workflow.json', json.dumps(graph, ensure_ascii=False).encode())])
    if frame is not None:
        files.append(('input/' + name, image))
    return files


def _packet_size(rate):
    # Aim for ~30 seconds of useful progress on each round trip. A failed
    # packet is reconciled by probing the on-disk SHA, never a guessed offset.
    return max(128 * 1024, min(4 * 1024 * 1024, rate * 30))


def _packet_timeout(size, rate):
    # Include sign-in/SSH handshake time, the receiver and room for jitter.
    return min(240, max(60, 45 + 2 * size / max(2048, rate or 4096)))


def _transfer(hostname, task_id, files, *, resume=False, stage_only=False):
    transport = spark_h3.transport
    deadline = time.monotonic() + 880
    receiver = (ROOT / 'veda_upload.py').read_text()
    manifest = json.dumps({name: [len(body), hashlib.sha256(body).hexdigest()]
                           for name, body in files}, separators=(',', ':'))
    header = b''.join(payload for _, payload in files[:-1])
    image = files[-1][1]
    total = len(image)
    if not 0 < total <= 30 * 1024 * 1024:
        raise transport.SparkError('spark_upload_conflict')
    offset = rate = failures = 0
    include_header = True
    action = 'probe' if resume else 'new'
    commit_sent = False
    conflict = transport.SparkError('spark_upload_conflict')
    interrupted = transport.SparkError('spark_upload_interrupted')
    if resume:
        transport._progress('verifying', upload=(0, total, 0))
    else:
        transport._progress('connecting')
    while True:
        start = time.monotonic()
        if start >= deadline:
            break
        chunk = b''
        body = None
        if action in ('new', 'append'):
            chunk = image[offset:offset + _packet_size(rate)]
            body = (header if include_header else b'') + chunk
            transport._progress('uploading', failures, upload=(offset, total, rate))
        elif action == 'start':
            commit_sent = True
            transport._progress('submitting', failures)
        command = shlex.join(['python3', '-I', '-B', '-c', receiver, task_id, action, manifest,
                              str(offset), hashlib.sha256(image[:offset]).hexdigest(),
                              str(len(chunk)), hashlib.sha256(chunk).hexdigest()])
        timeout = _packet_timeout(len(body or b''), rate)
        try:
            with transport.upload_window(min(deadline, start + timeout)):
                reply = spark_h3.run_ssh(hostname, command, body=body)
        except OSError as exc:
            # A failed initial connection before sending a byte can be
            # retried normally. Once an ID may exist, only probe that ID.
            early = action == 'new' and getattr(exc, 'before_dispatch', False)
            if action == 'new' and getattr(exc, 'code', None) == 'spark_auth_failed':
                raise transport.SparkError('spark_auth_failed', before_dispatch=True) from None
            if early and (not exc.retryable or failures == len(transport.RETRY_DELAYS)):
                raise
            if not early:
                action = 'probe'
            reply = None
        if reply is not None and (not isinstance(reply, dict) or reply.get('id') != task_id):
            raise conflict
        if reply is None or reply.get('status') in ('busy', 'interrupted'):
            if body:
                rate //= 2
            if reply is not None:
                action = 'probe'
            if failures == len(transport.RETRY_DELAYS):
                break
            delay = transport.RETRY_DELAYS[failures]
            if deadline <= time.monotonic() + delay:
                break
            failures += 1
            transport._progress('retrying', failures, 'spark_upload_interrupted')
            time.sleep(delay)
            continue
        status = reply.get('status')
        if isinstance(status, str) and status in spark_h3.STATES:
            if stage_only:
                raise conflict
            return reply
        if status != 'partial' or action == 'start':
            raise conflict
        current = reply.get('offset')
        if (type(current) is not int or not offset <= current <= total or
                reply.get('prefix') != hashlib.sha256(image[:current]).hexdigest() or
                type(reply.get('needMetadata')) is not bool or
                body is not None and current != offset + len(chunk)):
            raise conflict
        if current > offset:
            if body is not None:
                rate = max(1, int((current - offset) / max(time.monotonic() - start, 0.001)))
            # Only confirmed progress resets the retry limit.
            failures = 0
        include_header = reply['needMetadata']
        offset = current
        if offset < total:
            action = 'append'
        else:
            if include_header:
                raise conflict
            transport._progress('verifying', failures, upload=(offset, total, rate))
            if stage_only:
                return {'id': task_id, 'status': 'staged'}
            action = 'start'
    if commit_sent:
        raise transport.SparkError('spark_submit_unconfirmed')
    raise interrupted


def resume_upload(hostname, task_id, frame, fields, *, stage_only=False):
    """Verify a saved first frame and finish only the original Spark handoff."""
    job_directory(task_id)
    if frame is None or type(stage_only) is not bool:
        raise spark_h3.transport.SparkError('spark_upload_conflict')
    return _transfer(hostname, task_id, _files(task_id, frame, fields), resume=True, stage_only=stage_only)


def submit(hostname, task_id, frame, fields):
    directory = job_directory(task_id)
    files = _files(task_id, frame, fields)
    if frame is not None:
        return _transfer(hostname, task_id, files)
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode='w') as archive:
        for key, data in files:
            header = tarfile.TarInfo(key)
            header.size = len(data)
            header.mode = 0o600
            archive.addfile(header, io.BytesIO(data))
    # Only the validated job ID is interpolated in a shell command. Prompt and image are archive data.
    command = (f'umask 077 && mkdir -p opennova-video && mkdir {directory} && cd {directory} && '
               'exec 9>dispatch.lock && flock -x 9 && mkdir input output user temp && '
               'tar -xf - && python3 worker.py start')
    archive_bytes = payload.getvalue()
    return spark_h3.transport.dispatch(
        hostname, lambda: spark_h3.run_ssh(hostname, command, body=archive_bytes),
        task_id=task_id, lookup=lambda: _lookup(hostname, task_id), probe=lambda: spark_h3.probe(hostname))


def _lookup(hostname, task_id):
    directory = job_directory(task_id)
    pending = shlex.quote(json.dumps({'id': task_id, 'status': 'queued'}))
    absent = shlex.quote(json.dumps({'id': task_id, 'status': 'missing', 'absent': True}))
    uncertain = shlex.quote(json.dumps({'id': task_id, 'status': 'missing'}))
    # A connection can be lost before, during, or after the upload. A live uploader owns
    # dispatch.lock until start() has persisted the job and transferred the supervisor lease.
    # An inaccessible parent, a symlink or a partially created directory is
    # never proof of absence. The submit side additionally uses exclusive mkdir.
    command = (f'if [ -d {directory} ]; then cd {directory} && '
               f'if [ ! -f state.json ] && [ -f dispatch.lock ] && ! flock -n dispatch.lock true; then echo {pending}; '
               f'elif [ -f state.json ]; then python3 worker.py status; else echo {uncertain}; fi; '
               f'elif [ -x . ] && [ ! -e {directory} ] && [ ! -L {directory} ] && '
               f'{{ {{ [ -d opennova-video ] && [ -x opennova-video ]; }} || '
               f'{{ [ ! -e opennova-video ] && [ ! -L opennova-video ]; }}; }}; then echo {absent}; '
               f'else echo {uncertain}; fi')
    return spark_h3.run_ssh(hostname, command)


def status(hostname, task_id):
    return spark_h3.transport.read(lambda: _lookup(hostname, task_id))


def download(hostname, task_id, output):
    command = f'cd {job_directory(task_id)} && cat output/clip_00001_.mp4'
    spark_h3.transport.read(lambda: spark_h3.run_ssh(hostname, command, output=output), output=output)
