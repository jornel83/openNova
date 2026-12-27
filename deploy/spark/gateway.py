"""Dedicated loopback backend for the HTTPS Funnel. No proxy to the private API."""
from contextlib import contextmanager
import json
import os
import re
import threading
import time

import access
import api
from store import JOB, SHA, data_root, database, require


# Explicit allowlist: future private routes are never automatically published.
ROUTES = {
    'GET': re.compile(rf'/v1/(?:capabilities|readiness|uploads/{SHA}|jobs/{JOB}(?:/outputs/[0-3])?)'),
    'POST': re.compile(rf'/v1/jobs/{JOB}/cancel'),
    'PUT': re.compile(rf'/v1/(?:jobs/{JOB}|uploads/{SHA}/parts/[0-9]{{1,2}})'),
}


class Budget:
    """Bound anonymous work even when all peers appear as the loopback proxy."""
    def __init__(self, burst, per_second):
        self.burst, self.rate = burst, per_second
        self.lock = threading.Lock()
        self.remaining, self.last = burst, time.monotonic()

    def take(self):
        with self.lock:
            now = time.monotonic()
            self.remaining = min(self.burst, self.remaining + (now - self.last) * self.rate)
            self.last = now
            require(self.remaining >= 1, 429, 'rate_limited')
            self.remaining -= 1


class GuestHandler(api.Handler):
    timeout = 15

    def begin(self, status, length, mime, **headers):
        # The worker publishes 1 MiB chunks. Over a slow Funnel a single
        # sendall can exceed the (short) timeout for unauthenticated input.
        # Grant extra write time only after validating a guest and its output.
        if status in (200, 206) and 'X-Content-Sha256' in headers:
            self.connection.settimeout(120)
            self.stream_deadline = time.monotonic() + 15 * 60
        super().begin(status, length, mime, **headers)

    def check_stream(self, actor, job_id):
        if hasattr(self, 'stream_deadline'):
            remaining = self.stream_deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            self.connection.settimeout(min(120, remaining))
        super().check_stream(actor, job_id)

    def send_error(self, code, *args, **kwargs):
        # Malformed request lines and unsupported verbs never get reflected.
        self.close_connection = True
        self.reply(code, dict(error='invalid_request'))

    @contextmanager
    def authorized(self, *, write=False):
        with database(self.server.root, write=write) as db:
            if not write:
                db.execute('BEGIN')
            actor = access.authenticate_public(self.server.root, db, self.header('Authorization'))
            require(actor.role == 'guest', 403, 'forbidden')
            yield db, actor

    def route(self):
        self.server.requests.take()
        # Neither login nor source IP headers from this listener are trusted.
        require(not self.headers.get_all('Transfer-Encoding') and not self.headers.get_all('Content-Encoding'))
        require(not self.headers.get_all('Origin') and not self.headers.get_all('Cookie'), 403, 'forbidden')
        require(self.header('Host') and self.header('Expect') is None)
        if self.command == 'GET':
            require(self.header('Content-Length') in (None, '0'))
        if self.command == 'POST' and self.path == '/v1/activate':
            self.server.activations.take()
            require(self.header('Authorization') is None and self.header('Content-Type') == 'application/json')
            payload = json.loads(self.body(1024).decode(), object_pairs_hook=api.unique_keys)
            with database(self.server.root, write=True) as db:
                result = access.redeem(self.server.root, db, payload)
            return self.reply(200, result)
        require(ROUTES[self.command].fullmatch(self.path), 404, 'not_found')
        return super().route()


class Gateway(api.Server):
    def __init__(self, root, port=18181):
        self.requests = Budget(80, 20)
        # Allow one full batch to redeem in quick succession.
        self.activations = Budget(access.MAX_MEMBERS, .25)
        super().__init__(root, port, handler=GuestHandler)

    def handle_error(self, request, client_address):
        # A disconnected peer must not put a traceback or request data in the journal.
        self.shutdown_request(request)


if __name__ == '__main__':
    os.umask(0o077)
    with Gateway(data_root()) as server:
        server.serve_forever()
