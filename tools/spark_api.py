"""Bounded, direct HTTPS transport for private and invited Spark v1 services.

Only the trusted host supplies a connection. The public binding may be
journalled, the credential only lives in this short-lived process.
"""
from contextlib import contextmanager
import hashlib
import http.client
import json
import os
import re
import ssl
import stat
import time

PART_BYTES = 1024 * 1024
_MAX_JSON = 128 * 1024
_LABEL = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
_ENDPOINT = re.compile(rf'https://({_LABEL}\.{_LABEL}\.ts\.net):(9443|8443)')
_DIGEST = re.compile('[a-f0-9]{64}')
_HTTP_ERRORS = {
    401: 'spark_api_unauthorized', 403: 'spark_api_forbidden', 404: 'spark_api_missing',
    409: 'spark_api_conflict', 410: 'spark_api_expired', 429: 'spark_api_rate_limited',
    507: 'spark_api_storage_full',
}
_LIMIT_CODES = frozenset(('quota_daily', 'quota_video_daily', 'duration_limit', 'queue_full', 'upload_limit', 'upload_rate'))


def _http_error(response):
    default = 'spark_api_unavailable' if response.status >= 500 else 'spark_api_invalid_response'
    if response.status in (422, 429):
        # Only translate known refusal codes. Never forward a server's free-form
        # error, URL or text to the workbench or a saved execution receipt.
        try:
            raw = response.read(257)
            body = json.loads(raw) if len(raw) <= 256 else None
            reason = body.get('error') if isinstance(body, dict) else None
            if response.status == 429 and isinstance(reason, str) and reason in _LIMIT_CODES:
                return 'spark_api_' + reason
            if response.status == 422 and reason in ('unsupported_h3_size', 'invalid_reference_size'):
                return 'spark_api_' + reason
        except (OSError, http.client.HTTPException, ValueError, RecursionError):
            pass
    return _HTTP_ERRORS.get(response.status, default)


class ApiError(OSError):
    """Use only local error codes. Remote bodies may contain private data."""
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def configured():
    return 'OPENNOVA_SPARK_API_FD' in os.environ


# The .102 wire format never offered small canvases, except for 9:16 edits.
# Freeze that contract independently from the evolving native allowlist.
_LEGACY_H3_CREATE = frozenset({'1536x2048', '2048x2048', '2048x1536', '1152x2048', '2048x1152'})
_LEGACY_H3_EDIT = _LEGACY_H3_CREATE | {'864x1536'}


def check_h3_size(info, mode, size, allowed):
    """Only an explicit, well-formed v1 rollout can authorize a new job."""
    native = isinstance(info, dict) and 'h3ImageNative' in info
    spec = info.get('h3ImageNative' if native else 'h3Image') if isinstance(info, dict) else None

    def validate_capability(capability, keys):
        if (not isinstance(capability, dict) or set(capability) != {'version', *keys}
                or type(capability['version']) is not int or capability['version'] != 1):
            raise ApiError('spark_api_unsupported_h3_size')
        for name, sizes in keys.items():
            if not native:
                legacy = _LEGACY_H3_CREATE if name == 'create' else _LEGACY_H3_EDIT
                sizes = legacy.intersection(sizes)
            enabled = capability[name]
            if (not isinstance(enabled, list) or len(enabled) > len(sizes)
                    or not all(isinstance(v, str) and v in sizes for v in enabled)
                    or len(set(enabled)) != len(enabled)):
                raise ApiError('spark_api_unsupported_h3_size')

    validate_capability(spec, allowed)
    # This is a separate permission. An ordinary edit/multi rollout grants
    # no right to upload references for an independent sampling canvas.
    if native and 'h3ImageReference' in info:
        validate_capability(info['h3ImageReference'], {'sizes': allowed['edit']})
    if mode == 'reference':
        if not native or size not in info.get('h3ImageReference', {}).get('sizes', []):
            raise ApiError('spark_api_unsupported_h3_size')
    elif mode not in allowed or size not in spec[mode]:
        raise ApiError('spark_api_unsupported_h3_size')


class Client:
    def __init__(self, config):
        if (not isinstance(config, dict) or set(config) != {'endpoint', 'token', 'instanceId', 'userId'}
                or not all(isinstance(v, str) for v in config.values())
                or not (match := _ENDPOINT.fullmatch(config['endpoint']))
                or not _DIGEST.fullmatch(config['token'])
                or match[2] == '8443' and not re.fullmatch('guest_[a-f0-9]{32}', config['userId'])
                or config['token'] == config['userId']
                or not re.fullmatch('[a-f0-9]{32}', config['instanceId'])
                or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9._-]{0,63}', config['userId'])):
            raise ApiError('spark_api_unavailable')
        self._host = match[1]
        self._port = int(match[2])
        self._token = config['token']
        self.binding = {key: config[key] for key in ('endpoint', 'instanceId', 'userId')}
        self.binding['version'] = 1
        self.begin_window()

    def begin_window(self, seconds=145):
        self._deadline = time.monotonic() + seconds

    @classmethod
    def from_fd(cls):
        fd = os.environ.get('OPENNOVA_SPARK_API_FD')
        if fd is None:
            raise ApiError('spark_api_disconnected')
        if fd != '3':
            raise ApiError('spark_api_unavailable')
        try:
            mode = os.fstat(3).st_mode
            if not (stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode)):
                raise ValueError
            with os.fdopen(3, 'rb') as source:
                raw = source.read(4097)
            if len(raw) > 4096:
                raise ValueError
            config = json.loads(raw)
        except (OSError, ValueError, RecursionError):
            raise ApiError('spark_api_unavailable') from None
        return cls(config)

    @contextmanager
    def _response(self, method, path, *, data=None, headers=None, expected=(200,)):
        # One origin only. http.client neither reads proxy settings nor follows
        # redirects. HTTPSConnection verifies the certificate and host name.
        remaining = self._deadline - time.monotonic()
        if remaining < 1:
            raise ApiError('spark_api_unavailable')
        connection = http.client.HTTPSConnection(self._host, self._port, timeout=min(30, remaining))
        try:
            connection.request(method, '/v1/' + path, body=data, headers={
                'Authorization': 'Bearer ' + self._token, **(headers or {})})
            with connection.getresponse() as response:
                if response.status not in expected:
                    raise ApiError(_http_error(response))
                yield response
        except ApiError:
            raise
        except ssl.SSLCertVerificationError:
            raise ApiError('spark_api_certificate_error') from None
        except (OSError, http.client.HTTPException):
            raise ApiError('spark_api_unavailable') from None
        finally:
            connection.close()

    def _json(self, method, path, **options):
        with self._response(method, path, **options) as response:
            raw = response.read(_MAX_JSON + 1)
        try:
            if len(raw) > _MAX_JSON:
                raise ValueError
            result = json.loads(raw)
            if not isinstance(result, dict):
                raise ValueError
            return result
        except (ValueError, RecursionError):
            raise ApiError('spark_api_invalid_response') from None

    def check(self, binding, model):
        # Compare the saved origin before any request, then check the current
        # server identity before sending project material or looking up a job.
        if binding != self.binding:
            raise ApiError('spark_api_identity_changed')
        info = self._json('GET', 'capabilities')
        if (type(info.get('version')) is not int or self._port == 8443 and info.get('role') != 'guest'
                or any(info.get(key) != binding[key] for key in ('version', 'instanceId', 'userId'))):
            raise ApiError('spark_api_identity_changed')
        if not isinstance(info.get('models'), list) or model not in info['models']:
            raise ApiError('spark_api_forbidden')
        return info

    @staticmethod
    def _offset(receipt, size):
        offset = receipt.get('offset')
        if (type(offset) is not int or not 0 <= offset <= size
                or (offset != size and offset % PART_BYTES)
                or receipt.get('complete') is not (offset == size)):
            raise ApiError('spark_api_invalid_response')
        return offset

    def upload(self, upload_id, data, *, verify_prefix=False, progress=None):
        if not data or hashlib.sha256(data).hexdigest() != upload_id:
            raise ApiError('spark_api_conflict')
        path = 'uploads/' + upload_id
        try:
            receipt = self._json('GET', path)
            offset = self._offset(receipt, len(data))
            if (verify_prefix and 0 < offset < len(data)
                    and receipt.get('prefix') != hashlib.sha256(data[:offset]).hexdigest()):
                raise ApiError('spark_api_conflict')
        except ApiError as error:
            if error.code != 'spark_api_missing':
                raise
            offset = 0
        if progress:
            progress(offset, len(data), 0)
        while offset < len(data):
            start = time.monotonic()
            chunk = data[offset:offset + PART_BYTES]
            receipt = self._json('PUT', f'{path}/parts/{offset // PART_BYTES}', data=chunk,
                                 headers={'Content-Type': 'application/octet-stream',
                                          'X-Total-Bytes': str(len(data)),
                                          'X-Part-Sha256': hashlib.sha256(chunk).hexdigest()},
                                 expected=(200, 201, 202))
            received = self._offset(receipt, len(data))
            if received < offset + len(chunk) or verify_prefix and received != offset + len(chunk):
                raise ApiError('spark_api_invalid_response')
            offset = received
            if progress:
                rate = int(len(chunk) / max(time.monotonic() - start, 0.001))
                progress(offset, len(data), rate)

    @staticmethod
    def _job(task_id):
        if not isinstance(task_id, str) or not re.fullmatch('[A-Za-z0-9_-]{1,100}', task_id):
            raise ApiError('spark_api_invalid_job')
        return 'jobs/' + task_id

    def submit(self, task_id, payload):
        return self._json('PUT', self._job(task_id), data=json.dumps(payload, ensure_ascii=False).encode(),
                          headers={'Content-Type': 'application/json'}, expected=(200, 201, 202))

    def status(self, task_id):
        return self._json('GET', self._job(task_id))

    def download(self, task_id, index, destination, size):
        """Resume into private staging. The caller verifies the full digest before publishing."""
        if type(index) is not int or index < 0 or type(size) is not int or size <= 0:
            raise ApiError('spark_api_invalid_response')
        path = f'{self._job(task_id)}/outputs/{index}'
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(destination, flags, 0o600), 'ab') as output:
            info = os.fstat(output.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ApiError('spark_api_invalid_response')
            offset = info.st_size
            if offset >= size:
                return
            headers = {'Range': f'bytes={offset}-'} if offset else {}
            with self._response('GET', path, headers=headers, expected=(206,) if offset else (200,)) as response:
                if (offset and response.getheader('Content-Range') != f'bytes {offset}-{size-1}/{size}'
                        or response.getheader('Content-Length') != str(size - offset)):
                    raise ApiError('spark_api_invalid_response')
                while offset < size:
                    block = response.read(min(64 * 1024, size - offset))
                    if not block or time.monotonic() > self._deadline:
                        raise ApiError('spark_api_unavailable')
                    output.write(block)
                    offset += len(block)
            output.flush()
            os.fsync(output.fileno())
