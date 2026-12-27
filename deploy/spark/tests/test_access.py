"""Temporary SQLite, independent Serve identities and the local CPU-only test supervisor."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import threading
import time
from unittest.mock import patch

import test_api as fixtures
import api
import store
import worker

CAPS = '/v1/capabilities'
ADMIN = '/v1/access'
OWNER = fixtures.OWNER
USER, SECOND, DEVICE = 'c' * 64, 'd' * 64, 'e' * 64
LOGINS = {OWNER: 'owner@example.test', USER: 'alice@example.test',
          SECOND: 'bob@example.test', DEVICE: 'alice@example.test'}
MEMBER = 'guest_' + '1' * 32
QUOTA = dict(daily=8, active=4, storageMiB=32, uploadMiBPerMinute=8)
VIDEO_URL = '/v1/jobs/veda_' + '3' * 32
VIDEO = dict(model=store.VEDA_MODEL, prompt='morning', seconds=4, seed=3, references=[])


def device(key=USER):
    return dict(id=key[:32], label='Mac', tokenSha256=store.digest(key.encode()))


def grant(key=USER, **changes):
    settings = dict(action='invite', id=MEMBER if key == USER else 'guest_' + key[:32], label='Test',
                    loginSha256=store.digest(LOGINS[key].encode()), models=[store.MODEL], quota=QUOTA,
                    expiresAt=int(time.time()) + 3600, device=device(key), confirmed=True)
    return {**settings, **changes}


def update(**changes):
    return {k: v for k, v in grant(action='update', **changes).items()
            if k not in ('device', 'label', 'loginSha256')} | {'revision': changes.get('revision', 1)}


class AccessTests(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        self.auth.update(loginSha256=store.digest(LOGINS[OWNER].encode()),
                         tokens={store.digest(OWNER.encode()): 'owner'})
        self.write_auth()

    def request(self, *args, token=OWNER, headers=None, **kwargs):
        served = {'Tailscale-User-Login': LOGINS[token]} if token in LOGINS else {}
        return super().request(*args, token=token, headers=served | (headers or {}), **kwargs)

    def admin(self, payload=None, status=200, **kwargs):
        return self.request(ADMIN, 'POST' if payload is not None else 'GET', payload, status=status, **kwargs)

    def post_status(self, payload):
        client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        try:
            client.request('POST', ADMIN, body=store.encode(payload).encode(),
                           headers={'Authorization': 'Bearer ' + OWNER, 'Tailscale-User-Login': LOGINS[OWNER]})
            with client.getresponse() as response:
                return response.status
        finally:
            client.close()

    def invite(self, **changes):
        return self.admin(grant(**changes))['members'][0]

    def add_device(self, revision=1):
        payload = dict(action='addDevice', id=MEMBER, device=device(DEVICE), revision=revision, confirmed=True)
        return self.admin(payload)['members'][0]

    def revoke(self, revision=1, key=None, **options):
        payload = dict(action='revoke', id=MEMBER, revision=revision)
        if key:
            payload.update(action='revokeDevice', deviceId=device(key)['id'])
        return self.admin(payload, **options)

    def test_only_bound_owner_can_administer_and_each_token_requires_its_serve_login(self):
        self.assertEqual(self.request(CAPS)['role'], 'owner')
        self.assertEqual(self.admin(), {'members': []})
        self.admin(grant(), headers={'Tailscale-User-Login': LOGINS[USER]}, status=403)
        member = self.invite(label='  音乐室   ')
        self.assertEqual(member['label'], '音乐室')
        self.assertEqual(member['devices'], [dict(id=device()['id'], label='Mac')])
        self.assertEqual(member['revision'], 1)
        self.admin(token=USER, status=403)
        self.admin(grant(SECOND), token=USER, status=403)
        self.request(CAPS, token=USER, headers={'tailscale-user-login': LOGINS[USER]}, status=400)
        for login in ['', LOGINS[SECOND], LOGINS[OWNER]]:
            self.request(CAPS, token=USER, headers={'Tailscale-User-Login': login}, status=403)
        info = self.request(CAPS, token=USER, headers={'Tailscale-User-Login': ' Alice@Example.Test '})
        self.assertEqual(info['models'], [store.MODEL])
        self.assertEqual(info['userId'], MEMBER)
        self.assertEqual(info['role'], 'guest')
        self.assertEqual(info['quota'], QUOTA)
        self.assertEqual(info['usage'], dict(daily=0, active=0, storageMiB=0))
        self.assertNotIn('vedaMemoryGiB', info)
        public = store.encode([info, self.admin()])
        for secret in [USER, OWNER, device()['tokenSha256'], grant()['loginSha256'], LOGINS[USER]]:
            self.assertNotIn(secret, public)
        self.auth.pop('loginSha256')
        self.write_auth()
        self.admin(status=403)
        self.request(CAPS, token=USER, status=401)
        self.auth['tokens'] = {}
        self.write_auth()
        self.admin(status=401)
        self.request(CAPS, token=USER, status=401)

    def test_malformed_grants_or_extra_policy_never_enable_access(self):
        for change in [dict(confirmed=False), dict(confirmed=1)]:
            self.admin(grant(**change), status=403)
        for change in [dict(label=' '), dict(label='bad\nname'), dict(label='a' * 41), dict(id='owner'),
                       dict(loginSha256='alice@example.test'), dict(expiresAt=int(time.time()) - 1),
                       dict(expiresAt=int(time.time()) + 367 * 86400), dict(models=[]),
                       dict(models=[store.MODEL, store.MODEL]), dict(models=[{}]), dict(models=['*']),
                       dict(action='root'), dict(owner='true'), dict(device=dict(device(), token=USER)),
                       dict(device=dict(device(), id='bad')), dict(quota={}), dict(quota=dict(QUOTA, active=True)),
                       dict(quota=dict(QUOTA, storageMiB=2049)), dict(quota=dict(QUOTA, uploadMiBPerMinute=0)),
                       dict(quota=dict(QUOTA, daily=0))]:
            with self.subTest(change=change):
                self.admin(grant(**change), status=400)
        self.admin(grant(device=device(OWNER)), status=409)
        self.admin(b'{"action":"invite","action":"revoke"}', status=400)
        self.assertEqual(self.admin(), {'members': []})

    def test_conflicting_updates_reused_token_and_member_tombstones(self):
        self.invite()
        self.admin(grant(SECOND, loginSha256=grant()['loginSha256']), status=409)
        self.admin(grant(SECOND, device=device()), status=409)
        self.admin(update(revision=True), status=400)
        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(self.post_status, [update(), update()]), [200, 409])
        self.revoke(status=409)
        self.assertEqual(self.revoke(2, key=USER), dict(members=[]))
        self.request(CAPS, token=USER, status=401)
        self.admin(grant(DEVICE, id=MEMBER), status=409)
        self.admin(grant(DEVICE, device=dict(device(DEVICE), tokenSha256=device()['tokenSha256'])), status=409)
        self.assertEqual(self.admin(), dict(members=[]))

    def test_limits_do_not_leave_partially_created_users_or_devices(self):
        self.invite()
        for index in range(1, 9):
            extra = dict(device(), id=f'{index:032x}', tokenSha256=f'{index:064x}')
            self.admin(dict(action='addDevice', revision=index, id=MEMBER, device=extra, confirmed=True),
                       status=409 if index == 8 else 200)
        for index in range(101, 125):
            extra = dict(device(), id=f'{index:032x}', tokenSha256=f'{index:064x}')
            self.admin(grant(id=f'guest_{index:032x}', device=extra, loginSha256=f'{index+1:064x}'),
                       status=409 if index == 124 else 200)
        members = self.admin()['members']
        self.assertEqual(len(members), 24)
        self.assertEqual(len(members[0]['devices']), 8)
        self.assertEqual(members[0]['revision'], 8)

    def test_guest_with_owner_login_is_still_an_independent_principal(self):
        self.invite(loginSha256=self.auth['loginSha256'])
        opts = dict(token=USER, headers={'Tailscale-User-Login': LOGINS[OWNER]})
        self.assertEqual(self.request(CAPS, **opts)['role'], 'guest')
        self.admin(status=403, **opts)
        self.put(**opts)
        self.request(status=404)
        self.auth['tokens'].clear()
        self.write_auth()
        self.request(CAPS, status=401, **opts)
        self.assertIsNone(worker.claim(self.root)[0])
        with store.database(self.root) as db:
            self.assertEqual(store.job_row(db, MEMBER, fixtures.ID)['status'], 'cancelled')

    def test_revocation_while_streaming_terminates_after_the_current_block(self):
        self.invite()
        self.put(token=USER)
        # A synthetic blob is enough to exercise the WAL snapshot boundary.
        data = b'x' * (store.PART + 512)
        with store.database(self.root, write=True) as db:
            seq = store.job_row(db, MEMBER, fixtures.ID)['seq']
            db.execute('INSERT INTO outputs VALUES(?,0,?,?)', (seq, store.digest(data), data))
        checks = []
        check = api.Handler.check_stream

        def revoke_after_first_block(handler, actor, job_id):
            checks.append(actor.device)
            if len(checks) == 2:
                self.revoke()
            check(handler, actor, job_id)

        with patch.object(api.Handler, 'check_stream', revoke_after_first_block):
            with self.assertRaises(http.client.IncompleteRead) as failure:
                self.request(fixtures.URL + '/outputs/0', token=USER)
        self.assertEqual(failure.exception.partial, data[:store.PART])
        self.assertEqual(len(checks), 2)
        self.request(fixtures.URL + '/outputs/0', token=USER, status=401)

    def test_two_clients_have_independent_namespaces_even_for_identical_ids(self):
        self.invite()
        self.admin(grant(SECOND))
        data = fixtures.png()
        key = store.digest(data)
        self.upload(data, token=USER)
        edit = dict(fixtures.CREATE, mode='edit', references=[key], prompt='test only')
        self.put(edit, token=USER)
        for other in [OWNER, SECOND]:
            self.request(token=other, status=404)
            self.request(fixtures.URL + '/cancel', 'POST', token=other, status=404)
            self.assertEqual(self.request('/v1/uploads/' + key, token=other)['offset'], 0)
            self.put(edit, token=other, status=409)
        with worker.dispatcher(self.root):
            for _ in range(30):
                worker.step(self.root, self.image)
                if self.request(token=USER)['status'] == 'succeeded':
                    break
                time.sleep(.05)
        output = fixtures.URL + '/outputs/0'
        self.assertEqual(self.request(output, token=USER, status=206, headers={'Range': 'bytes=5-'})[0],
                         self.expected[5:])
        for other in [OWNER, SECOND]:
            self.request(output, token=other, status=404)
            self.put(token=other)
            self.request(output, token=other, status=404)
            self.assertEqual(self.request(token=other)['status'], 'queued')
        self.assertEqual(self.request(token=USER)['status'], 'succeeded')
        self.assertEqual(self.request(CAPS, token=USER)['queued'], 0)
        self.assertEqual(self.request(CAPS, token=SECOND)['usage'], dict(daily=1, active=1, storageMiB=0))
        self.admin(update(models=[store.VEDA_MODEL]))
        self.request(output, token=USER, status=403)
        info = self.request(CAPS, token=USER)
        self.assertEqual(info['models'], [store.VEDA_MODEL])
        self.assertEqual(info['vedaMemoryGiB'], 64)

    def test_model_revocation_closes_all_job_routes_and_blocks_dispatch(self):
        self.invite()
        self.put(VIDEO, path=VIDEO_URL, token=USER, status=403)
        self.put(token=USER)
        self.admin(update(models=[store.MUSIC_MODEL]))
        self.request(token=USER, status=403)
        self.request(fixtures.URL + '/outputs/0', token=USER, status=403)
        self.request(fixtures.URL + '/cancel', 'POST', token=USER, status=403)
        self.request('/v1/uploads/' + 'a' * 64, token=USER, status=403)
        self.upload(fixtures.png(), token=USER, status=403)
        self.put(token=USER, status=403)
        self.assertIsNone(worker.claim(self.root)[0])
        self.admin(update(revision=2))
        self.assertEqual(self.request(token=USER)['status'], 'cancelled')

    def test_quota_counts_candidates_across_devices_and_duplicate_admission_is_free(self):
        self.invite(quota=dict(QUOTA, daily=4))
        self.add_device()
        data = fixtures.png()
        self.upload(data, token=USER)
        spec = dict(fixtures.CREATE, mode='edit', references=[store.digest(data)], count=4)
        with ThreadPoolExecutor(4) as pool:
            receipts = list(pool.map(lambda key: self.put(spec, token=key), [USER, DEVICE] * 2))
        self.assertEqual(receipts, [receipts[0]] * 4)
        self.assertEqual(self.request(CAPS, token=DEVICE)['usage'], dict(daily=4, active=1, storageMiB=1))
        self.put(token=USER, status=409)
        self.request(fixtures.URL + '/cancel', 'POST', token=USER)
        self.assertEqual(self.put(token=DEVICE, path=fixtures.URL[:-1] + '2', status=429), dict(error='quota_daily'))
        self.assertEqual(self.request(CAPS, token=USER)['usage']['active'], 0)
        self.assertEqual(self.put(spec, token=USER)['status'], 'cancelled')
        self.assertEqual(self.admin()['members'][0]['usage']['daily'], 4)
        self.put(token=OWNER)

    def test_active_admission_is_atomic_and_failed_inputs_do_not_consume_daily_units(self):
        self.invite(quota=dict(QUOTA, active=1))
        self.put(dict(fixtures.CREATE, mode='edit', references=['3' * 64]), token=USER, status=409)
        self.assertEqual(self.request(CAPS, token=USER)['usage']['daily'], 0)
        self.put(token=USER)
        later = fixtures.URL[:-1] + '3'
        self.assertEqual(self.put(token=USER, path=later, status=429), dict(error='queue_full'))
        self.request(later, token=USER, status=404)
        self.request(fixtures.URL + '/cancel', 'POST', token=USER)
        self.put(token=USER, path=later)
        self.assertEqual(self.request(CAPS, token=USER)['usage'], dict(daily=2, active=1, storageMiB=0))

    def test_storage_and_rate_reserved_across_devices_and_renewal(self):
        now = int(time.time())
        self.invite(quota=dict(QUOTA, uploadMiBPerMinute=1))
        self.add_device()
        piece = b'a' * store.PART

        def upload(key, token, status=200):
            return self.request('/v1/uploads/' + key * 64 + '/parts/0', 'PUT', piece, token=token,
                                headers={'X-Total-Bytes': str(store.MAX_FRAME),
                                         'X-Part-Sha256': store.digest(piece)}, status=status)

        with patch('access.time.time', return_value=now):
            self.assertEqual(upload('1', USER), upload('1', DEVICE))
            self.assertEqual(self.request(CAPS, token=USER)['usage']['storageMiB'], 30)
            self.assertEqual(upload('2', DEVICE, 429), dict(error='upload_limit'))
            self.assertEqual(self.upload(fixtures.png(), token=DEVICE, status=429), dict(error='upload_rate'))
        with patch('access.time.time', return_value=now + 60):
            self.assertTrue(self.upload(fixtures.png(), token=DEVICE)['complete'])
        self.revoke(revision=2)
        new = dict(device(DEVICE), tokenSha256=store.digest(('f' * 64).encode()), id='f' * 32)
        reply = self.admin(grant(DEVICE, device=new))
        self.assertEqual(reply['members'][0]['usage']['storageMiB'], 31)
        worker.collect(self.root, now + 86401 + 60)
        self.assertEqual(self.admin()['members'][0]['usage']['storageMiB'], 0)

    def test_revocation_during_body_read_wins_and_writes_nothing(self):
        self.invite()
        started, released = threading.Event(), threading.Event()
        read = api.Handler.body

        def hold(handler, limit):
            data = read(handler, limit)
            if handler.command == 'PUT':
                started.set()
                self.assertTrue(released.wait(3))
            return data

        with patch.object(api.Handler, 'body', hold), ThreadPoolExecutor(1) as pool:
            pending = pool.submit(self.put, token=USER, status=401)
            try:
                self.assertTrue(started.wait(3))
                self.revoke()
            finally:
                released.set()
            self.assertEqual(pending.result(), dict(error='unauthorized'))
        with store.database(self.root) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM jobs').fetchone()[0], 0)

    def test_device_revocation_cancels_only_waiting_device_and_member_revoke_leaves_running(self):
        self.invite()
        self.assertEqual(len(self.add_device()['devices']), 2)
        self.put(token=USER)
        later = fixtures.URL[:-1] + '2'
        self.put(path=later, token=DEVICE)
        self.revoke(revision=2, key=USER)
        self.request(token=USER, status=401)
        self.assertEqual(self.request(token=DEVICE)['status'], 'cancelled')
        row, new = worker.claim(self.root)
        self.assertTrue(new)
        self.assertEqual(row['id'], later.split('/')[-1])
        self.revoke(revision=3)
        self.request(later, token=DEVICE, status=401)
        running, new = worker.claim(self.root)
        self.assertFalse(new)
        self.assertEqual(running['seq'], row['seq'])

    def test_grant_expiry_survives_restart_and_new_invitation_cannot_inherit_data_or_reset_daily(self):
        now = int(time.time())
        self.invite(expiresAt=now + 60)
        self.put(token=USER)
        with patch('access.time.time', return_value=now + 61):
            self.request(CAPS, token=USER, status=401)
            self.admin(update(), status=409)
            with worker.dispatcher(self.root):
                self.assertIsNone(worker.claim(self.root)[0])
            self.revoke()
            self.admin(grant(DEVICE, expiresAt=now + 2 * 86400))
            self.request(token=DEVICE, status=404)
            self.assertEqual(self.request(CAPS, token=DEVICE)['usage']['daily'],
                             int(now // 86400 == (now + 61) // 86400))
        with patch('access.time.time', return_value=now + 86400):
            self.assertEqual(self.request(CAPS, token=DEVICE)['usage']['daily'], 0)
        worker.collect(self.root, now + store.RETENTION + 120)
        with store.database(self.root) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM guest_jobs').fetchone()[0], 0)
            self.assertIsNone(db.execute('SELECT login FROM guest_members WHERE id=?', (MEMBER,)).fetchone()[0])
            self.assertEqual(db.execute('SELECT status FROM jobs').fetchone()[0], 'expired')
        self.admin(grant(SECOND, device=device(USER)), status=409)
