"""Shared, bounded SSH transport for Spark image and video workers.

A dispatch owns one immutable payload and, where supported, one job ID.
Reconciliation only ever reads that ID. Plain reads can never start a job.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import json
import os
import re
import subprocess
import sys
import time

CONNECT_SECONDS = 30
RETRY_DELAYS = (1, 2, 4)
# A Veda upload has a separate window. Other operations keep the 170s supervisor.
# Leave time to flush a durable pending receipt even if the last read stalls.
_BRIDGE = os.environ.get("OPENNOVA_SPARK_BRIDGE") == "1"
_DEADLINE = time.monotonic() + 155 if _BRIDGE else None
_UPLOAD_DEADLINE = ContextVar('spark_upload_deadline', default=None)


@contextmanager
def upload_window(deadline):
    # Override only this upload packet. Polling, image and P2 calls retain
    # their original bounds, including in other threads.
    token = _UPLOAD_DEADLINE.set(deadline)
    try:
        yield
    finally:
        _UPLOAD_DEADLINE.reset(token)


class SparkError(OSError):
    def __init__(self, code, *, retryable=False, before_dispatch=False):
        super().__init__(code)
        self.code = code
        self.retryable = retryable
        self.before_dispatch = before_dispatch


def _progress(phase, attempt=0, code=None, *, upload=None):
    if _BRIDGE:
        # Do not forward remote diagnostics, paths, commands or uploaded data.
        try:
            event = dict(phase=phase, attempt=attempt, code=code)
            if upload is not None:
                sent, total, rate = upload
                event.update(uploadedBytes=int(sent), totalBytes=int(total), bytesPerSecond=int(rate))
            print("OPENNOVA_SPARK " + json.dumps(event),
                  file=sys.stderr, flush=True)
        except OSError:
            pass


def _remaining():
    deadline = _UPLOAD_DEADLINE.get()
    if deadline is not None:
        return deadline - time.monotonic()
    return 105 if _DEADLINE is None else min(105, _DEADLINE - time.monotonic())


def _failure(exit_code, stderr):
    # Only OpenSSH's own connection-stage errors prove the remote command
    # never ran. A timeout waiting for a child or a lost stream proves nothing.
    if exit_code != 255:
        return SparkError("spark_remote_error")
    message = stderr.decode("utf-8", "replace").strip()
    if re.search(r"(?mi)^ssh: connect to host \S+ port \d+: (?:Connection|Operation) timed out$", message):
        return SparkError("spark_connection_timeout", retryable=True, before_dispatch=True)
    if re.search(r"(?mi)^ssh: (?:Could not resolve hostname |connect to host \S+ port \d+: (?:Connection refused|No route to host|Network is unreachable|Host is down))", message):
        return SparkError("spark_connection_failed", retryable=True, before_dispatch=True)
    if any(marker in message for marker in ("Permission denied", "Host key verification failed",
                                              "REMOTE HOST IDENTIFICATION HAS CHANGED")):
        return SparkError("spark_auth_failed")
    return SparkError("spark_connection_failed", retryable=True)


def run_ssh(hostname, command, *, body=None, output=None):
    if os.environ.get('OPENNOVA_SPARK_API_ONLY') == '1':
        raise SparkError('spark_api_legacy_denied', before_dispatch=True)
    if not isinstance(hostname, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9@._-]{0,250}", hostname):
        raise SparkError("spark_invalid_host", before_dispatch=True)
    timeout = _remaining()
    if timeout <= 0:
        raise SparkError("spark_connection_timeout", before_dispatch=True)
    try:
        proc = subprocess.run(
            ["ssh", "-T", "-o", "BatchMode=yes", "-o", f"ConnectTimeout={CONNECT_SECONDS}",
             "-o", "ConnectionAttempts=1", "--", hostname, command],
            input=body or b"", stdout=subprocess.PIPE if output is None else output,
            stderr=subprocess.PIPE, timeout=timeout, env={**os.environ, "LC_ALL": "C"})
    except subprocess.TimeoutExpired:
        raise SparkError("spark_connection_timeout", retryable=True) from None
    except OSError:
        raise SparkError("spark_connection_failed", retryable=True, before_dispatch=True) from None
    if proc.returncode:
        raise _failure(proc.returncode, proc.stderr)
    if output is None:
        try:
            result = json.loads(proc.stdout)
        except (UnicodeDecodeError, ValueError):
            raise SparkError("spark_invalid_response") from None
        if not isinstance(result, dict):
            raise SparkError("spark_invalid_response")
        return result


def _error(exc):
    if isinstance(exc, SparkError):
        return exc
    return SparkError("spark_connection_failed", retryable=True)


def _retry(error, attempt):
    if not error.retryable or attempt >= len(RETRY_DELAYS):
        return False
    delay = RETRY_DELAYS[attempt]
    if _remaining() <= delay + 1:
        return False
    _progress("retrying", attempt + 1, error.code)
    time.sleep(delay)
    return True


def read(fn, *, output=None):
    """Bound read retries. Restore a partial transfer to its initial offset."""
    offset = output.tell() if output is not None else None
    for attempt in range(len(RETRY_DELAYS) + 1):
        try:
            return fn()
        except OSError as exc:
            error = _error(exc)
            if not _retry(error, attempt):
                raise error from None
            if output is not None:
                output.seek(offset)
                output.truncate()


def dispatch(hostname, send, *, task_id=None, lookup=None, probe=None):
    """Warm the connection and retry at most three times, without changing ID.

    Directory-based providers use exclusive mkdir as a second, remote fence.
    A lost response from a service that allocates its own ID is never replayed.
    """
    if (task_id is None) != (lookup is None):
        raise ValueError("A reserved Spark ID and its lookup must be used together.")
    # A negative lookup permits another exclusive mkdir under this same
    # ID. It cannot prove an earlier upload will never reach that mkdir.
    uncertain = False

    def stopped(code):
        return SparkError("spark_submit_unconfirmed") if uncertain else SparkError(code, before_dispatch=True)

    warm = probe or (lambda: run_ssh(hostname, "printf '{}'"))
    for attempt in range(len(RETRY_DELAYS) + 1):
        _progress("connecting", attempt)
        try:
            warm()
        except OSError as exc:
            error = _error(exc)
        else:
            if _remaining() < 1:
                raise stopped("spark_connection_timeout")
            _progress("submitting", attempt)
            try:
                return send()
            except OSError as exc:
                error = _error(exc)
                uncertain = uncertain or not error.before_dispatch
            if task_id is not None:
                _progress("checking", attempt, error.code)
                try:
                    receipt = read(lookup)
                except OSError:
                    # Even when the client suspects an early disconnect, do not
                    # replay a reserved ID until its original location responds.
                    raise SparkError("spark_submit_unconfirmed") from None
                if not isinstance(receipt, dict) or receipt.get("id") != task_id:
                    raise SparkError("spark_submit_unconfirmed")
                if receipt.get("status") != "missing":
                    return receipt
                if receipt.get("absent") is not True:
                    raise SparkError("spark_submit_unconfirmed")
            elif not error.before_dispatch:
                raise SparkError("spark_submit_unconfirmed") from None
        if not _retry(error, attempt):
            raise stopped(error.code) from None
