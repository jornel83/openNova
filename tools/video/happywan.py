"""HappyWan video generation in Alibaba Cloud Model Studio (Beijing)."""
from fractions import Fraction
from http.client import HTTPException
import json
import math
import os
from pathlib import Path
import re
import subprocess
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
import uuid


MODELS = ('happywan', 'happywan-prime')
_DASHSCOPE = 'https://dashscope.aliyuncs.com/api/v1'
_STATES = {'PENDING': 'queued', 'RUNNING': 'running', 'SUCCEEDED': 'succeeded',
           'FAILED': 'failed', 'CANCELED': 'cancelled', 'UNKNOWN': 'expired'}
_MEDIA = {'first_frame_path': ('first_frame', 1), 'last_frame_path': ('last_frame', 1),
          'reference_videos': ('reference_video', 10), 'reference_images': ('reference_image', 50),
          'reference_audios': ('reference_audio', 10)}
_FORMATS = {'image': (30, ('.jpeg', '.jpg', '.png', '.bmp', '.webp', '.heic', '.heif', '.tiff', '.tif', '.gif')),
            'video': (200, ('.mp4', '.mov')), 'audio': (15, ('.mp3', '.wav'))}


class HappyWanError(OSError):
    def __init__(self, code, message=None, *, retryable=False, before_dispatch=False):
        super().__init__(message or code)
        self.code = code
        self.retryable = retryable
        self.before_dispatch = before_dispatch


def _probe(path, kind):
    """Restrict ffprobe to local media, including for disguised playlists."""
    ext = path.suffix.lower()
    if kind == 'audio' or ext == '.gif':
        options = ['-f', ext[1:]]
    elif kind == 'image' and ext not in ('.heic', '.heif'):
        options = ['-f', 'image2', '-pattern_type', 'none']
    else:
        options = ['-f', 'mov']
    command = [os.environ.get('FFPROBE_BIN') or 'ffprobe', '-v', 'error', '-protocol_whitelist', 'file',
               *options, '-of', 'json', '-show_entries',
               'stream=codec_type,codec_name,width,height,duration,avg_frame_rate:format=duration', str(path)]
    try:
        result = subprocess.run(command, check=True, capture_output=True, timeout=30,
                                env={'PATH': os.environ.get('PATH', os.defpath)})
        data = json.loads(result.stdout)
        streams = data['streams']
        target = 'audio' if kind == 'audio' else 'video'
        stream = next(s for s in streams if s['codec_type'] == target)
        if kind != 'audio':
            width, height = stream['width'], stream['height']
            limit = 8000 if kind == 'image' else 4096
            if min(width, height) < 240 or max(width, height) > min(limit, 8 * min(width, height)):
                raise ValueError(f'HappyWan {kind} requires sides of 240–{limit} pixels and aspect ratio up to 8:1.')
        if kind == 'image':
            return 0
        if kind == 'video':
            if stream['codec_name'] not in ('h264', 'hevc'):
                raise ValueError('HappyWan reference videos require H.264 or H.265.')
            for s in streams:
                if s['codec_type'] != 'audio':
                    continue
                codec = s['codec_name']
                if codec not in ('aac', 'mp3') and not (ext == '.mov' and codec.startswith('pcm_')):
                    raise ValueError('HappyWan video audio must be AAC, MP3 or MOV PCM.')
            if not 24 <= Fraction(stream['avg_frame_rate']) <= 60:
                raise ValueError('HappyWan reference videos require an average frame rate of 24–60 fps.')
        duration = float(stream.get('duration') or data['format']['duration'])
    except (OSError, subprocess.SubprocessError, KeyError, StopIteration, TypeError, ZeroDivisionError) as error:
        raise ValueError(f'Cannot inspect this local HappyWan {kind} with ffprobe.') from error
    if not 2 <= duration <= 45:
        raise ValueError(f'HappyWan reference {kind} duration must be 2–45 seconds.')
    return duration


def _media(config):
    for field, (role, limit) in _MEDIA.items():
        if field not in config:
            continue
        paths = [config[field]] if limit == 1 else config[field]
        if not isinstance(paths, list) or len(paths) > limit:
            raise ValueError(f'{field} must contain at most {limit} local paths.')
        for name in paths:
            if not isinstance(name, str) or not name or '://' in name or '\0' in name:
                raise ValueError(f'{field} requires local file paths.')
        yield field, role, paths


def prepare(config, directory):
    """Validate the entire job offline, before requesting any upload policy."""
    allowed = {'model', 'prompt', 'duration', 'ratio', 'resolution', 'generate_audio', 'watermark',
               'dynamic_range', 'reference_task_type', *_MEDIA}
    if not isinstance(config, dict) or set(config) - allowed or config.get('model') not in MODELS:
        raise ValueError('Unsupported HappyWan model or configuration fields.')
    config = dict(config)
    prompt = config.get('prompt')
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 25000:
        raise ValueError('HappyWan prompt must contain 1–25000 characters.')
    if re.search(r'https?://\S*[?@]|oss://|data:[^,]*;base64,|\bsk-[a-z0-9_-]{16,}|\bbearer\s+\S{12,}',
                 prompt, re.I):
        raise ValueError('HappyWan prompt cannot contain signed URLs, embedded media or credentials.')
    groups = list(_media(config))
    frames = [role for _, role, names in groups if names and role.endswith('_frame')]
    images = len(config.get('reference_images', []))
    videos = len(config.get('reference_videos', []))
    audios = len(config.get('reference_audios', []))
    refs = images + videos + audios
    task = config.get('reference_task_type', 'reference' if refs else 'auto')
    if task not in ('auto', 'reference', 'edit', 'extend') or (not refs and task != 'auto'):
        raise ValueError('HappyWan text and frame generation require auto. Use reference, edit or extend with references.')
    if frames and refs:
        raise ValueError('HappyWan first and last frames cannot be combined with references.')
    if task in ('edit', 'extend') and not videos:
        raise ValueError('HappyWan edit and extend require a reference video.')
    if task == 'extend' and (images or audios):
        raise ValueError('HappyWan extend accepts only video references.')
    ratio = config.get('ratio', 'adaptive')
    duration = config.get('duration', -1 if task == 'edit' else 5)
    if type(duration) is not int or (duration != -1 and not 2 <= duration <= 45):
        raise ValueError('HappyWan duration must be -1 or an integer from 2 to 45 seconds.')
    if task == 'edit' and duration != -1:
        raise ValueError('HappyWan edit requires duration=-1.')
    if ratio not in ('adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'UHD', 'DCI'):
        raise ValueError('Unsupported HappyWan ratio.')
    if task in ('edit', 'extend') and ratio != 'adaptive':
        raise ValueError('HappyWan edit and extend require ratio=adaptive.')
    resolution = str(config.get('resolution', '720P')).upper()
    dynamic = config.get('dynamic_range', 'sdr')
    if resolution not in ('480P', '720P', '1080P', '4K') or dynamic not in ('sdr', 'hdr'):
        raise ValueError('Unsupported HappyWan resolution or dynamic_range.')
    if resolution == '4K':
        if config['model'] != 'happywan-prime':
            raise ValueError('4K requires happywan-prime.')
        if frames and ratio in ('UHD', '16:9', 'DCI'):
            raise ValueError('HappyWan frame generation does not support UHD or DCI 4K.')
    elif dynamic == 'hdr' or ratio in ('UHD', 'DCI'):
        raise ValueError('HappyWan HDR, UHD and DCI require 4K.')
    audio, watermark = config.get('generate_audio', True), config.get('watermark', False)
    if type(audio) is not bool or type(watermark) is not bool:
        raise ValueError('HappyWan generate_audio and watermark must be boolean.')
    for field, role, names in groups:
        kind = 'image' if role.endswith('_frame') else role.removeprefix('reference_')
        limit, formats = _FORMATS[kind]
        paths = [(directory / name).resolve() for name in names]
        total = 0
        for path in paths:
            if (path.suffix.lower() not in formats or not path.is_file()
                    or not 0 < path.stat().st_size <= limit * 1024 * 1024):
                raise ValueError(f'Invalid, empty or oversized HappyWan {kind} (limit {limit} MiB).')
            total += _probe(path, kind)
            if total > 45:
                raise ValueError(f'HappyWan {kind} references cannot exceed 45 seconds in total.')
        config[field] = str(paths[0]) if role.endswith('_frame') else list(map(str, paths))
    settings = {'model': config['model'], 'reference_task_type': task, 'ratio': ratio, 'resolution': resolution,
                'duration': duration, 'dynamic_range': dynamic, 'audio': audio, 'watermark': watermark}
    mode = task if task in ('edit', 'extend') else 'reference' if refs else 'text'
    if frames:
        mode = frames[0] if len(frames) == 1 else 'first_last_frame'
    return {'config': config, 'settings': settings, 'generation_mode': mode,
            'reference_count': images, 'video_reference_count': videos, 'audio_reference_count': audios}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


_open = build_opener(_NoRedirect).open


def credential():
    key = os.environ.get('DASHSCOPE_API_KEY', '').strip()
    if not re.fullmatch(r'[!-~]+', key):
        raise HappyWanError('happywan_credentials', 'Set DASHSCOPE_API_KEY in the executor environment.',
                            before_dispatch=True)
    return key


def valid_workspace(value):
    return isinstance(value, str) and bool(re.fullmatch(r'(?:ws-[a-zA-Z0-9]{16}|llm-[a-zA-Z0-9]{1,59})', value))


def _endpoint(key, workspace_id):
    if not valid_workspace(workspace_id) or key in workspace_id:
        raise HappyWanError('happywan_workspace', 'Invalid Beijing workspace ID.', before_dispatch=True)
    return f'https://{workspace_id}.cn-beijing.maas.aliyuncs.com/api/v1'


def _identifier(value, key):
    return (isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value)
            and not value.startswith('sk-') and key not in value)


def _error_code(value, key):
    if isinstance(value, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_.]{0,95}', value) and key not in value:
        return value
    return 'HappyWanError'


def _api(key, url, *, payload=None, before_dispatch=False):
    """Only called with constructed DashScope or workspace endpoints. Never retry a POST."""
    headers = {'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'}
    body = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        headers.update({'X-DashScope-Async': 'enable', 'X-DashScope-OssResourceResolve': 'enable'})
    message = 'HappyWan API request failed.'
    retryable = body is None and not before_dispatch
    try:
        try:
            response = _open(Request(url, data=body, headers=headers), timeout=90)
        except HTTPError as error:
            # A valid task ID takes priority even if the HTTP status was unexpected.
            response = error
        with response:
            http_status = response.status
            if http_status != 200:
                message = f'HappyWan HTTP {http_status}.'
                retryable = retryable and (http_status in (408, 429) or http_status >= 500)
            result = json.loads(response.read(1024 * 1024))
        if isinstance(result, dict):
            output = result.get('output')
            if body is not None and isinstance(output, dict) and _identifier(output.get('task_id'), key):
                return result
            if http_status == 200 and not result.get('code') and result.get('success') is not False:
                return result
            message += ' ' + _error_code(result.get('code'), key)
    except (OSError, HTTPException, ValueError, RecursionError):
        pass  # Never include the response, URL, credentials or a raw transport error.
    if body is not None:
        raise HappyWanError('happywan_submit_unconfirmed', message + ' Check task history before resubmitting.')
    raise HappyWanError('happywan_api', message, retryable=retryable, before_dispatch=before_dispatch)


def workspace(key, model):
    if model not in MODELS:
        raise ValueError('Unsupported HappyWan model.')
    info = _api(key, _DASHSCOPE + '/models/limits?model=' + model, before_dispatch=True)
    output = info.get('output')
    quotas = output.get('quotas') if isinstance(output, dict) else None
    if isinstance(quotas, list):
        matches = [q.get('workspace_id') for q in quotas if isinstance(q, dict) and q.get('model') == model]
        if matches and valid_workspace(matches[0]) and all(ws == matches[0] for ws in matches) and key not in matches[0]:
            return matches[0]
    raise HappyWanError('happywan_workspace', 'Cannot resolve a unique Beijing workspace for this model.',
                        before_dispatch=True)


def _upload(key, model, path):
    """Stream one private OSS object, keeping all temporary credentials in memory."""
    policy = _api(key, _DASHSCOPE + '/uploads?action=getPolicy&model=' + model, before_dispatch=True).get('data')
    invalid = HappyWanError('happywan_upload_policy', 'Invalid temporary OSS upload policy.', before_dispatch=True)
    required = ('upload_host', 'upload_dir', 'oss_access_key_id', 'signature', 'policy',
                'x_oss_object_acl', 'x_oss_forbid_overwrite')
    if not isinstance(policy, dict) or any(not isinstance(policy.get(field), str) or not policy[field]
                                           for field in required):
        raise invalid
    host = policy['upload_host']
    directory = policy['upload_dir'].rstrip('/')
    if (not re.fullmatch(r'https://dashscope-[a-z0-9-]+\.oss-cn-beijing\.aliyuncs\.com/?', host)
            or not re.fullmatch(r'dashscope-instant/[A-Za-z0-9_/-]+', directory)
            or policy['x_oss_object_acl'] != 'private' or policy['x_oss_forbid_overwrite'] != 'true'):
        raise invalid
    filename = uuid.uuid4().hex + path.suffix.lower()
    object_key = directory + '/' + filename
    fields = {'OSSAccessKeyId': policy['oss_access_key_id'], 'Signature': policy['signature'],
              'policy': policy['policy'], 'x-oss-object-acl': policy['x_oss_object_acl'],
              'x-oss-forbid-overwrite': policy['x_oss_forbid_overwrite'], 'key': object_key,
              'success_action_status': '200'}
    boundary = uuid.uuid4().hex
    prefix = ''.join(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'
                     for name, value in fields.items())
    prefix += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
               'Content-Type: application/octet-stream\r\n\r\n')
    start, end = prefix.encode(), f'\r\n--{boundary}--\r\n'.encode()

    def chunks():
        yield start
        with path.open('rb') as source:
            while data := source.read(1024 * 1024):
                yield data
        yield end

    try:
        size = len(start) + path.stat().st_size + len(end)
        headers = {'Content-Type': f'multipart/form-data; boundary={boundary}', 'Content-Length': str(size)}
        with _open(Request(host, headers=headers, data=chunks()), timeout=180) as response:
            if response.status == 200:
                return 'oss://' + object_key
    except (OSError, HTTPException, ValueError):
        pass
    raise HappyWanError('happywan_upload', 'Temporary OSS upload failed.', before_dispatch=True)


def submit(key, workspace_id, prepared):
    url = _endpoint(key, workspace_id) + '/services/aigc/video-generation/video-synthesis'
    config = prepared['config']
    parameters = dict(prepared['settings'])
    model = parameters.pop('model')
    if model not in MODELS or key in config['prompt']:
        raise HappyWanError('happywan_config', 'Invalid model or credentials in prompt.', before_dispatch=True)
    media, uploaded = [], {}
    for _, role, paths in _media(config):
        for path in paths:
            if path not in uploaded:
                uploaded[path] = _upload(key, model, Path(path))
            media.append({'type': role, 'url': uploaded[path]})
    inputs = {'prompt': config['prompt']}
    if media:
        inputs['media'] = media
    result = _api(key, url, payload={'model': model, 'input': inputs, 'parameters': parameters})
    output = result.get('output')
    if not isinstance(output, dict) or not _identifier(output.get('task_id'), key):
        raise HappyWanError('happywan_submit_unconfirmed', 'No HappyWan task ID. Check task history before resubmitting.')
    receipt = {'provider': 'bailian', 'model': model, 'workspace_id': workspace_id,
               'id': output['task_id'], 'status': 'submitted'}
    if _identifier(result.get('request_id'), key):
        receipt['request_id'] = result['request_id']
    if isinstance(output.get('task_status'), str) and output['task_status'] in _STATES:
        receipt['task_status'] = output['task_status']
    return receipt


def _query(key, workspace_id, task_id):
    if not _identifier(task_id, key):
        raise HappyWanError('happywan_invalid_task', 'Invalid HappyWan task ID.')
    result = _api(key, _endpoint(key, workspace_id) + '/tasks/' + task_id)
    output = result.get('output')
    if (not isinstance(output, dict) or output.get('task_id') != task_id
            or not isinstance(output.get('task_status'), str) or output['task_status'] not in _STATES):
        raise HappyWanError('happywan_invalid_response', 'Invalid HappyWan task response. Check the original task.')
    return result


def _usage(data):
    if not isinstance(data, dict):
        return {}
    usage = {}
    for name in ('video_count', 'duration', 'input_video_duration', 'output_video_duration', 'fps', 'SR'):
        value = data.get(name)
        if type(value) in (int, float) and 0 <= value < math.inf:
            usage[name] = value
    if data.get('dynamic_range') in ('sdr', 'hdr'):
        usage['dynamic_range'] = data['dynamic_range']
    if isinstance(data.get('ratio'), str) and re.fullmatch(r'[0-9]{1,6}:[0-9]{1,6}', data['ratio']):
        usage['ratio'] = data['ratio']
    return usage


def status(key, workspace_id, task_id):
    """Return only safe receipt fields. Provider messages may echo credentials or URLs."""
    result = _query(key, workspace_id, task_id)
    output = result['output']
    state = output['task_status']
    receipt = {'id': task_id, 'status': _STATES[state], 'task_status': state}
    if _identifier(result.get('request_id'), key):
        receipt['request_id'] = result['request_id']
    for field in ('submit_time', 'scheduled_time', 'end_time'):
        value = output.get(field)
        if isinstance(value, str) and re.fullmatch(r'\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?', value):
            receipt[field] = value
    if state == 'FAILED':
        receipt['error_code'] = _error_code(output.get('code'), key)
        receipt['error'] = 'HappyWan generation failed: ' + receipt['error_code']
    elif state == 'UNKNOWN':
        receipt['error'] = 'HappyWan task unknown or expired. Check task history before resubmitting.'
    usage = _usage(result.get('usage'))
    if usage:
        receipt['usage'] = usage
    return receipt


def download(key, workspace_id, task_id, output):
    # Fetch a fresh signed URL directly from the original task, never a local receipt.
    remote = _query(key, workspace_id, task_id)['output']
    url = remote.get('video_url')
    if (remote['task_status'] != 'SUCCEEDED' or not isinstance(url, str)
            or not re.fullmatch(r'https://[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com/[^\s\\#]+', url)):
        raise HappyWanError('happywan_download_url', 'No valid HTTPS OSS video URL for this task.')
    try:
        with _open(Request(url), timeout=180) as response:
            size = 0
            expected = response.headers.get('Content-Length')
            if response.status == 200:
                while data := response.read(1024 * 1024):
                    size += output.write(data)
            if size and (expected is None or size == int(expected)):
                return
    except (OSError, HTTPException, ValueError):
        pass
    raise HappyWanError('happywan_download', 'HappyWan download interrupted. Retry the same task.', retryable=True)
