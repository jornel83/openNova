"""Veda over the bound private API, or the original SSH worker for SSH jobs."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tarfile
import time
import uuid

if __package__:
    from . import spark_h3
else:
    import spark_h3

MODEL = 'minimax-h3-veda'
SIZES = {'9:16': (576, 1024), '16:9': (1024, 576)}
ROOT = Path(__file__).resolve().parent
MEMORY_ENV = 'OPENNOVA_VEDA_MEMORY_GIB'
SparkError = spark_h3.transport.SparkError


def api_enabled():
    return 'OPENNOVA_SPARK_API_FD' in os.environ


def api_record(state):
    return 'sparkApi' in state or state.get('transport', 'ssh') != 'ssh'


def memory_limit_gib():
    # Executor policy, never part of the model-authored generation config.
    if api_enabled():
        return 64
    value = os.environ.get(MEMORY_ENV, '64')
    if not re.fullmatch('[0-9]{2}', value) or not 48 <= int(value) <= 80:
        raise ValueError(f'{MEMORY_ENV} 必须是 48 到 80 之间的整数，单位为 GiB。')
    return int(value)


def prepare(config, directory, *, api=False):
    frame, prompt, duration, seed = spark_h3.first_frame_settings(
        config, directory, max_duration=15, profile='Veda', optional_frame=True, ratios=tuple(SIZES))
    ratio = config.get('ratio', '9:16')
    width, height = SIZES[ratio]
    target_frames = duration * 24
    # The H3 conditioning node needs frame counts on its 17k+5 grid.
    native_frames = target_frames + (5 - target_frames) % 17
    # Omit the default ratio to keep existing request.json and upload manifests identical.
    return frame, {'prompt': prompt, 'seconds': duration, 'seed': seed, 'width': width, 'height': height,
                   **({'ratio': ratio} if ratio != '9:16' else {}),
                   'memory_limit_gib': 64 if api else memory_limit_gib(),
                   'fps': 24, 'frames': native_frames, 'steps': 4,
                   'generated_sparsity': '90%', 'reference_sparsity': '90%'}


def job_directory(task_id):
    if not re.fullmatch(r'veda_[a-f0-9]{32}', task_id):
        raise ValueError('Invalid Veda job ID.')
    return 'opennova-video/' + task_id


def api_origin(binding, task_id, frame, fields):
    job_directory(task_id)
    origin = {'provider': MODEL, 'id': task_id, 'transport': 'api', 'sparkApi': binding,
              'memory_limit_gib': 64, 'seconds': fields['seconds'], 'seed': fields['seed'],
              'promptSha256': hashlib.sha256(fields['prompt'].encode()).hexdigest()}
    if 'ratio' in fields:
        origin['ratio'] = fields['ratio']
    if frame is not None:
        if not 0 < len(frame) <= 30 * 1024 * 1024 or not frame.startswith((b'\x89PNG\r\n\x1a\n', b'\xff\xd8\xff')):
            raise SparkError('spark_upload_conflict')
        origin['first_frame_sha256'] = hashlib.sha256(frame).hexdigest()
    return origin


def _digest(value):
    return isinstance(value, str) and re.fullmatch('[a-f0-9]{64}', value)


def _api_receipt(origin, remote):
    """Accept only evidence tied to the requested take. Never relay remote logs."""
    invalid = SparkError('spark_api_invalid_response')
    status = remote.get('status')
    if (not isinstance(status, str) or status not in (*spark_h3.STATES, 'cancelled')
            or any(remote.get(k) != origin[k] for k in ('id', 'promptSha256', 'memory_limit_gib', 'seconds', 'seed'))
            or any(type(remote[k]) is not int for k in ('memory_limit_gib', 'seconds', 'seed'))
            or remote.get('ratio', '9:16') != origin.get('ratio', '9:16')
            or remote.get('first_frame_sha256') != origin.get('first_frame_sha256')):
        raise invalid
    if remote.get('phase') == 'manual_check':
        raise SparkError('spark_submit_unconfirmed')
    result = {**origin, 'status': status}
    if status == 'completed':
        size = remote.get('bytes')
        if (type(size) is not int or not 0 < size <= 512 * 1024 * 1024 or not _digest(remote.get('sha256'))
                or remote.get('request_id') != str(uuid.UUID(origin['id'][5:]))):
            raise invalid
        result.update(bytes=size, sha256=remote['sha256'], request_id=remote['request_id'])
        image = remote.get('image_id')
        if isinstance(image, str) and re.fullmatch(r'sha256:[a-f0-9]{64}', image):
            result['image_id'] = image
        seconds = remote.get('inference_time_s')
        if type(seconds) in (int, float) and 0 <= seconds < 10**9:
            result['inference_time_s'] = seconds
        runs = remote.get('veda_runs')
        if isinstance(runs, list):
            result['veda_runs'] = []
            for run in runs[:16]:
                if (isinstance(run, dict) and type(run.get('evaluations')) is int
                        and type(run.get('failed')) is bool and isinstance(run.get('calls'), dict)
                        and isinstance(run.get('backends'), list)):
                    calls = {k: n for k, n in run['calls'].items()
                             if re.fullmatch('[a-z0-9_-]{1,32}', k) and type(n) is int}
                    backends = [v for v in run['backends'] if isinstance(v, str) and re.fullmatch('[a-z0-9_-]{1,32}', v)]
                    result['veda_runs'].append(dict(evaluations=run['evaluations'], failed=run['failed'],
                                                    calls=calls, backends=backends))
    for key in ('exit_code', 'memory_peak_bytes'):
        if type(remote.get(key)) is int:
            result[key] = remote[key]
    if type(remote.get('oom_killed')) is bool:
        result['oom_killed'] = remote['oom_killed']
    if remote.get('oom_source') in ('docker_events', 'cgroup_memory_events'):
        result['oom_source'] = remote['oom_source']
    if status == 'failed':
        code = remote.get('error_code')
        if code not in ('spark_veda_oom', 'spark_veda_killed') or (
                code == 'spark_veda_oom' and not (result.get('oom_killed') and result.get('oom_source'))):
            code = 'spark_veda_failed'
        result.update(error=code, error_code=code)
    return result


class Api:
    """Consume FD 3 once for an entire CLI invocation, including polling and download."""
    def __init__(self):
        if __package__ and '.' in __package__:
            from .. import spark_api
        else:
            sys.path.insert(0, str(ROOT.parent))
            try:
                import spark_api
            finally:
                sys.path.pop(0)
        self.error = spark_api.ApiError
        try:
            self.client = spark_api.Client.from_fd()
        except self.error as error:
            raise SparkError(error.code) from None
        self.binding = self.client.binding

    def origin(self, state):
        if state.get('sparkApi') != self.binding:
            raise SparkError('spark_api_identity_changed')
        if (state.get('transport') != 'api' or 'host' in state or state.get('provider') != MODEL
                or not isinstance(state.get('id'), str) or not re.fullmatch('veda_[a-f0-9]{32}', state['id'])
                or not _digest(state.get('promptSha256'))
                or 'first_frame_sha256' in state and not _digest(state['first_frame_sha256'])
                or type(state.get('memory_limit_gib')) is not int or state['memory_limit_gib'] != 64
                or type(state.get('seconds')) is not int or not 4 <= state['seconds'] <= 15
                or state.get('ratio', '9:16') not in tuple(SIZES)
                or type(state.get('seed')) is not int or not 0 <= state['seed'] <= 2147483647):
            raise SparkError('spark_api_invalid_job')
        return {k: state[k] for k in ('provider', 'id', 'transport', 'sparkApi', 'memory_limit_gib',
                                      'seconds', 'seed', 'ratio', 'promptSha256', 'first_frame_sha256') if k in state}

    def check(self, origin, *, submitting=False):
        try:
            info = self.client.check(origin['sparkApi'], MODEL)
        except self.error as error:
            if error.code == 'spark_api_forbidden':
                raise self.error('spark_api_video_not_granted') from None
            raise
        # Older private services omit the role. A guest linkage always
        # requires an authenticated guest, including on the private port.
        user = origin['sparkApi']['userId']
        if user.startswith('guest_'):
            if info.get('role') != 'guest' or not re.fullmatch('guest_[a-f0-9]{32}', user):
                raise self.error('spark_api_identity_changed')
        elif 'role' in info and (info['role'] != 'owner' or user != 'owner'):
            raise self.error('spark_api_identity_changed')
        models = info['models']
        if (not all(isinstance(model, str) and model and model.strip() == model for model in models)
                or len(set(models)) != len(models)):
            raise self.error('spark_api_invalid_response')
        if type(info.get('vedaMemoryGiB')) is not int or info['vedaMemoryGiB'] != 64:
            raise self.error('spark_upload_memory_changed')
        # An older service may still have a completed landscape job after rollback.
        # Checking a receipt is safe even when new submissions are unavailable.
        if submitting and origin.get('ratio') == '16:9':
            ratios = info.get('vedaRatios')
            if not isinstance(ratios, list) or '16:9' not in ratios:
                raise self.error('spark_api_landscape_unsupported')

    def submit(self, state, frame, fields, *, before_put=None):
        origin = self.origin(state)
        if origin != api_origin(self.binding, state['id'], frame, fields):
            raise SparkError('spark_upload_conflict')
        progress = spark_h3.transport._progress
        progress('connecting')
        try:
            if frame is not None:
                self.client.begin_window(880)
            self.check(origin, submitting=True)
        except self.error as error:
            raise SparkError(error.code, before_dispatch=True) from None
        references = []
        if frame is not None:
            digest = origin['first_frame_sha256']
            references.append(digest)
            progress('verifying', upload=(0, len(frame), 0))
            try:
                self.client.upload(digest, frame, verify_prefix=True,
                                   progress=lambda *counts: progress('uploading', upload=counts))
                # A slow upload can take many minutes. Recheck the original
                # instance and policy before changing from staging to dispatch.
                if before_put:
                    self.check(origin, submitting=True)
            except self.error as error:
                if error.code in ('spark_api_conflict', 'spark_api_invalid_response'):
                    raise SparkError('spark_upload_conflict') from None
                if error.code == 'spark_api_unavailable':
                    raise SparkError('spark_upload_interrupted') from None
                raise SparkError(error.code, before_dispatch=True) from None
            progress('verifying', upload=(len(frame), len(frame), 0))
        if before_put is None:
            return {'id': origin['id'], 'status': 'staged'}
        payload = dict(model=MODEL, prompt=fields['prompt'], seconds=origin['seconds'],
                       seed=origin['seed'], references=references)
        if 'ratio' in origin:
            payload['ratio'] = origin['ratio']
        # The durable receipt crosses from explicit upload recovery to GET-only
        # recovery *before* the first possible job PUT.
        before_put()
        progress('submitting')
        try:
            return _api_receipt(origin, self.client.submit(origin['id'], payload))
        except self.error as error:
            if error.code in ('spark_api_unauthorized', 'spark_api_forbidden', 'spark_api_rate_limited',
                              'spark_api_quota_daily', 'spark_api_queue_full', 'spark_api_upload_limit', 'spark_api_upload_rate',
                              'spark_api_storage_full', 'spark_api_quota_video_daily', 'spark_api_duration_limit'):
                raise SparkError(error.code, before_dispatch=True) from None
            raise SparkError('spark_submit_unconfirmed') from None

    def status(self, state):
        origin = self.origin(state)
        if state.get('error_code') in ('spark_upload_interrupted', 'spark_upload_conflict'):
            raise SparkError(state['error_code'])
        spark_h3.transport._progress('checking')
        try:
            self.client.begin_window()
            self.check(origin)
            remote = self.client.status(origin['id'])
        except self.error as error:
            code = 'spark_submit_unconfirmed' if error.code == 'spark_api_missing' else error.code
            raise SparkError(code) from None
        result = _api_receipt(origin, remote)
        if state.get('status') == 'succeeded' and (
                result['status'] != 'completed' or any(state.get(k) != result[k] for k in ('bytes', 'sha256'))):
            raise SparkError('spark_api_conflict')
        return result

    def download(self, task, path):
        try:
            self.client.download(task['id'], 0, path, task['bytes'])
        except self.error as error:
            raise SparkError(error.code) from None


def _files(task_id, frame, fields):
    graph = json.loads((ROOT / 'veda_workflow.json').read_text())
    conditioning = graph['conditioning']['inputs']
    width, height = SIZES[fields.get('ratio', '9:16')]
    conditioning.update(prompt=fields['prompt'], length=fields['frames'], width=width, height=height)
    graph['summary']['inputs'].update(frames=fields['frames'], width=width, height=height)
    graph['noise']['inputs']['noise_seed'] = fields['seed']
    graph['sample']['inputs']['request_id'] = str(uuid.UUID(task_id[5:]))
    job = {'id': task_id, 'memory_limit_gib': fields['memory_limit_gib']}
    if 'ratio' in fields:
        job['ratio'] = fields['ratio']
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
