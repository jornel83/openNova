#!/usr/bin/env python3
"""openNova video tools: Ark, Bailian and Spark generation with local FFmpeg editing."""
import argparse
import base64
from contextlib import contextmanager, ExitStack
import fcntl
import hashlib
from fractions import Fraction
from http.client import HTTPException
import json
import math
import mimetypes
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import uuid
if __package__:
    from . import aesthetic_edit, happywan, spark_h3, spark_veda
else:
    # The archived tool runs with Python's isolated mode (-I).
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import aesthetic_edit
    import happywan
    import spark_h3
    import spark_veda
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from urllib.parse import urlparse

API_BASE = 'https://ark.cn-beijing.volces.com/api/v3'
TASKS = '/contents/generations/tasks'
ASSET_FRAME = re.compile(r'asset://asset-[A-Za-z0-9_-]+\Z')
VEDA_RESUME_ENV = 'OPENNOVA_VEDA_RESUME_UPLOAD'
VEDA_RECOVERABLE = ('spark_submit_unconfirmed', 'spark_upload_interrupted')


class VideoError(Exception):
    pass


class RetryableVideoError(VideoError):
    """A known task can be queried or downloaded again after this failure."""


class VideoPreflightError(VideoError):
    """Generation validation failed before any submission was attempted."""


class ArkSubmissionRejected(VideoError):
    # Allowlist only structured, definitive POST rejections, not HTTP 400 in general.
    code = 'InputImageSensitiveContentDetected.PrivacyInformation'


def redact_credentials(message, key):
    for secret in (key, os.environ.get('DASHSCOPE_API_KEY', '').strip()):
        if secret:
            message = message.replace(secret, '[REDACTED]')
    return message


def safe_message(value, key=''):
    message = redact_credentials(str(value), key)
    # Input media URLs can contain short-lived storage credentials.
    message = re.sub(r'https?://[^\s\'"<>]+\?[^\s\'"<>]+', '[SIGNED_URL_REDACTED]', message)
    message = re.sub(r'data:image/[\w.+-]+;base64,[A-Za-z0-9+/=]+', '[IMAGE_DATA_REDACTED]', message)
    message = re.sub(r'data:(?:audio|video)/[\w.+-]+;base64,[A-Za-z0-9+/=]+', '[MEDIA_DATA_REDACTED]', message)
    return message[:1500]


def request_json(method, path, key, payload=None):
    body = None if payload is None else json.dumps(payload).encode()
    request = Request(API_BASE + path, data=body, method=method, headers={
        'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'})
    try:
        with urlopen(request, timeout=90) as response:
            return json.load(response)
    except HTTPError as error:
        raw = error.read().decode('utf-8', errors='replace')
        try:
            envelope = json.loads(raw)
        except ValueError:
            envelope = None
        detail = envelope.get('error', raw) if isinstance(envelope, dict) else raw
        message = f'HTTP {error.code}: {safe_message(detail, key)}'
        if method == 'POST' and path == TASKS and isinstance(envelope, dict):
            # Ark documents a top-level generation id. Even on an unexpected HTTP
            # error it takes precedence over classification as a refused submission.
            task_id = envelope.get('id')
            if isinstance(task_id, str) and re.fullmatch(r'[A-Za-z0-9_-]+', task_id):
                return {'id': task_id}
            if (error.code == 400 and isinstance(detail, dict)
                    and detail.get('code') == ArkSubmissionRejected.code
                    and isinstance(detail.get('message'), str) and detail['message'].strip()
                    and all(source.get(field) is None for source in (envelope, detail)
                            for field in ('id', 'task_id'))):
                raise ArkSubmissionRejected(message) from None
        errtype = RetryableVideoError if error.code in (408, 429) or error.code >= 500 else VideoError
        raise errtype(message) from None
    except (URLError, TimeoutError, HTTPException, ValueError) as error:
        raise RetryableVideoError(f'API request interrupted: {safe_message(error, key)}. '
                                  'Submission is not automatically retried.') from None


def safe_message_json(value, key):
    return redact_credentials(json.dumps(value, ensure_ascii=False), key)


def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    file = tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                      suffix='.tmp', delete=False)
    temporary = Path(file.name)
    try:
        with file:
            json.dump(value, file, ensure_ascii=False, indent=2)
            file.flush()
            os.fsync(file.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def number(value, low, high, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
        raise VideoError(f'{name} must be a number between {low} and {high}.')
    return value


def build_payload(config, directory):
    if not isinstance(config, dict):
        raise VideoError('config must be an object.')
    allowed = {'model', 'prompt', 'duration', 'ratio', 'resolution', 'generate_audio',
               'reference_images', 'reference_videos', 'omni_reference_task_type',
               'first_frame', 'first_frame_path', 'watermark', 'return_last_frame'}
    if set(config) - allowed:
        raise VideoError('Unsupported generation config fields; credentials belong in ARK_API_KEY.')
    prompt = config.get('prompt')
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 30000:
        raise VideoError('prompt must contain 1–30000 characters.')
    duration = number(config.get('duration', 10), 4, 30, 'duration')
    if int(duration) != duration:
        raise VideoError('duration must be a whole number of seconds.')
    has_first_frame = 'first_frame' in config or 'first_frame_path' in config
    ratio = config.get('ratio', 'adaptive' if has_first_frame else '9:16')
    resolution = config.get('resolution', '720p')
    if ratio not in ('21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'):
        raise VideoError('Unsupported ratio.')
    if resolution not in ('480p', '720p', '1080p'):
        raise VideoError('Unsupported resolution.')
    audio = config.get('generate_audio', True)
    if not isinstance(audio, bool):
        raise VideoError('generate_audio must be boolean.')
    model = config.get('model', 'doubao-seedance-2-5-260628')
    if not isinstance(model, str) or not model:
        raise VideoError('model must be an enabled Ark model or endpoint ID.')
    if model.strip().lower().startswith('happywan'):
        raise VideoError('Choose happywan or happywan-prime for Bailian generation.')
    for field in ('watermark', 'return_last_frame'):
        if field in config and not isinstance(config[field], bool):
            raise VideoError(f'{field} must be boolean.')
    images = config.get('reference_images', [])
    if not isinstance(images, list) or len(images) > 30 or not all(isinstance(x, str) and x for x in images):
        raise VideoError('reference_images must contain at most 30 local image paths.')
    videos = config.get('reference_videos', [])
    if not isinstance(videos, list) or len(videos) > 10 or not all(isinstance(x, str) and x for x in videos):
        raise VideoError('reference_videos must contain at most 10 local video paths.')
    if 'omni_reference_task_type' in config and config['omni_reference_task_type'] != 'reference':
        raise VideoError('Only omni_reference_task_type=reference is supported.')
    if has_first_frame:
        if 'first_frame' in config:
            frame = config['first_frame']
            if not isinstance(frame, str) or len(frame) > 256 or not ASSET_FRAME.fullmatch(frame):
                raise VideoError('first_frame must be an asset://asset-... URI for an approved image asset.')
            if not isinstance(config.get('model'), str) or not config['model'].strip():
                raise VideoError('first_frame requires an explicit enabled model or endpoint ID.')
            if 'first_frame_path' in config:
                raise VideoError('Supply a single first frame, either an asset or a local image.')
        else:
            name = config['first_frame_path']
            if not isinstance(name, str) or not name or '://' in name:
                raise VideoError('first_frame_path requires a local PNG or JPEG image.')
            path = (directory / name).resolve()
            if not path.is_file() or not 0 < path.stat().st_size <= 30 * 1024 * 1024:
                raise VideoError('First frame is missing, empty or larger than 30 MiB.')
            image = path.read_bytes()
            if image.startswith(b'\x89PNG\r\n\x1a\n'):
                media = 'image/png'
            elif image.startswith(b'\xff\xd8\xff'):
                media = 'image/jpeg'
            else:
                raise VideoError('first_frame_path requires PNG or JPEG data.')
            frame = f'data:{media};base64,{base64.b64encode(image).decode("ascii")}'
        if images or videos or 'omni_reference_task_type' in config:
            raise VideoError('first_frame cannot be combined with reference_images, reference_videos or omni_reference_task_type.')
        if model.startswith('doubao-seedance-2-0-') and duration > 15:
            raise VideoError('Seedance 2.0 first-frame duration must be between 4 and 15 seconds.')
        if model.startswith('doubao-seedance-2-0-fast-') and resolution == '1080p':
            raise VideoError('Seedance 2.0 Fast first-frame resolution must be 480p or 720p.')
        if model.startswith('doubao-seedance-2-5-') and ratio != 'adaptive':
            raise VideoError('Seedance 2.5 first-frame ratio must be adaptive.')
    if videos and not (model.startswith('doubao-seedance-2-5-') or model.startswith('ep-')):
        raise VideoError('Video references require Seedance 2.5 or a compatible endpoint ID.')
    payload = {'model': model, 'duration': int(duration), 'ratio': ratio,
               'resolution': resolution, 'generate_audio': audio,
               'content': [{'type': 'text', 'text': prompt}]}
    for field in ('watermark', 'return_last_frame'):
        if field in config:
            payload[field] = config[field]
    if has_first_frame:
        payload['content'].append({'type': 'image_url', 'role': 'first_frame',
                                   'image_url': {'url': frame}})
    for name in images:
        path = (directory / name).resolve()
        media = mimetypes.guess_type(path.name)[0]
        if media not in ('image/png', 'image/jpeg', 'image/webp'):
            raise VideoError(f'Unsupported image format: {path.name}')
        if not path.is_file() or not 0 < path.stat().st_size < 30 * 1024 * 1024:
            raise VideoError(f'Image missing, empty or exceeds 30 MB: {path.name}')
        data = base64.b64encode(path.read_bytes()).decode('ascii')
        payload['content'].append({'type': 'image_url', 'role': 'reference_image',
                                   'image_url': {'url': f'data:{media};base64,{data}'}})
    total_duration = 0
    for name in videos:
        path = (directory / name).resolve()
        if path.suffix.lower() not in ('.mp4', '.mov'):
            raise VideoError(f'Unsupported reference video format: {path.name}')
        if not path.is_file() or not 0 < path.stat().st_size <= 200 * 1024 * 1024:
            raise VideoError(f'Video missing, empty or exceeds 200 MB: {path.name}')
        metadata = probe_video(path)
        number(metadata['duration'], 2, 30, 'reference video duration')
        width, height = metadata['width'], metadata['height']
        number(width, 300, 6000, 'reference video width')
        number(height, 300, 6000, 'reference video height')
        number(width / height, 0.4, 2.5, 'reference video aspect ratio')
        number(width * height, 407696, 8295044, 'reference video pixels')
        number(metadata['fps'], 24, 60, 'reference video FPS')
        total_duration += metadata['duration']
        # A local-only marker, resolved to a temporary Files API URL at submit.
        payload['content'].append({'type': 'video_url', 'role': 'reference_video',
                                   'video_url': {'url': path.as_uri()}})
    if total_duration > 30:
        raise VideoError('Reference videos total duration exceeds 30 seconds.')
    if videos or 'omni_reference_task_type' in config:
        payload['omni_reference_task_type'] = 'reference'
    if len(json.dumps(payload).encode()) >= 64 * 1024 * 1024:
        raise VideoError('Request exceeds 64 MB.')
    return payload


def upload_reference_video(path, key):
    """Upload only to official Ark Files; the signed download URL stays in memory."""
    boundary = 'openNova-' + uuid.uuid4().hex
    parts = []
    for name, value in (('purpose', 'agent'), ('expire_at', str(int(time.time()) + 86520))):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    media = 'video/mp4' if path.suffix.lower() == '.mp4' else 'video/quicktime'
    parts.append((f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                  f'filename="reference{path.suffix.lower()}"\r\nContent-Type: {media}\r\n\r\n').encode())
    parts.extend((path.read_bytes(), f'\r\n--{boundary}--\r\n'.encode()))
    request = Request(API_BASE + '/files', data=b''.join(parts), method='POST', headers={
        'Authorization': f'Bearer {key}', 'Content-Type': f'multipart/form-data; boundary={boundary}'})
    try:
        with urlopen(request, timeout=120) as response:
            result = json.load(response)
    except HTTPError as error:
        raise VideoError(f'Files upload HTTP {error.code}: {safe_message(error.read().decode("utf-8", errors="replace"), key)}') from None
    except (URLError, TimeoutError, ValueError) as error:
        raise VideoError(f'Files upload interrupted: {safe_message(error, key)}') from None
    file_id, url = result.get('id'), result.get('download_url')
    if not isinstance(file_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', file_id):
        raise VideoError('Files upload did not return a file ID.')
    deadline = time.monotonic() + 30
    # A file can already be active before its original-file URL is populated.
    # Poll the same file ID for the URL regardless of nonfailed status.
    while not result.get('download_url') and result.get('status') != 'failed' and time.monotonic() < deadline:
        time.sleep(2)
        result = request_json('GET', '/files/' + file_id, key)
    if result.get('status') == 'failed':
        raise VideoError(f'Files upload {file_id} failed.')
    url = result.get('download_url')
    if not isinstance(url, str) or urlparse(url).scheme != 'https' or not urlparse(url).netloc:
        raise VideoError(f'Files upload {file_id} did not return an HTTPS download URL.')
    try:
        # Verify the original video is anonymously readable. Never send the Ark
        # credential to storage, and read only a small header even if Range is ignored.
        with urlopen(Request(url, headers={'Range': 'bytes=0-63'}), timeout=30) as response:
            header = response.read(64)
        if len(header) < 8 or header[4:8] not in (b'ftyp', b'moov', b'mdat', b'wide', b'free'):
            raise VideoError(f'Files upload {file_id} download is not recognizable MP4/MOV data.')
    except (HTTPError, URLError, TimeoutError, ValueError) as error:
        raise VideoError(f'Files upload {file_id} download is not readable: {safe_message(error, key)}') from None
    return {'id': file_id, 'download_url': url, 'expire_at': result.get('expire_at')}


def credential():
    key = os.environ.get('ARK_API_KEY', '').strip()
    if not key:
        raise VideoError('Set ARK_API_KEY in the tool executor environment.')
    return key


def resolve_task(request, directory):
    task_id = request.get('task_id')
    state = directory / 'task.json'
    saved = json.loads(state.read_text()) if state.exists() else {}
    if task_id and saved.get('id') and task_id != saved['id']:
        raise VideoError('task_id differs from the saved task; use its own output_dir.')
    task_id = task_id or saved.get('id')
    if not isinstance(task_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', task_id):
        raise VideoError('No valid task ID; check the original provider task history before submitting again.')
    return task_id


def spark_provider(model):
    if model == spark_h3.MODEL:
        return spark_h3
    if model == spark_veda.MODEL:
        return spark_veda
    return None


VEDA_METRICS = ('error_code', 'memory_limit_gib', 'memory_peak_bytes', 'exit_code', 'oom_killed', 'oom_source')
SparkError = spark_h3.transport.SparkError


def provider_metrics(task):
    if task.get('provider') == 'bailian':
        return {key: task[key] for key in ('usage', 'error_code') if key in task}
    if task.get('provider') != spark_veda.MODEL:
        return {}
    return {key: task[key] for key in VEDA_METRICS if key in task}


def spark_result(task, directory):
    public = {k: v for k, v in task.items() if k != 'sparkApi'}
    return {'task_id': task['id'], 'status': task['status'], 'task': public, 'output_dir': str(directory),
            **provider_metrics(task), **({'error': safe_message(task['error'])} if task.get('error') else {})}


def record_spark_status(task_id, directory, spark, remote, *, api=None):
    status = spark_h3.STATES.get(remote.get('status'))
    if api and remote.get('status') == 'cancelled':
        status = 'cancelled'
    if remote.get('id') != task_id or status is None:
        raise SparkError('spark_invalid_response')
    if api:
        # The API adapter has validated and allowlisted the complete receipt.
        task = {**remote, 'status': status}
        save_json(directory / 'task.json', task)
        return spark_result(task, directory)
    task = {name: remote[name] for name in ('id', 'model', 'created_at', 'completed_at',
            'inference_time_s', 'stage_durations', 'peak_memory_mb', 'error', 'request_id',
            'first_frame_sha256', 'image_id', 'veda_runs', 'sha256') if name in remote}
    task.update(provider=spark.MODEL, host=spark_h3.host(), status=status)
    if spark is spark_veda:
        if 'ratio' in remote:
            task['ratio'] = remote['ratio']
        task.update({key: remote[key] for key in (*VEDA_METRICS, 'container_id') if key in remote})
        # Older, already submitted workers only saved a numeric Docker exit and log tail.
        if status == 'failed' and str(task.get('error', '')).startswith('Spark Veda exited 137:'):
            task.update(exit_code=137, error_code='spark_veda_killed',
                        error='Spark Veda 进程被终止（退出码 137），旧任务未记录终止原因。')
    save_json(directory / 'task.json', task)
    return spark_result(task, directory)


def query_task(task_id, key, directory, spark=None, bailian=None, *, api=None):
    if bailian:
        remote = happywan.status(key, bailian['workspace_id'], task_id)
        if remote.get('id') != task_id:
            raise VideoError('Bailian returned a different task ID.')
        task = {**remote, 'provider': 'bailian', 'model': bailian['model'], 'workspace_id': bailian['workspace_id']}
        save_json(directory / 'task.json', task)
        return {'task_id': task_id, 'status': task['status'], 'task': task, 'output_dir': str(directory),
                **provider_metrics(task), **({'error': task['error']} if task.get('error') else {})}
    if spark:
        if spark is spark_veda:
            saved = json.loads((directory / 'task.json').read_text())
            check_video_transport(saved, api)
            if saved.get('id') != task_id:
                raise SparkError('spark_api_invalid_job' if api else 'spark_invalid_response')
            if saved.get('not_accepted') is True and saved.get('status') == 'failed':
                return spark_result(saved, directory)
            if api:
                return record_spark_status(task_id, directory, spark, api.status(saved), api=api)
        remote = spark.status(spark_h3.host(), task_id)
        if spark is spark_veda and remote.get('id') == task_id and remote.get('status') == 'missing':
            # A later read cannot prove an earlier submission never ran. Do
            # not replace a receipt, or authorize a fresh attempt from here.
            if saved.get('status') == 'failed':
                return spark_result(saved, directory)
            raise SparkError('spark_submit_unconfirmed')
        if spark is spark_veda:
            # A pending SSH handoff can return only the ID and "queued".
            if remote.get('status') == 'queued' and 'ratio' in saved:
                remote.setdefault('ratio', saved['ratio'])
            if remote.get('ratio', '9:16') != saved.get('ratio', '9:16'):
                raise SparkError('spark_invalid_response')
        return record_spark_status(task_id, directory, spark, remote)
    task = request_json('GET', f'{TASKS}/{task_id}', key)
    task['id'] = task_id
    if isinstance(task.get('error'), dict):
        task['error'] = {name: safe_message(value, key) if isinstance(value, str) else value
                         for name, value in task['error'].items()}
    elif task.get('error') is not None:
        task['error'] = safe_message(task['error'], key)
    task = json.loads(safe_message_json(task, key))
    save_json(directory / 'task.json', task)
    return {'task_id': task_id, 'status': task.get('status', 'unknown'),
            'task': task, 'output_dir': str(directory)}


def publish(temporary, destination):
    # Same-filesystem hard link publishes atomically and never replaces an existing file.
    os.link(temporary, destination)
    temporary.unlink()


def download_video(url, destination):
    if not isinstance(url, str) or not url.startswith('https://'):
        raise VideoError('Task did not return an HTTPS video URL.')
    if destination.exists():
        raise VideoError('Video output already exists; choose another filename.')
    with tempfile.NamedTemporaryFile(dir=destination.parent, suffix='.mp4.part', delete=False) as file:
        temporary = Path(file.name)
    try:
        # API credentials are never sent to storage endpoints.
        try:
            with urlopen(url, timeout=120) as response, temporary.open('wb') as file:
                expected = response.headers.get('Content-Length')
                while chunk := response.read(1024 * 1024):
                    file.write(chunk)
        except HTTPException as error:
            raise RetryableVideoError('Video download interrupted; retry download for the same task.') from error
        size = temporary.stat().st_size
        if not size or (expected is not None and size != int(expected)):
            raise RetryableVideoError('Video download incomplete; retry download for the same task.')
        publish(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def binary(name):
    found = os.environ.get(name.upper() + '_BIN') or shutil.which(name)
    if not found:
        raise VideoError(f'{name} is required; install FFmpeg or set {name.upper()}_BIN.')
    return found


def probe_video(path, *, still=False, local_mp4=False, expected_frames=None):
    probe_input = ['-f', 'image2', '-pattern_type', 'none'] if still else []
    if local_mp4:
        probe_input = ['-protocol_whitelist', 'file', '-f', 'mov']
    result = subprocess.run([binary('ffprobe'), '-v', 'error', '-show_streams', '-show_format',
                             '-of', 'json', *probe_input, str(path)], capture_output=True, text=True)
    if result.returncode:
        raise VideoError(f'Cannot inspect video: {path.name}: {result.stderr[:500]}')
    metadata = json.loads(result.stdout)
    stream = next((s for s in metadata['streams'] if s['codec_type'] == 'video'), None)
    if not stream:
        raise VideoError(f'No video stream: {path.name}')
    if expected_frames is not None and str(stream.get('nb_frames')) != str(expected_frames):
        raise VideoError(f'Export frame count differs from timeline ({stream.get("nb_frames")} vs {expected_frames}).')
    if still:
        if stream.get('codec_name') not in ('png', 'mjpeg') or not (stream.get('width') and stream.get('height')):
            raise VideoError(f'Expected a PNG or JPEG still: {path.name}')
        return {'width': stream['width'], 'height': stream['height']}
    try:
        fps = float(Fraction(stream.get('r_frame_rate', '0')))
    except (ValueError, ZeroDivisionError):
        raise VideoError(f'Invalid video frame rate: {path.name}') from None
    return {'duration': float(stream.get('duration', metadata['format']['duration'])),
            'width': stream['width'], 'height': stream['height'],
            'fps': fps,
            'has_audio': any(s['codec_type'] == 'audio' for s in metadata['streams'])}



def soundtrack_info(path):
    # Read only local media demuxers (including audio-only M4A and WAV).
    options = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp3,wav,flac,aac,ogg,matroska']
    result = subprocess.run([binary('ffprobe'), '-v', 'error', '-select_streams', 'a:0',
                             '-show_entries', 'stream=codec_name,duration,start_time:format=duration',
                             '-of', 'json', *options, str(path)], capture_output=True, text=True)
    if result.returncode:
        raise VideoError(f'Cannot inspect local soundtrack: {path.name}')
    metadata = json.loads(result.stdout)
    streams = metadata.get('streams', [])
    if not streams:
        raise VideoError(f'No audio stream in soundtrack: {path.name}')
    stream = streams[0]
    try:
        duration = float(stream.get('duration', metadata.get('format', {}).get('duration')))
        start = float(stream.get('start_time', 0))
    except (ValueError, TypeError):
        raise VideoError(f'Cannot determine soundtrack timing: {path.name}') from None
    if not math.isfinite(duration) or duration <= 0 or not math.isfinite(start):
        raise VideoError(f'Invalid soundtrack timing: {path.name}')
    return {'path': str(path), 'codec': stream.get('codec_name'), 'duration': duration, 'start': start}


def plan_edit(config, directory):
    fields = {'clips', 'aesthetic_timeline', 'output', 'width', 'height', 'fps', 'crf', 'show_ai_badge', 'mute', 'soundtrack'}
    if not isinstance(config, dict) or set(config) - fields:
        raise VideoError('Unsupported edit configuration.')
    if ('clips' in config) == ('aesthetic_timeline' in config):
        raise VideoError('Supply exactly one of clips and aesthetic_timeline.')
    if not isinstance(config.get('output'), str) or not config['output'].strip():
        raise VideoError('output must be a file path.')
    output = (directory / config['output']).resolve()
    if output.exists():
        raise VideoError('Output already exists; choose a new output path.')
    badge = config.get('show_ai_badge', False)
    if not isinstance(badge, bool):
        raise VideoError('show_ai_badge must be boolean.')
    mute = config.get('mute', False)
    if not isinstance(mute, bool):
        raise VideoError('mute must be boolean.')
    if 'soundtrack' in config and (mute or 'aesthetic_timeline' in config or
                                   not isinstance(config['soundtrack'], str) or not config['soundtrack'].strip()):
        raise VideoError('soundtrack requires an unmuted clips timeline and a local file path.')
    if 'aesthetic_timeline' in config:
        if mute:
            raise VideoError('The preset aesthetic_timeline includes template audio.')
        if any(config.get(key, size) != size for key, size in [('width', 720), ('height', 1280), ('fps', 30)]):
            raise VideoError('aesthetic_timeline exports 720x1280 at 30 fps.')
        crf = number(config.get('crf', 17), 0, 51, 'crf')
        try:
            timeline = aesthetic_edit.prepare(config['aesthetic_timeline'], directory, probe_video)
        except ValueError as error:
            raise VideoError(str(error)) from error
        return {'aesthetic_timeline': timeline, 'output': str(output), 'width': 720,
                'height': 1280, 'fps': 30, 'duration': 13.5, 'crf': crf, 'show_ai_badge': badge}
    clips = config['clips']
    if not isinstance(clips, list) or not clips:
        raise VideoError('clips must be a nonempty ordered list.')
    width = config.get('width', 720)
    height = config.get('height', 1280)
    for value, label in ((width, 'width'), (height, 'height')):
        number(value, 2, 3840, label)
        if int(value) != value or value % 2:
            raise VideoError(f'{label} must be an even integer.')
    fps = number(config.get('fps', 24), 1, 60, 'fps')
    crf = number(config.get('crf', 18), 0, 51, 'crf')
    def medium(source):
        path = (directory / source['path']).resolve()
        if not path.is_file():
            raise VideoError(f'Clip missing: {path}')
        still = path.suffix.lower() in ('.png', '.jpg', '.jpeg')
        metadata = probe_video(path, still=True) if still else probe_video(path)
        start = number(source.get('start', 0), 0, metadata.get('duration', 0), 'start')
        return {**metadata, 'path': str(path), 'start': start, 'still': still,
                'has_audio': metadata.get('has_audio', False)}

    prepared = []
    for clip in clips:
        source = medium(clip)
        available = None if source['still'] else source['duration'] - source['start']
        duration = number(clip.get('duration', available), 0.001, 86400 if available is None else available + 0.000001, 'duration')
        duration = round(duration * fps) / fps
        if duration <= 0:
            raise VideoError('Clip trim is shorter than one output frame.')
        fade = clip.get('transitionFrames', 0)
        if type(fade) is not int or not 0 <= fade <= round(duration * fps) or (fade and not prepared):
            raise VideoError(f'Invalid transitionFrames in shot {len(prepared) + 1}.')
        if fade:
            source['transitionFrames'] = fade
        if 'right' in clip or 'leftWidth' in clip:
            left = clip.get('leftWidth')
            if (type(left) is not int or left % 2 or not 2 <= left <= width - 2
                    or not isinstance(clip.get('right'), dict) or not clip['right'].get('path')
                    or any(k in clip for k in ('bottom', 'topHeight', 'topCrop', 'bottomCrop'))):
                raise VideoError('Invalid side-by-side geometry.')
            right = medium(clip['right'])
            if not right['still'] and right['start'] + duration > right['duration'] + 1 / fps:
                raise VideoError('Right panel is shorter than the shot.')
            source.update(right=right, leftWidth=left)
        elif 'bottom' in clip:
            top = clip.get('topHeight')
            if (type(top) is not int or top % 2 or not 2 <= top <= height - 2
                    or clip.get('topCrop') not in (None, 'top') or clip.get('bottomCrop') not in (None, 'bottom')):
                raise VideoError('Invalid split-screen geometry.')
            bottom = medium(clip['bottom'])
            if not bottom['still'] and bottom['start'] + duration > bottom['duration'] + 1 / fps:
                raise VideoError('Bottom panel is shorter than the shot.')
            source.update(bottom=bottom, topHeight=top, topCrop=clip.get('topCrop'), bottomCrop=clip.get('bottomCrop'))
        elif any(key in clip for key in ('topHeight', 'topCrop', 'bottomCrop')):
            raise VideoError('Split-screen geometry needs a bottom panel.')
        if 'caption' in clip:
            caption = clip['caption']
            if not isinstance(caption, str) or not caption.strip() or len(caption) > 100 or any(
                    c in '{}\\' or not c.isprintable() for c in caption):
                raise VideoError('Invalid shot caption.')
            source['caption'] = caption
        if 'overlay' in clip:
            layer = clip['overlay']
            if (not isinstance(layer, dict) or set(layer) != {'path'} or
                    not isinstance(layer['path'], str) or not layer['path'].lower().endswith('.png')):
                raise VideoError('Invalid overlay reference.')
            path = (directory / layer['path']).resolve()
            if not path.is_file():
                raise VideoError('Overlay file missing.')
            # A full-canvas RGBA still has a 13-byte IHDR with colour type 6.
            # The compositor must never scale or crop a template text layer.
            with path.open('rb') as f:
                header = f.read(26)
            if not (header.startswith(b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR')
                    and header[24:] == b'\x08\x06'
                    and int.from_bytes(header[16:20], 'big') == width
                    and int.from_bytes(header[20:24], 'big') == height):
                raise VideoError('Overlay must be an 8-bit RGBA PNG matching output dimensions.')
            source['overlay'] = {'path': str(path)}
        prepared.append({**source, 'duration': duration})
    duration = sum(c['duration'] for c in prepared)
    plan = {'clips': prepared, 'output': str(output), 'width': int(width), 'height': int(height),
            'fps': fps, 'crf': crf, 'show_ai_badge': badge, 'mute': mute, 'duration': duration}
    if 'soundtrack' in config:
        path = (directory / config['soundtrack']).resolve()
        if not path.is_file():
            raise VideoError(f'Soundtrack missing: {path.name}')
        track = soundtrack_info(path)
        if track['duration'] < duration - 1 / fps:
            raise VideoError(f'Soundtrack is shorter than timeline: {track["duration"]:.3f}s for {duration:.3f}s.')
        track['copy'] = (track['codec'] == 'aac' and abs(track['start']) < 0.001
                         and abs(track['duration'] - duration) <= 1 / fps)
        plan['soundtrack'] = track
    return plan


def concat_command(plan, executable, destination):
    command = [executable, '-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
    filters = []
    width, height, fps = plan['width'], plan['height'], plan['fps']
    input_count = 0

    def panel(source, duration, panel_height, label, crop=None, panel_width=width):
        nonlocal input_count
        index = input_count
        input_count += 1
        if source['still']:
            command.extend(['-f', 'image2', '-loop', '1', '-framerate', str(fps), '-pattern_type', 'none'])
        command.extend(['-i', source['path']])
        fit = height if crop else panel_height
        scale = (f'scale={panel_width}:{fit}:force_original_aspect_ratio=decrease,'
                 f'pad={panel_width}:{fit}:(ow-iw)/2:(oh-ih)/2')
        if crop:
            y = 0 if crop == 'top' else height - panel_height
            scale += f',crop={width}:{panel_height}:0:{y}'
        frames = round(duration * fps)
        filters.append(f"[{index}:v]trim=start={source['start']}:duration={duration},setpts=PTS-STARTPTS,"
                       f'fps={fps},tpad=stop_mode=clone:stop_duration={1/fps:.9f},trim=end_frame={frames},'
                       f'{scale},setsar=1,format=yuv420p[{label}]')
        return index

    track = plan.get('soundtrack')
    audio = not plan.get('mute') and not track
    for i, clip in enumerate(plan['clips']):
        start, duration = clip['start'], clip['duration']
        if 'right' in clip:
            left = clip['leftWidth']
            index = panel(clip, duration, height, f'left{i}', panel_width=left)
            panel(clip['right'], duration, height, f'right{i}', panel_width=width - left)
            filters.append(f'[left{i}][right{i}]hstack[v{i}]')
        elif 'bottom' in clip:
            top = clip['topHeight']
            index = panel(clip, duration, top, f'top{i}', clip.get('topCrop'))
            panel(clip['bottom'], duration, height - top, f'bottom{i}', clip.get('bottomCrop'))
            filters.append(f'[top{i}][bottom{i}]vstack[v{i}]')
        else:
            index = panel(clip, duration, height, f'v{i}')
        if 'overlay' in clip:
            command.extend(['-f', 'image2', '-pattern_type', 'none', '-i', clip['overlay']['path']])
            filters.append(f'[v{i}][{input_count}:v]overlay=0:0:repeatlast=1[layered{i}]')
            input_count += 1
        if audio:
            if clip['has_audio']:
                source = f'[{index}:a]atrim=start={start}:duration={duration},asetpts=PTS-STARTPTS,'
            else:
                source = f'anullsrc=r=48000:cl=stereo,atrim=duration={duration},'
            filters.append(source + 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,'
                           f'apad,atrim=duration={duration},afade=t=in:st=0:d=0.025,'
                           f'afade=t=out:st={max(0, duration-0.025)}:d=0.025[a{i}]')
    if track:
        command.extend(['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp3,wav,flac,aac,ogg,matroska',
                        '-i', track['path']])
        if not track['copy']:
            filters.append(f"[{input_count}:a:0]asetpts=PTS-STARTPTS,atrim=duration={plan['duration']}[score]")
    count = len(plan['clips'])
    labels = []
    for i, clip in enumerate(plan['clips']):
        video = f'layered{i}' if 'overlay' in clip else f'v{i}'
        fade = clip.get('transitionFrames', 0)
        if fade:
            # Blend the first N incoming frames against the last displayed
            # outgoing frame. This preserves both source trims and shot timing.
            weight = f'N/{fade + 1}'
            filters.append(f"[{video}][tail{i-1}]blend=all_expr='A*({weight})+B*(1-{weight})':"
                           f"enable='lt(n,{fade})'[mixed{i}]")
            video = f'mixed{i}'
        if i + 1 < count and plan['clips'][i + 1].get('transitionFrames'):
            end_frame = round(clip['duration'] * fps) - 1
            filters.append(f'[{video}]split[show{i}][last{i}]')
            filters.append(f'[last{i}]trim=start_frame={end_frame},setpts=PTS-STARTPTS[tail{i}]')
            video = f'show{i}'
        labels.append(f'[{video}][a{i}]' if audio else f'[{video}]')
    filters.append(''.join(labels) + f'concat=n={count}:v=1:a={int(audio)}[joined]' + ('[a]' if audio else ''))
    # A single-frame segment can have zero observed duration in concat.
    # Give every decoded frame a unique timestamp on the target frame clock.
    filters.append(f'[joined]settb=expr=1/{fps},setpts=N[v]')
    video = '[v]'
    if plan.get('show_ai_badge') or any('caption' in c for c in plan['clips']):
        filters.append('[v]ass=filename=overlay.ass[marked]')
        video = '[marked]'
    command += ['-filter_complex', ';'.join(filters), '-map', video]
    if track and track['copy']:
        command += ['-map', f'{input_count}:a:0', '-c:a', 'copy']
    elif track or audio:
        command += ['-map', '[score]' if track else '[a]', '-c:a', 'aac', '-b:a', '160k']
    command += ['-r', str(fps), '-c:v', 'libx264', '-preset', 'fast', '-crf', str(plan['crf']),
                '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(destination)]
    return command


def edit_video(plan):
    output = Path(plan['output'])
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent, prefix='.edit-') as directory:
        temporary = Path(directory) / 'export.mp4'
        aesthetic = 'aesthetic_timeline' in plan
        if aesthetic or plan.get('show_ai_badge') or any('caption' in c for c in plan.get('clips', [])):
            (Path(directory) / 'overlay.ass').write_text(aesthetic_edit.subtitles(plan), encoding='utf-8')
        build = aesthetic_edit.command if aesthetic else concat_command
        command = build(plan, binary('ffmpeg'), temporary)
        result = subprocess.run(command, cwd=directory, capture_output=True, text=True)
        if result.returncode:
            raise VideoError(f'FFmpeg failed: {result.stderr[:1500]}')
        frames = 405 if aesthetic else sum(round(c['duration'] * plan['fps']) for c in plan['clips'])
        metadata = probe_video(temporary, expected_frames=frames)
        tolerance = 0.001 if aesthetic else 1 / plan['fps'] + 0.001
        if abs(metadata['duration'] - plan['duration']) > tolerance:
            raise VideoError('Export duration differs from planned timeline.')
        if plan.get('soundtrack'):
            audio = soundtrack_info(temporary)
            if abs(audio['duration'] - plan['duration']) > 1 / plan['fps'] + 0.001:
                raise VideoError('Exported soundtrack duration differs from timeline.')
        publish(temporary, output)
        return {'status': 'completed', 'path': str(output), 'metadata': metadata,
                'size_bytes': output.stat().st_size}


def check_video_transport(record, api):
    """A saved task can never select a different transport or supply credentials."""
    if spark_veda.api_record(record):
        if not api:
            raise SparkError('spark_api_disconnected')
        api.origin(record)
    elif api or (spark_provider(record.get('provider')) and os.environ.get('OPENNOVA_SPARK_API_ONLY') == '1'):
        raise SparkError('spark_api_invalid_job')
    elif spark_provider(record.get('provider')) and record.get('host') != spark_h3.host():
        raise VideoError('Use the same Spark SSH host that accepted this task.')


def run(request, base_dir=None, *, _api=None, _intent=None):
    """Synchronous dispatch; submit returns immediately; wait is bounded.

    Relative request paths resolve from base_dir (CLI: request JSON's directory).
    Relative reference/clip paths resolve from the selected config JSON's directory.
    """
    if not isinstance(request, dict):
        raise VideoError('Request must be a JSON object.')
    directory = Path(base_dir or Path.cwd()).resolve()
    action = request.get('action')
    if VEDA_RESUME_ENV in os.environ and action != 'generate':
        raise _upload_conflict()
    api = _api
    if api is None and spark_veda.api_enabled() and action in ('generate', 'submit', 'status', 'wait', 'download'):
        api = spark_veda.Api()
    if action == 'generate':
        return generate_video(request, directory, api=api)
    if action not in ('validate', 'submit', 'status', 'wait', 'download', 'edit'):
        raise VideoError('Unknown action.')
    fields = {
        'validate': {'config', 'config_path'},
        'submit': {'config', 'config_path', 'output_dir'},
        'status': {'task_id', 'output_dir'},
        'wait': {'task_id', 'output_dir', 'poll_seconds', 'timeout_seconds'},
        'download': {'task_id', 'output_dir', 'filename'},
        'edit': {'config', 'config_path', 'dry_run'},
    }
    if set(request) - (fields[action] | {'action'}):
        raise VideoError('Unsupported request fields; credentials belong in the executor environment.')
    if action == 'edit' and not isinstance(request.get('dry_run', False), bool):
        raise VideoError('dry_run must be boolean.')
    if action not in ('validate', 'edit') and not isinstance(request.get('output_dir'), str):
        raise VideoError('output_dir is required.')
    spark = prepared = bailian = None
    if action in ('validate', 'submit', 'edit'):
        if ('config' in request) == ('config_path' in request):
            raise VideoError('Supply exactly one of config and config_path.')
        if 'config_path' in request:
            config_path = (directory / request['config_path']).resolve()
            config = json.loads(config_path.read_text())
            config_dir = config_path.parent
        else:
            config = request['config']
            config_dir = directory
        if action == 'edit':
            plan = plan_edit(config, config_dir)
            return {'status': 'validated', 'plan': plan} if request.get('dry_run', False) else edit_video(plan)
        model = config.get('model') if isinstance(config, dict) else None
        spark = spark_provider(model)
        if (api or spark_veda.api_enabled()) and spark is not spark_veda:
            raise SparkError('spark_api_model_unsupported', before_dispatch=True)
        if spark and action == 'submit' and not api and os.environ.get('OPENNOVA_SPARK_API_ONLY') == '1':
            raise SparkError('spark_api_disconnected', before_dispatch=True)
        if model in happywan.MODELS:
            try:
                prepared = happywan.prepare(config, config_dir)
            except (ValueError, OSError) as error:
                if action == 'submit':
                    raise VideoPreflightError(str(error)) from None
                raise
            if action == 'validate':
                return {'status': 'validated', **{k: v for k, v in prepared.items() if k != 'config'}}
        elif spark:
            frame, fields = spark.prepare(config, config_dir)
            if action == 'validate':
                return {'status': 'validated', 'generation_mode': 'first_frame' if frame else 'text',
                        **({'first_frame': str(frame)} if frame else {}),
                        'reference_count': 0, 'video_reference_count': 0,
                        'settings': {**{k: v for k, v in fields.items() if k != 'prompt'},
                                     'model': spark.MODEL}}
        else:
            payload = build_payload(config, config_dir)
        if action == 'validate':
            return {'status': 'validated', 'settings': {k: v for k, v in payload.items() if k != 'content'},
                    'reference_count': len(config.get('reference_images', [])),
                    'video_reference_count': len(config.get('reference_videos', [])),
                    'generation_mode': 'first_frame' if 'first_frame' in config or 'first_frame_path' in config else
                                       'reference' if config.get('reference_images') or config.get('reference_videos') else 'text',
                    **({'first_frame': config['first_frame'], 'asset_validation': 'not_checked'}
                       if 'first_frame' in config else
                       {'first_frame': str((config_dir/config['first_frame_path']).resolve())}
                       if 'first_frame_path' in config else {})}
    output = (directory / request['output_dir']).resolve()
    output.mkdir(parents=True, exist_ok=True)
    state = output / 'task.json'
    if action != 'submit' and state.exists():
        record = json.loads(state.read_text())
        check_video_transport(record, api)
        if record.get('provider') == 'bailian' or record.get('model') in happywan.MODELS or 'workspace_id' in record:
            if api:
                raise SparkError('spark_api_invalid_job')
            if (record.get('provider') != 'bailian' or record.get('model') not in happywan.MODELS
                    or not record.get('id') or not happywan.valid_workspace(record.get('workspace_id'))):
                raise VideoRecoveryError('video_receipt_invalid', 'Use the original Bailian task record with its ID and workspace.')
            bailian = record
        spark = spark_provider(record.get('provider'))
    elif action != 'submit' and api:
        raise SparkError('spark_api_invalid_job')
    if not spark and not bailian and action != 'submit':
        supplied_id = str(request.get('task_id', ''))
        if supplied_id.startswith('veda_'):
            raise VideoError('Use the output_dir containing the saved Spark Veda task record.')
        if not state.exists() and re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', supplied_id):
            raise VideoRecoveryError('video_receipt_invalid', 'Use the output_dir containing the saved Bailian task record.')
    if prepared or bailian:
        key = happywan.credential()
    else:
        key = '' if spark else credential()
    if action == 'submit':
        origin = {'provider': spark.MODEL, 'host': spark_h3.host()} if spark and not api else {}
        if prepared:
            origin = {'provider': 'bailian', 'model': model}
        if spark is spark_veda:
            # Choose the ID before any handoff, including the first upload part.
            origin['id'] = 'veda_' + uuid.uuid4().hex
            origin['memory_limit_gib'] = fields['memory_limit_gib']
            if 'ratio' in fields:
                origin['ratio'] = fields['ratio']
            if api:
                image = _upload_bytes(frame, 30 * 1024 * 1024) if frame else None
                origin = spark_veda.api_origin(api.binding, origin['id'], image, fields)
                hashes = {str(frame): origin['first_frame_sha256']} if frame else {}
                if _intent is not None and generation_fingerprint(config, hashes) != _intent['fingerprint']:
                    raise _upload_conflict()
        try:
            with state.open('x') as file:
                json.dump({**origin, 'status': 'submitting'}, file)
        except FileExistsError:
            raise VideoError('Task record already exists; query or resume it instead of submitting again.') from None
        try:
            if prepared:
                # Persist local inputs and settings only. Upload URLs and encoded media
                # are assembled in memory by the provider after reserving this task.
                save_json(output / 'config.json', json.loads(safe_message_json(prepared['config'], key)))
                save_json(output / 'request.json', prepared['settings'])
                origin['workspace_id'] = happywan.workspace(key, model)
                task = happywan.submit(key, origin['workspace_id'], prepared)
                task_id = task.get('id')
                if not isinstance(task_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', task_id):
                    raise VideoError('No valid task ID; check Bailian task history before trying again.')
                save_json(state, {**task, **origin, 'status': 'submitted'})
                return {'task_id': task_id, 'status': 'submitted', 'output_dir': str(output)}
            if spark:
                save_json(output / 'config.json', {**config, **({'first_frame_path': str(frame)} if frame else {})})
                save_json(output / 'request.json', {**fields, **({'input_reference': str(frame)} if frame else {})})
                if spark is spark_veda:
                    task_id = origin['id']
                    if api:
                        if _intent is not None:
                            _intent['task_id'] = task_id
                            save_json(output / 'generate.json', _intent)
                        pending = {**origin, 'status': 'submission_not_confirmed', 'not_accepted': False,
                                   'error_code': 'spark_upload_interrupted' if image else 'spark_submit_unconfirmed'}
                        save_json(state, pending)
                        receipt = _api_handoff(api, output, pending, image, fields)
                    else:
                        receipt = spark.submit(origin['host'], task_id, frame, fields)
                    if receipt.get('id') != task_id or receipt.get('status') == 'missing':
                        raise SparkError('spark_submit_unconfirmed')
                    if receipt.get('status') in ('failed', 'cancelled'):
                        # Lost acknowledgement, followed by a real worker
                        # failure (e.g. OOM). Preserve that actual receipt.
                        result = record_spark_status(task_id, output, spark, receipt, api=api)
                        result.pop('task')
                        return result
                else:
                    task_id = spark.submit(origin['host'], frame, fields).get('id')
                    if not isinstance(task_id, str) or not re.fullmatch(r'video_gen_[a-fA-F0-9]{32}', task_id):
                        raise VideoError('Unconfirmed Spark task ID; check existing Spark jobs before resubmitting.')
                save_json(state, {**origin, 'id': task_id, 'status': 'submitted'})
                return {'task_id': task_id, 'status': 'submitted', 'output_dir': str(output), **provider_metrics(origin)}
            saved_config = dict(config)
            if 'first_frame_path' in config:
                saved_config['first_frame_path'] = str((config_dir/config['first_frame_path']).resolve())
            saved_config['reference_images'] = [str((config_dir / p).resolve()) for p in config.get('reference_images', [])]
            if 'reference_videos' in config:
                saved_config['reference_videos'] = [str((config_dir / p).resolve()) for p in config['reference_videos']]
            save_json(output / 'config.json', json.loads(safe_message_json(saved_config, key)))
            if 'first_frame' in config:
                # This mode has text plus an opaque asset URI, no signed URLs or
                # embedded image bytes. Persist the exact API contract before POST.
                save_json(output / 'request.json', json.loads(safe_message_json(payload, key)))
            uploaded = []
            for item, name in zip((c for c in payload['content'] if c['type'] == 'video_url'),
                                  config.get('reference_videos', [])):
                path = (config_dir / name).resolve()
                media = upload_reference_video(path, key)
                # Persist identifiers for recovery, never temporary signed URLs.
                uploaded.append({'id': media['id'], 'path': str(path), 'expire_at': media.get('expire_at')})
                save_json(output / 'reference_uploads.json', uploaded)
                item['video_url']['url'] = media['download_url']
            task = request_json('POST', TASKS, key, payload)
            task_id = task.get('id') if isinstance(task, dict) else None
            if not isinstance(task_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', task_id):
                raise VideoError('No valid task ID; check Ark task history before trying again.')
        except happywan.HappyWanError as error:
            if error.before_dispatch:
                # Workspace discovery or a media upload failed before a generation POST.
                state.unlink()
                raise VideoPreflightError(safe_message(error, key)) from None
            save_json(state, {**origin, 'status': 'submission_not_confirmed', 'error': safe_message(error, key)})
            raise
        except ArkSubmissionRejected as error:
            rejection = {'provider': 'ark', 'http_status': 400, 'code': error.code}
            receipt = {'status': 'failed', 'submission_rejection': rejection, 'error': safe_message(error, key)}
            save_json(state, receipt)
            return {**receipt, 'output_dir': str(output)}
        except SparkError as error:
            # The dispatch layer alone can certify that no request was
            # accepted. Unknown IDs must never be treated as a retry permit.
            interrupted_upload = spark is spark_veda and error.code in ('spark_upload_interrupted', 'spark_upload_conflict')
            known = error.before_dispatch and not interrupted_upload
            record = {**origin, 'status': 'failed' if known else 'submission_not_confirmed',
                      'error': error.code, 'error_code': error.code, 'not_accepted': known}
            save_json(state, record)
            if spark is not spark_veda:
                raise
            return {'task_id': origin['id'], 'output_dir': str(output), 'error': error.code,
                    'status': 'failed' if known else 'running', **provider_metrics(record),
                    **({} if known else {'phase': 'uploading' if interrupted_upload else 'polling'})}
        except VideoRecoveryError:
            raise
        except Exception as error:
            if api:
                # A local write error must not undo a durable upload or
                # dispatch marker, or replace it with arbitrary diagnostics.
                raise
            save_json(state, {**origin, 'status': 'submission_not_confirmed', 'error': safe_message(error, key)})
            raise
        save_json(state, {'id': task_id, 'status': 'submitted'})
        return {'task_id': task_id, 'status': 'submitted', 'output_dir': str(output)}
    task_id = resolve_task(request, output)
    if action == 'wait':
        poll = number(request.get('poll_seconds', 15), 1, 60, 'poll_seconds')
        timeout = number(request.get('timeout_seconds', 60), 0, 3600, 'timeout_seconds')
        deadline = time.monotonic() + timeout
        while True:
            result = query_task(task_id, key, output, spark=spark, bailian=bailian, api=api)
            if result['status'] not in ('queued', 'running', 'pending', 'submitted'):
                return result
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                result['timed_out'] = True
                return result
            time.sleep(min(poll, remaining))
    result = query_task(task_id, key, output, spark=spark, bailian=bailian, api=api)
    if action == 'download':
        if result['status'] != 'succeeded':
            raise VideoError(f'Task is {result["status"]}; download requires succeeded.')
        filename = request.get('filename', 'video.mp4')
        if not isinstance(filename, str) or Path(filename).name != filename or not filename.endswith('.mp4'):
            raise VideoError('filename must be an MP4 basename.')
        destination = output / filename
        if api:
            # Raw downloads share the resumable .part with generate_video.
            with (output / '.generate.lock').open('a+b') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                fetch_clip(result, destination, spark, api=api)
        else:
            fetch_clip(result, destination, spark)
        result.update(path=str(destination), size_bytes=destination.stat().st_size)
    return result


def check_veda_format(task, metadata):
    ratio = task.get('ratio', '9:16')
    if (ratio not in tuple(spark_veda.SIZES)
            or (metadata['width'], metadata['height']) != spark_veda.SIZES[ratio]
            or metadata['fps'] != 24
            or not math.isfinite(metadata['duration']) or not 0 < metadata['duration'] <= 16):
        raise VideoRecoveryError('video_clip_unreadable', 'Unexpected Veda video format.')


def fetch_clip(result, destination, spark, *, api=None):
    task = result['task']
    bailian = task.get('provider') == 'bailian'
    if not spark and not bailian:
        download_video(result['task'].get('content', {}).get('video_url'), destination)
        return
    if destination.exists():
        raise VideoError('Video output already exists; choose another filename.')
    if api:
        partial = Path(result['output_dir']) / ('.' + task['id'] + '.mp4.part')
        api.download(task, partial)
        if partial.stat().st_size != task['bytes'] or digest_file(partial) != task['sha256']:
            partial.unlink()
            raise SparkError('spark_api_invalid_response')
        try:
            metadata = probe_video(partial, local_mp4=True)
        except (VideoError, ValueError, KeyError):
            raise VideoRecoveryError('video_clip_unreadable', 'Spark returned an unreadable MP4.') from None
        check_veda_format(task, metadata)
        result['metadata'] = metadata
        publish(partial, destination)
        return
    with tempfile.NamedTemporaryFile(dir=destination.parent, suffix='.mp4') as temp:
        if bailian:
            happywan.download(happywan.credential(), task['workspace_id'], result['task_id'], temp)
        else:
            spark.download(spark_h3.host(), result['task_id'], temp)
        temp.flush()
        if spark is spark_veda and digest_file(Path(temp.name)) != result['task'].get('sha256'):
            raise RetryableVideoError('Spark Veda download digest mismatch; retry download for the same task.')
        result['metadata'] = probe_video(Path(temp.name), local_mp4=bailian)
        if spark is spark_veda and 'ratio' in task:
            check_veda_format(task, result['metadata'])
        os.link(temp.name, destination)


def digest_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def generate_input(request, directory):
    if 'config_path' in request:
        config_path = (directory / request['config_path']).resolve()
        config = json.loads(config_path.read_text())
        directory = config_path.parent
    else:
        config = request['config']
    if not isinstance(config, dict):
        raise VideoError('config must be an object.')
    config = dict(config)
    # Include file content in operation identity: replacing a frame at the same
    # path must not return an earlier clip as if it had used the replacement.
    hashes = {}
    for field in ('reference_images', 'reference_videos', 'reference_audios', 'first_frame_path', 'last_frame_path'):
        if field not in config:
            continue
        frame = field in ('first_frame_path', 'last_frame_path')
        names = [config[field]] if frame else config[field]
        if not isinstance(names, list) or not all(isinstance(n, str) and n and '://' not in n for n in names):
            raise VideoError(f'Invalid local media in {field}.')
        paths = [(directory / n).resolve() for n in names]
        size_limit = {'reference_videos': 200, 'reference_audios': 15}.get(field, 30)
        for path in paths:
            if not path.is_file() or not 0 < path.stat().st_size <= size_limit * 1024 * 1024:
                raise VideoError(f'Missing, empty or oversized reference file: {path.name}')
            hashes[str(path)] = digest_file(path)
        config[field] = str(paths[0]) if frame else list(map(str, paths))
    return config, generation_fingerprint(config, hashes)


def generation_fingerprint(config, hashes):
    identity = json.dumps([config, hashes], sort_keys=True, ensure_ascii=False).encode()
    return hashlib.sha256(identity).hexdigest()


class VideoRecoveryError(VideoError):
    """Stop following this receipt until a user has checked its local files."""

    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def _upload_conflict():
    return VideoRecoveryError('spark_upload_conflict', 'Spark upload could not be matched to the original take.')


@contextmanager
def _upload_file(path, limit):
    """Only open the existing record itself, never a link or a device."""
    if not path.is_file() or path.resolve(strict=True) != path:
        raise _upload_conflict()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise _upload_conflict()
        yield stream


def _upload_bytes(path, limit=512 * 1024):
    with _upload_file(path, limit) as stream:
        data = stream.read(limit + 1)
    if not data or len(data) > limit:
        raise _upload_conflict()
    return data


def _api_handoff(api, output, state, frame, fields):
    def commit():
        path = output / 'task.json'
        if json.loads(_upload_bytes(path)) != state:
            raise _upload_conflict()
        state.update(error_code='spark_submit_unconfirmed', error='spark_submit_unconfirmed')
        save_json(path, state)
    return api.submit(state, frame, fields, before_put=commit)


def _upload_inputs(output, task_id, filename, frame_sha256, config_sha256):
    """Match a pre-dispatch receipt, including Build 42's incomplete tar uploads."""
    spark_veda.job_directory(task_id)
    state = json.loads(_upload_bytes(output / 'task.json'))
    journal = json.loads(_upload_bytes(output / 'generate.json'))
    request = json.loads(_upload_bytes(output / 'request.json'))
    raw = _upload_bytes(output / 'config.json')
    if hashlib.sha256(raw).hexdigest() != config_sha256:
        raise _upload_conflict()
    config = json.loads(raw)
    if (not all(isinstance(v, dict) for v in (state, journal, config, request))
            or state.get('id') != task_id or state.get('provider') != spark_veda.MODEL
            or state.get('status') != 'submission_not_confirmed'
            or state.get('not_accepted') is not False or state.get('error_code') not in VEDA_RECOVERABLE
            or config.get('model') != spark_veda.MODEL or not config.get('first_frame_path')
            or filename not in ('video.mp4', 'base.mp4')
            or any(os.path.lexists(output / name) for name in ('video.mp4', 'base.mp4'))):
        raise _upload_conflict()
    path = config['first_frame_path']
    frame = _upload_bytes(Path(path), 30 * 1024 * 1024)
    if (hashlib.sha256(frame).hexdigest() != frame_sha256
            or journal != {'task_id': task_id, 'filename': filename,
                           'fingerprint': generation_fingerprint(config, {path: frame_sha256})}):
        raise _upload_conflict()
    original, fields = spark_veda.prepare(config, output, api=spark_veda.api_record(state))
    if state.get('ratio', '9:16') != fields.get('ratio', '9:16'):
        raise _upload_conflict()
    if spark_veda.api_record(state):
        expected_origin = spark_veda.api_origin(state.get('sparkApi'), task_id, frame, fields)
        if (state.get('error_code') != 'spark_upload_interrupted' or 'host' in state
                or not isinstance(state.get('sparkApi'), dict)
                or any(state.get(k) != v for k, v in expected_origin.items())):
            raise _upload_conflict()
    elif (spark_veda.api_enabled() or os.environ.get('OPENNOVA_SPARK_API_ONLY') == '1'
          or state.get('host') != spark_h3.host()):
        raise _upload_conflict()
    if type(state.get('memory_limit_gib')) is not int or state['memory_limit_gib'] != request.get('memory_limit_gib'):
        raise _upload_conflict()
    if state['memory_limit_gib'] != fields['memory_limit_gib']:
        raise VideoRecoveryError('spark_upload_memory_changed', 'Restore the original Spark Veda memory limit before resuming.')
    expected = {**fields, 'input_reference': str(original)}
    if json.dumps(request, sort_keys=True) != json.dumps(expected, sort_keys=True):
        raise _upload_conflict()
    return state, frame, fields


@contextmanager
def _locked_upload(output, task_id, filename, frame_sha256, config_sha256):
    # Do not create a journal, lock, output directory or new job on this path.
    # Keep the approved pixels in memory across retries, independent of edits.
    with ExitStack() as files:
        try:
            lock = files.enter_context(_upload_file(output / '.generate.lock', 0))
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            inputs = _upload_inputs(output, task_id, filename, frame_sha256, config_sha256)
        except (ValueError, OSError, KeyError, TypeError, RuntimeError):
            raise _upload_conflict() from None
        yield inputs


def verify_veda_upload(output, task_id, *, frame_sha256, config_sha256, filename='video.mp4'):
    """Offline validation. Neither contact Spark nor change local receipts."""
    with _locked_upload(Path(output), task_id, filename, frame_sha256, config_sha256) as (_, frame, _):
        return {'id': task_id, 'status': 'verified', 'size_bytes': len(frame)}


def stage_veda_upload(output, task_id, *, frame_sha256, config_sha256, filename='video.mp4'):
    """Repair only the existing remote upload. Never start the worker or mark it accepted."""
    with _locked_upload(Path(output), task_id, filename, frame_sha256, config_sha256) as (state, frame, fields):
        if spark_veda.api_record(state):
            receipt = spark_veda.Api().submit(state, frame, fields)
        else:
            receipt = spark_veda.resume_upload(state['host'], task_id, frame, fields, stage_only=True)
        if not isinstance(receipt, dict) or receipt.get('id') != task_id or receipt.get('status') != 'staged':
            raise _upload_conflict()
        return {'id': task_id, 'status': 'staged'}


def _resume_veda_upload(output, task_id, filename, *, api=None):
    """Only an explicit, host-bound resume can finish an interrupted first frame."""
    if (os.environ.get('OPENNOVA_SPARK_BRIDGE') != '1' or not task_id
            or task_id != os.environ[VEDA_RESUME_ENV]):
        raise _upload_conflict()
    frame_sha = os.environ.get('OPENNOVA_VEDA_RESUME_FRAME_SHA256')
    config_sha = os.environ.get('OPENNOVA_VEDA_RESUME_CONFIG_SHA256')
    result = {'task_id': task_id, 'output_dir': str(output)}
    with _locked_upload(output, task_id, filename, frame_sha, config_sha) as (state, frame, fields):
        check_video_transport(state, api)
        try:
            receipt = (_api_handoff(api, output, state, frame, fields) if api else
                       spark_veda.resume_upload(state['host'], task_id, frame, fields))
            if (not isinstance(receipt, dict) or receipt.get('id') != task_id
                    or 'status' in receipt and receipt['status'] not in (*spark_h3.STATES, 'cancelled')):
                raise SparkError('spark_submit_unconfirmed')
        except SparkError as error:
            if error.code == 'spark_upload_conflict':
                raise _upload_conflict() from None
            phase = 'polling' if api and state['error_code'] == 'spark_submit_unconfirmed' else 'uploading'
            return {**result, 'status': 'running', 'phase': phase,
                    'error': error.code, 'error_code': error.code}
        # Even if the job finished while reconnecting, use the normal follower
        # to obtain, trim and validate the clip under its own transport budget.
        accepted = api.origin(state) if api else {
            k: state[k] for k in ('provider', 'host', 'id', 'memory_limit_gib', 'ratio') if k in state}
        try:
            # A long transfer must not overwrite a receipt updated by a separate status reader.
            if json.loads(_upload_bytes(output / 'task.json')) != state:
                raise _upload_conflict()
            save_json(output / 'task.json', {**accepted, 'status': 'submitted'})
        except OSError as error:
            raise VideoRecoveryError('video_storage_unavailable', 'Could not save the Spark receipt.') from error
        except ValueError:
            raise _upload_conflict() from None
        return {**result, 'status': 'submitted', **provider_metrics(accepted)}


def replay_clip(record, destination, task_id):
    if not destination.exists() and not destination.is_symlink():
        return None
    artifact = record.get('artifact', {})
    if (destination.is_symlink() or not destination.is_file() or artifact.get('task_id') != task_id
            or destination.stat().st_size != artifact.get('size_bytes') or digest_file(destination) != artifact.get('sha256')):
        raise VideoRecoveryError('video_file_conflict', 'Destination already exists or changed; cannot overwrite or replay it.')
    return {**artifact, 'status': 'succeeded', 'output_dir': str(destination.parent), 'path': str(destination)}


def check_followup_error(error):
    if isinstance(error, happywan.HappyWanError) and not error.retryable:
        raise VideoRecoveryError(error.code, str(error)) from None


def generate_video(request, directory, *, api=None):
    allowed = {'action', 'config', 'config_path', 'task_id', 'output_dir', 'filename', 'timeout_seconds', 'poll_seconds'}
    if set(request) - allowed or sum(k in request for k in ('config', 'config_path', 'task_id')) != 1:
        raise VideoError('Supply config or config_path to generate, or task_id to resume.')
    if not isinstance(request.get('output_dir'), str) or not request['output_dir'].strip():
        raise VideoError('output_dir is required.')
    filename = request.get('filename', 'video.mp4')
    if (not isinstance(filename, str) or Path(filename).name != filename or '\\' in filename
            or not filename.endswith('.mp4') or len(filename) <= 4):
        raise VideoError('filename must be an MP4 basename.')
    timeout = number(request['timeout_seconds'], 0, 3600, 'timeout_seconds') if 'timeout_seconds' in request else None
    poll = number(request.get('poll_seconds', 15), 1, 60, 'poll_seconds')
    if VEDA_RESUME_ENV in os.environ:
        return _resume_veda_upload(directory / request['output_dir'], request.get('task_id'), filename, api=api)
    output = (directory / request['output_dir']).resolve()
    journal, state, destination = output/'generate.json', output/'task.json', output/filename
    try:
        config, fingerprint = (None, None) if 'task_id' in request else generate_input(request, directory)
    except (VideoError, OSError, ValueError) as error:
        if os.path.lexists(state) or os.path.lexists(journal):
            raise
        raise VideoPreflightError(str(error)) from None
    if 'task_id' in request and not output.is_dir():
        raise VideoRecoveryError('video_receipt_invalid', 'Resume requires the output_dir and task_id of the original task.')
    output.mkdir(parents=True, exist_ok=True)
    with (output/'.generate.lock').open('a+b') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if 'task_id' in request:
            if (not isinstance(request['task_id'], str) or not request['task_id'] or not state.is_file()
                    or json.loads(state.read_text()).get('id') != request['task_id']):
                raise VideoRecoveryError('video_receipt_invalid', 'Resume requires the output_dir and task_id of the original task.')
        if journal.exists():
            record = json.loads(journal.read_text())
            if record['filename'] != filename or fingerprint and record['fingerprint'] != fingerprint:
                raise VideoError('Existing video generation has a different configuration or filename.')
            if not state.is_file():
                raise VideoError('The recorded submission is missing its task state. Check the original job before retrying.')
            saved = json.loads(state.read_text())
            if (not api and os.environ.get('OPENNOVA_SPARK_API_ONLY') == '1'
                    and saved.get('provider') == spark_veda.MODEL and saved.get('transport') == 'api'
                    and 'host' not in saved and isinstance(saved.get('sparkApi'), dict)
                    and saved.get('status') == 'succeeded' and saved.get('id') == record.get('task_id')
                    and isinstance(saved.get('id'), str) and re.fullmatch('veda_[a-f0-9]{32}', saved['id'])):
                # Disconnected clients may replay a locally verified artifact.
                # No credential or network call is needed to inspect its digest.
                local = replay_clip(record, destination, saved['id'])
                if local:
                    return local
            check_video_transport(saved, api)
        else:
            if state.is_file():
                check_video_transport(json.loads(state.read_text()), api)
            if fingerprint and state.exists():
                raise VideoError('This directory already has a task; resume it by its task_id.')
            if destination.exists() or destination.is_symlink():
                raise VideoError('Destination already exists; choose another output path.')
            if config is not None:
                if (not api and spark_provider(config.get('model'))
                        and os.environ.get('OPENNOVA_SPARK_API_ONLY') == '1'):
                    raise SparkError('spark_api_disconnected', before_dispatch=True)
                try:
                    run({'action': 'validate', 'config': config}, directory)
                    if config.get('model') in happywan.MODELS:
                        happywan.credential()
                    elif not spark_provider(config.get('model')):
                        credential()
                except (VideoError, OSError, ValueError) as error:
                    raise VideoPreflightError(str(error)) from None
            record = {'filename': filename, 'fingerprint': fingerprint}
            save_json(journal, record)
        immediate = None
        if not state.exists():
            if config is None:
                raise VideoError('Cannot create a new video task from a resume request.')
            try:
                submitted = run({'action': 'submit', 'config': config, 'output_dir': str(output)}, directory,
                                _api=api, _intent=record)
                if submitted.get('submission_rejection'):
                    return submitted
                if submitted.get('status') in ('running', 'failed', 'cancelled'):
                    immediate = submitted
                elif (timeout == 0 and config.get('model') == spark_veda.MODEL and config.get('first_frame_path')
                      and submitted.get('status') == 'submitted' and os.environ.get('OPENNOVA_SPARK_BRIDGE') == '1'):
                    # The upload may outlive the ordinary CLI query budget.
                    # Yield the verified ID to the host's independent follower.
                    immediate = submitted
            except VideoPreflightError:
                if not state.exists():
                    journal.unlink()
                raise
            except VideoRecoveryError:
                raise
            except (VideoError, OSError):
                # Spark assigns the job ID before dispatch. Reconcile a lost SSH reply;
                # a cloud POST without a returned ID is unconfirmed and cannot be replayed.
                if not state.exists() or not json.loads(state.read_text()).get('id'):
                    raise
        task_id = resolve_task(request, output)
        if record.get('task_id') and record['task_id'] != task_id:
            raise VideoRecoveryError('video_receipt_invalid', 'Task record no longer matches the original generation.')
        if 'task_id' not in record:
            record['task_id'] = task_id
            save_json(journal, record)
        if immediate is not None:
            return immediate
        replayed = replay_clip(record, destination, task_id)
        if replayed:
            return replayed
        if timeout is None:
            timeout = 3600 if json.loads(state.read_text()).get('provider') == 'bailian' else 900
    args = {'task_id': task_id, 'output_dir': str(output)}
    query = {**args, 'action': 'status'}
    if timeout:
        query.update(action='wait', poll_seconds=poll, timeout_seconds=timeout)
    try:
        result = run(query, directory, _api=api)
    except (RetryableVideoError, OSError) as error:
        check_followup_error(error)
        uploading = isinstance(error, SparkError) and error.code in ('spark_upload_interrupted', 'spark_upload_conflict')
        return {**args, 'status': 'running', 'phase': 'uploading' if uploading else 'polling', 'error': safe_message(error),
                **({'error_code': error.code} if isinstance(error, SparkError) else {})}
    status = result['status']
    if status != 'succeeded':
        detail = result.get('error') or result['task'].get('error')
        return {**args, 'status': status, **provider_metrics(result['task']),
                **({'timed_out': True} if result.get('timed_out') else {}),
                **({'error': safe_message(detail)} if detail else {})}
    with (output/'.generate.lock').open('a+b') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        record = json.loads(journal.read_text())
        replayed = replay_clip(record, destination, task_id)
        if replayed:
            return replayed
        with tempfile.TemporaryDirectory(dir=output, prefix='.download-') as tmp:
            clip = Path(tmp)/'raw.mp4'
            spark = spark_provider(result['task'].get('provider'))
            try:
                fetch_clip(result, clip, spark, api=api)
            except (RetryableVideoError, OSError) as error:
                check_followup_error(error)
                return {**args, 'status': 'running', 'phase': 'downloading', 'error': safe_message(error),
                        **({'error_code': error.code} if isinstance(error, SparkError) else {})}
            try:
                metadata = result.get('metadata') or probe_video(clip)
            except (VideoError, ValueError, KeyError) as error:
                raise VideoRecoveryError('video_clip_unreadable', str(error)) from error
            if spark:
                # Native H3 emits extra tail frames. The public artifact has the
                # requested playback duration; video_download still returns the raw clip.
                seconds = result['task']['seconds'] if api else json.loads((output/'config.json').read_text()).get('duration', 4)
                if metadata['duration'] < seconds - 0.001:
                    raise VideoRecoveryError('video_clip_too_short', 'Spark output is shorter than the requested duration.')
                if metadata['duration'] > seconds + 0.001:
                    trimmed = Path(tmp)/'delivery.mp4'
                    options = ['-protocol_whitelist', 'file', '-f', 'mov'] if api else []
                    command = [binary('ffmpeg'), '-nostdin', '-v', 'error', *options, '-i', str(clip),
                               '-t', str(seconds), '-c:v', 'libx264', '-crf', '17', '-pix_fmt', 'yuv420p',
                               '-c:a', 'aac', '-movflags', '+faststart', str(trimmed)]
                    encoded = subprocess.run(command, capture_output=True, text=True)
                    if encoded.returncode:
                        raise VideoRecoveryError('video_clip_trim_failed', 'FFmpeg could not trim the Spark clip: ' + encoded.stderr[:500])
                    clip = trimmed
                    metadata = probe_video(clip)
                    if spark is spark_veda and (api or 'ratio' in result['task']):
                        check_veda_format(result['task'], metadata)
                    if abs(metadata['duration'] - seconds) > 0.001:
                        raise VideoRecoveryError('video_clip_trim_failed', 'Trimmed Spark output differs from the requested duration.')
            artifact = {'task_id': task_id, 'metadata': metadata, 'sha256': digest_file(clip),
                        'size_bytes': clip.stat().st_size, **provider_metrics(result['task'])}
            # Save proof before publishing. A crash on either side of link() can be
            # recovered without trusting some other pre-existing MP4.
            save_json(journal, {**record, 'artifact': artifact})
            publish(clip, destination)
        return {**args, **artifact, 'status': 'succeeded', 'path': str(destination)}


def invoke(name, arguments, base_dir=None):
    """Named tool boundary; gateway authorizes name/arguments before calling."""
    names = {f'video_{action}': action for action in
             ('validate', 'submit', 'status', 'wait', 'download', 'edit', 'generate')}
    if name not in names or not isinstance(arguments, dict) or 'action' in arguments:
        raise VideoError('Unknown tool name or forbidden action override.')
    return run({'action': names[name], **arguments}, base_dir)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--request', help='JSON request file, or - for stdin')
    mode.add_argument('--catalog', action='store_true', help='Print tool definitions')
    args = parser.parse_args()
    try:
        if args.catalog:
            print(Path(__file__).with_name('tool-definitions.json').read_text())
            return 0
        if args.request == '-':
            request, base = json.load(sys.stdin), Path.cwd()
        else:
            path = Path(args.request).resolve()
            request, base = json.loads(path.read_text()), path.parent
        result = run(request, base)
        print(safe_message_json({'ok': True, 'result': result}, os.environ.get('ARK_API_KEY', '')))
        return 0
    except (VideoError, OSError, ValueError, KeyError, TypeError) as error:
        result = {'ok': False, 'error': safe_message(error, os.environ.get('ARK_API_KEY', ''))}
        if isinstance(error, VideoPreflightError):
            result['before_submit'] = True
        elif isinstance(error, happywan.HappyWanError):
            result['error_code'] = error.code
            if not error.retryable and request.get('action') in ('status', 'wait', 'download'):
                result['resume_code'] = error.code
            if error.before_dispatch and request.get('action') == 'submit':
                result['before_submit'] = True
        elif isinstance(error, VideoRecoveryError):
            result['resume_code'] = error.code
        elif isinstance(error, SparkError):
            result['error_code'] = error.code
            if error.before_dispatch and request.get('action') in ('submit', 'generate') and 'task_id' not in request:
                result['before_submit'] = True
        print(json.dumps(result, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    sys.exit(main())
