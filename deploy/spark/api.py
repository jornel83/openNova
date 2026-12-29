"""Login-bound private loopback HTTP endpoint. TLS terminates at the private Serve listener."""
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import sqlite3
import threading
import time

import access
from store import (Error, JOB, MODEL, PART, SHA, VEDA_MODEL, VEDA_MEMORY_GIB, VEDA_SIZES, cancel, data_root,
                   database, encode, h3_capabilities, h3_reference_capabilities, initialize, job_row,
                   legacy_h3_capabilities, require, space, submit, unique_keys, upload_part, upload_status)


def memory():
    info = Path('/proc/meminfo').read_text()
    psi = Path('/proc/pressure/memory').read_text()

    def pressure(kind):
        return float(re.search(r'^' + kind + r'\s+avg10=([0-9.]+)\s', psi, re.M)[1])

    return dict(availableKiB=int(re.search(r'^MemAvailable:\s+(\d+) kB', info, re.M)[1]),
                someAvg10=pressure('some'), fullAvg10=pressure('full'))


class Handler(BaseHTTPRequestHandler):
    server_version = 'Spark'
    sys_version = ''
    timeout = 30

    def log_message(self, *args):
        # Request lines/headers and job payloads must never appear in the journal.
        pass

    def header(self, key):
        values = self.headers.get_all(key, [])
        require(len(values) <= 1)
        return values[0] if values else None

    def begin(self, status, length, mime, **headers):
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(length))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Connection', 'close')
        for key, value in headers.items():
            self.send_header(key, str(value))
        self.end_headers()

    def send(self, status, data):
        self.begin(status, len(data), 'application/json')
        self.wfile.write(data)

    def reply(self, status, obj):
        self.send(status, encode(obj).encode())

    def number(self, key):
        raw = self.header(key)
        require(raw and re.fullmatch('[0-9]{1,10}', raw))
        return int(raw)

    def body(self, limit):
        size = self.number('Content-Length')
        require(0 < size <= limit, 413, 'body_too_large')
        data = self.rfile.read(size)
        require(len(data) == size)
        return data

    @contextmanager
    def authorized(self, *, write=False):
        with database(self.server.root, write=write) as db:
            if not write:
                db.execute('BEGIN')
            actor = access.authenticate(self.server.root, db, self.header('Authorization'),
                                        self.header('Tailscale-User-Login'))
            yield db, actor

    def download(self, job_id, index):
        mime = {'h3-image-': 'image/png', 'veda_': 'video/mp4', 'music_': 'audio/wav'}[job_id[:-32]]
        with self.authorized() as (db, actor):
            # Keep a consistent read snapshot if cleanup is due while the download is active.
            actor.permit(job_id)
            job = job_row(db, actor.user, job_id)
            row = db.execute('SELECT rowid,digest FROM outputs WHERE seq=? AND idx=?', (job['seq'], index)).fetchone()
            require(row, 404, 'output_unavailable')
            with db.blobopen('outputs', 'data', row['rowid'], readonly=True) as blob:
                self.stream_output(blob, row['digest'], mime, actor, job_id)

    def stream_output(self, blob, expected, mime, actor, job_id):
        headers = {'Accept-Ranges': 'bytes', 'X-Content-Sha256': expected, 'ETag': '"' + expected + '"'}
        byte_range = self.header('Range')
        code, start, end = 200, 0, len(blob) - 1
        if byte_range is not None:
            match = re.fullmatch(r'bytes=(\d{1,10})-(\d{1,10})?', byte_range)
            require(match and int(match[1]) < len(blob), 416, 'invalid_range')
            start = int(match[1])
            end = min(int(match[2]), end) if match[2] else end
            require(end >= start, 416, 'invalid_range')
            headers['Content-Range'] = f'bytes {start}-{end}/{len(blob)}'
            code = 206
        h = hashlib.sha256()
        while chunk := blob.read(PART):
            h.update(chunk)
        require(h.hexdigest() == expected, 503, 'output_corrupt')
        blob.seek(start)
        if actor.guest:
            self.check_stream(actor, job_id)
        self.begin(code, end - start + 1, mime, **headers)
        while blob.tell() <= end:
            if actor.guest and blob.tell() > start:
                try:
                    self.check_stream(actor, job_id)
                except (Error, ValueError, OSError, sqlite3.Error, KeyError, TypeError, AttributeError):
                    # Already sent a Content-Length; terminate without appending a JSON error.
                    return
            self.wfile.write(blob.read(min(PART, end - blob.tell() + 1)))

    def check_stream(self, actor, job_id):
        # The blob is read from a WAL snapshot. Re-check guest authority on a
        # separate snapshot so a slow transfer cannot outlive its grant.
        with self.authorized() as (_, current):
            require(current.user == actor.user and current.device == actor.device, 403, 'forbidden')
            current.permit(job_id)

    def availability(self, capabilities):
        with self.authorized() as (db, actor):
            counts = dict(db.execute("""SELECT status,COUNT(*) FROM jobs WHERE owner=?
                                        AND status IN ('queued','running') GROUP BY status""", (actor.user,)))
            result = dict(queued=counts.get('queued', 0), running=counts.get('running', 0))
            if capabilities:
                result.update(version=1, instanceId=actor.instance, userId=actor.user, models=actor.models)
                if actor.role != 'legacy':
                    result.update(role=actor.role)
                if actor.guest:
                    result.update(access.limits(db, actor.guest, int(time.time())))
                if MODEL in actor.models:
                    policy = h3_capabilities()
                    result.update(h3Image=legacy_h3_capabilities(policy), h3ImageNative=policy)
                    reference = h3_reference_capabilities()
                    if reference['sizes']:
                        result['h3ImageReference'] = reference
                if VEDA_MODEL in actor.models:
                    result.update(vedaMemoryGiB=VEDA_MEMORY_GIB, vedaRatios=list(VEDA_SIZES))
            else:
                result.update(memory())
        return self.reply(200, result)

    def route(self):
        root = self.server.root
        require(not self.header('Transfer-Encoding') and not self.header('Content-Encoding'))
        method, path = self.command, self.path
        if method == 'GET' and path in ('/v1/capabilities', '/v1/readiness'):
            return self.availability(path.endswith('/capabilities'))
        if method == 'GET' and path == '/v1/access':
            with self.authorized() as (db, actor):
                result = access.members(db, actor)
            return self.reply(200, result)
        if method == 'POST' and path == '/v1/access':
            with self.authorized() as (_, actor):
                require(actor.role == 'owner', 403, 'forbidden')
            action = json.loads(self.body(8192).decode(), object_pairs_hook=unique_keys)
            with self.authorized(write=True) as (db, actor):
                access.manage(db, actor, action)
                result = access.members(db, actor)
            return self.reply(200, result)
        if method == 'GET' and (match := re.fullmatch(f'/v1/uploads/({SHA})', path)):
            with self.authorized() as (db, actor):
                actor.permit(upload=True)
                status = upload_status(db, actor.user, match[1], prefix=True)
            return self.reply(200, status)
        if method == 'PUT' and (match := re.fullmatch(f'/v1/uploads/({SHA})/parts/([0-9]{{1,2}})', path)):
            # Authenticate before reading any body and again under the write
            # transaction. Do not hold a database lock on a slow network read.
            with self.authorized() as (_, actor):
                actor.permit(upload=True)
            total, part = self.number('X-Total-Bytes'), self.header('X-Part-Sha256')
            data = self.body(PART)
            space(root)
            with self.authorized(write=True) as (db, actor):
                actor.permit(upload=True)
                access.charge_upload(db, actor, match[1], int(match[2]), total, len(data))
                status = upload_part(db, actor.user, match[1], int(match[2]), data, total, part)
            return self.reply(200, status)
        if method == 'GET' and (match := re.fullmatch(f'/v1/jobs/({JOB})/outputs/([0-3])', path)):
            return self.download(match[1], int(match[2]))
        if method == 'POST' and (match := re.fullmatch(f'/v1/jobs/({JOB})/cancel', path)):
            require(self.header('Content-Length') in (None, '0'))
            with self.authorized(write=True) as (db, actor):
                actor.permit(match[1])
                receipt = cancel(db, actor.user, match[1])
            return self.reply(200, receipt)
        if match := re.fullmatch(f'/v1/jobs/({JOB})', path):
            if method == 'PUT':
                with self.authorized() as (_, actor):
                    actor.permit(match[1])
                spec = json.loads(self.body(512 * 1024).decode(), object_pairs_hook=unique_keys)
                with self.authorized(write=True) as (db, actor):
                    actor.permit(match[1])
                    receipt = submit(db, actor.user, match[1], spec, root,
                                     on_admit=lambda seq, units: access.charge_job(db, actor, seq, units))
                return self.reply(202, receipt)
            if method == 'GET':
                with self.authorized() as (db, actor):
                    actor.permit(match[1])
                    receipt = job_row(db, actor.user, match[1])['receipt']
                return self.send(200, receipt.encode())
        raise Error(404, 'not_found')

    def handle_request(self):
        try:
            self.route()
        except Error as exc:
            self.reply(exc.status, {'error': exc.code})
        except (ValueError, RecursionError, UnicodeError):
            self.reply(400, {'error': 'invalid_request'})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        except (OSError, sqlite3.Error, KeyError, TypeError, AttributeError):
            self.reply(503, {'error': 'service_unavailable'})

    do_GET = do_PUT = do_POST = handle_request


class Server(ThreadingHTTPServer):
    def __init__(self, root, port=18180, *, handler=Handler):
        self.root = root
        initialize(root)
        self.slots = threading.BoundedSemaphore(8)
        super().__init__(('127.0.0.1', port), handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


if __name__ == '__main__':
    os.umask(0o077)
    with Server(data_root()) as server:
        server.serve_forever()
