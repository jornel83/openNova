"""Submit Spark ComfyUI text or first-frame generation without a public server."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shlex
import tarfile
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


def submit(hostname, task_id, frame, fields):
    directory = job_directory(task_id)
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
        image = frame.read_bytes()
        name = 'frame.png' if image.startswith(b'\x89PNG') else 'frame.jpg'
        graph['first_frame']['inputs']['image'] = name
        job['first_frame_sha256'] = hashlib.sha256(image).hexdigest()
        files.append(('input/' + name, image))
    files.extend([('job.json', json.dumps(job).encode()),
                  ('workflow.json', json.dumps(graph, ensure_ascii=False).encode())])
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
