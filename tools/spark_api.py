"""Bounded, direct HTTPS transport for private and invited Spark v1 services.

Only the trusted host supplies a connection. The public binding may be
journalled, the credential only lives in this short-lived process.
"""
from contextlib import contextmanager
import errno
import hashlib
import http.client
import json
import os
import re
import socket
import ssl
import stat
import sys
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


def _http_error(response, *, image_download=False):
    default = 'spark_api_unavailable' if response.status >= 500 else 'spark_api_invalid_response'
    if image_download:
        default = ('spark_image_service_unavailable' if response.status in (500, 502, 503, 504)
                   else 'spark_api_invalid_response')
        if response.status == 408:
            return 'spark_image_download_timeout'
    if response.status in (422, 429) or image_download and response.status == 503:
        # Only translate known refusal codes. Never forward a server's free-form
        # error, URL or text to the workbench or a saved execution receipt.
        try:
            raw = response.read(257)
            body = json.loads(raw) if len(raw) <= 256 else None
            reason = body.get('error') if isinstance(body, dict) else None
            if response.status == 503:
                if reason == 'output_corrupt':
                    return 'spark_image_output_mismatch'
                if reason == 'auth_unavailable':
                    return 'spark_api_forbidden'
            if response.status == 429 and isinstance(reason, str) and reason in _LIMIT_CODES:
                return 'spark_api_' + reason
            if response.status == 422 and reason in ('unsupported_h3_size', 'invalid_reference_size'):
                return 'spark_api_' + reason
        except (OSError, http.client.HTTPException, ValueError, RecursionError):
            pass
    return _HTTP_ERRORS.get(response.status, default)


def _download_error(error, connected):
    if isinstance(error, TimeoutError):
        return 'spark_image_download_timeout' if connected else 'spark_image_connect_timeout'
    if isinstance(error, (ConnectionError, http.client.IncompleteRead, ssl.SSLEOFError, ssl.SSLZeroReturnError)):
        return 'spark_image_network_interrupted'
    if isinstance(error, ssl.SSLError):
        return 'spark_api_invalid_response'
    if (isinstance(error, socket.gaierror) and error.errno == socket.EAI_AGAIN
            or getattr(error, 'errno', None) in (errno.ENETDOWN, errno.ENETUNREACH, errno.EHOSTUNREACH,
                                                errno.ENETRESET, errno.ENOTCONN)):
        return 'spark_image_network_interrupted'
    return 'spark_api_invalid_response'


def _download_progress(offset, size, rate):
    if os.environ.get('OPENNOVA_SPARK_BRIDGE') != '1':
        return
    if not (0 <= offset <= size <= 2**53 - 1):
        return
    event = dict(phase='downloading', attempt=0, downloadedBytes=offset, totalBytes=size,
                 bytesPerSecond=min(2**53 - 1, max(0, rate)))
    try:
        print('OPENNOVA_SPARK ' + json.dumps(event, separators=(',', ':')), file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass  # A closed progress pipe must not invalidate the transfer.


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
        # Set by the image executor only for a confirmed output, including
        # re-checking identity and the same job on a later GET-only recovery.
        self.image_output = None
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
        image_download = self.image_output is not None and method == 'GET'
        remaining = self._deadline - time.monotonic()
        if remaining < 1:
            raise ApiError('spark_image_download_timeout' if image_download else 'spark_api_unavailable')
        connection = None
        connected = False
        try:
            connection = http.client.HTTPSConnection(self._host, self._port, timeout=min(30, remaining))
            if image_download and hasattr(connection, 'connect'):
                connection.connect()
                connected = True
            connection.request(method, '/v1/' + path, body=data, headers={
                'Authorization': 'Bearer ' + self._token, **(headers or {})})
            connected = True
            # getresponse() can detach the connection's socket when the
            # peer sends Connection: close. Keep it for per-read deadlines.
            sock = getattr(connection, 'sock', None) if image_download else None
            if image_download:
                self._bound_read(sock)
            with connection.getresponse() as response:
                if response.status not in expected:
                    raise ApiError(_http_error(response, image_download=image_download))
                yield response, sock
        except ApiError:
            raise
        except ssl.SSLCertVerificationError:
            raise ApiError('spark_api_certificate_error') from None
        except (OSError, http.client.HTTPException) as error:
            code = _download_error(error, connected) if image_download else 'spark_api_unavailable'
            raise ApiError(code) from None
        finally:
            if connection is not None:
                connection.close()

    def _json(self, method, path, **options):
        with self._response(method, path, **options) as (response, _):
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

    def _bound_read(self, sock):
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise ApiError('spark_image_download_timeout')
        if sock is not None:
            sock.settimeout(min(30, remaining))

    def _read_image(self, response, sock, output, offset, size):
        if (not offset and response.getheader('Content-Range') is not None
                or response.getheader('Transfer-Encoding') is not None
                or response.getheader('Content-Encoding') not in (None, 'identity')):
            raise ApiError('spark_api_invalid_response')
        digest = self.image_output['sha256']
        if (response.getheader('X-Content-Sha256') not in (None, digest)
                or response.getheader('ETag') not in (None, '"' + digest + '"')):
            raise ApiError('spark_image_output_mismatch')

        # read(n) can wait for n bytes even while a slow stream is making
        # progress. read1 preserves each usable prefix before the next wait.
        read = response.read1 if isinstance(response, http.client.HTTPResponse) else response.read
        started = last = time.monotonic()
        initial = reported = offset
        try:
            while offset < size:
                self._bound_read(sock)
                limit = min(64 * 1024, size - offset)
                interrupted = False
                try:
                    block = read(limit)
                except http.client.IncompleteRead as error:
                    block = error.partial
                    interrupted = True
                if not block:
                    raise ApiError('spark_image_network_interrupted')
                if len(block) > limit or interrupted and len(block) == limit:
                    raise ApiError('spark_api_invalid_response')
                try:
                    if output.write(block) != len(block):
                        raise OSError
                except OSError:
                    # Local disk errors must not authorize a network retry.
                    raise ApiError('image_generation_io_error') from None
                offset += len(block)
                now = time.monotonic()
                if now >= self._deadline:
                    raise ApiError('spark_image_download_timeout')
                if interrupted:
                    raise ApiError('spark_image_network_interrupted')
                if reported == initial or now - last >= 0.25:
                    _download_progress(offset, size, int((offset - initial) / max(now - started, 0.001)))
                    last, reported = now, offset
        finally:
            if reported < offset:
                rate = int((offset - initial) / max(time.monotonic() - started, 0.001))
                _download_progress(offset, size, rate)

    def download(self, task_id, index, destination, size):
        """Resume into private staging. The caller verifies the full digest before publishing."""
        if type(index) is not int or index < 0 or type(size) is not int or size <= 0:
            raise ApiError('spark_api_invalid_response')
        path = f'{self._job(task_id)}/outputs/{index}'
        image = self.image_output
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(destination, flags, 0o600), 'ab', buffering=0 if image is not None else -1) as output:
            info = os.fstat(output.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ApiError('spark_api_invalid_response')
            offset = info.st_size
            if image is not None:
                if offset > size or image['bytes'] != size:
                    raise ApiError('spark_image_output_mismatch')
                _download_progress(offset, size, 0)
                if offset == size:
                    # A previous process may have exited between its final
                    # write and fsync. The caller still verifies the digest.
                    os.fsync(output.fileno())
            if offset >= size:
                return
            headers = {'Range': f'bytes={offset}-'} if offset else {}
            expected = (206,) if offset else (200,)
            with self._response('GET', path, headers=headers, expected=expected) as (response, sock):
                if (offset and response.getheader('Content-Range') != f'bytes {offset}-{size-1}/{size}'
                        or response.getheader('Content-Length') != str(size - offset)):
                    raise ApiError('spark_api_invalid_response')
                if image is not None:
                    self._read_image(response, sock, output, offset, size)
                else:
                    while offset < size:
                        block = response.read(min(64 * 1024, size - offset))
                        if not block or time.monotonic() > self._deadline:
                            raise ApiError('spark_api_unavailable')
                        output.write(block)
                        offset += len(block)
            output.flush()
            os.fsync(output.fileno())
