"""Private batch creation and public beta use on two temporary loopback listeners."""
import threading
import time
from unittest.mock import patch

import test_access as p5
import test_api as fixtures
import test_gateway as public
import test_invite_codes as p6
import gateway
import store


QUOTA = dict(daily=None, active=1, storageMiB=256, uploadMiBPerMinute=60)
MODELS = [store.MODEL, store.VEDA_MODEL, store.MUSIC_MODEL]
MUSIC_URL = '/v1/jobs/music_' + '6' * 32


def code(i):
    return f'{i + 1000:064x}'


def batch(count=2, start=1):
    items = [dict(id=f'guest_{i:032x}', deviceId=f'{i + 100:032x}', codeSha256=store.digest(code(i).encode()))
             for i in range(start, start + count)]
    return dict(action='batchCodes', batchId='abcdef12' * 4, items=items, expiresAt=int(time.time()) + 3 * 86400)


class BatchCodes(fixtures.Fixture):
    admin = p6.InviteCodes.admin
    guest = public.GatewayTests.guest

    def setUp(self):
        super().setUp()
        self.auth.update(loginSha256=store.digest(p5.LOGINS[p5.OWNER].encode()),
                         tokens={store.digest(p5.OWNER.encode()): 'owner'})
        self.write_auth()
        self.public = gateway.Gateway(self.root, 0)
        thread = threading.Thread(target=self.public.serve_forever, kwargs=dict(poll_interval=.01), daemon=True)
        thread.start()
        self.addCleanup(self.public.server_close)
        self.addCleanup(self.public.shutdown)

    def activate(self, invitation, token=p6.TOKEN, status=200):
        return self.guest(public.ACTIVATE, 'POST', p6.body(invitation, token), token=None, status=status)

    def test_batch_requires_private_owner_and_exact_fields(self):
        request = batch()
        self.guest(p5.ADMIN, 'POST', request, token=p5.OWNER, status=404)
        self.admin(p5.grant())
        self.request(p5.ADMIN, 'POST', request, token=p5.USER, status=403,
                     headers={'Tailscale-User-Login': p5.LOGINS[p5.USER]})
        for change in [dict(items=[]), dict(items=None), dict(items=[None]), dict(items=batch(25)['items']),
                       dict(expiresAt=True), dict(expiresAt=int(time.time())),
                       dict(expiresAt=int(time.time()) + 367 * 86400), dict(batchId='bad'),
                       dict(confirmed=True), dict(quota=QUOTA), dict(models=MODELS), dict(beta=True)]:
            self.admin(request | change, status=400)
        first, last = request['items']
        for change in [dict(id='owner'), dict(deviceId=None), dict(codeSha256='bad'),
                       dict(loginSha256='0' * 64), dict(code=code(2)), dict(label='guest')]:
            self.admin(dict(request, items=[first, last | change]), status=400)
        self.assertEqual(len(self.admin()), 1)

    def test_late_conflicts_roll_back_every_row_and_existing_members_share_the_slot_limit(self):
        request = batch(24)
        first, *_, last = request['items']
        for key in first:
            self.admin(dict(request, items=[first, last | {key: first[key]}]), status=409)
        self.admin(dict(request, items=[first, dict(last, codeSha256=store.digest(p5.OWNER.encode()))]), status=409)
        self.assertEqual(self.admin(), [])
        self.activate(code(1), status=401)
        existing = self.admin(p6.grant())[0]
        self.admin(request, status=409)
        self.assertEqual(self.admin(), [existing])
        self.admin(dict(action='revoke', id=existing['id'], revision=1))
        members = self.admin(request)
        self.assertEqual(len(members), 24)
        self.admin(batch(1, start=25), status=409)
        self.admin(p5.grant(p5.SECOND), status=409)
        self.assertEqual(self.admin(), members)
        for i, (member, item) in enumerate(zip(members, request['items']), 1):
            self.assertEqual(member, dict(id=item['id'], label=f'内测 abcdef12-{i:02d}', revision=1, beta=True,
                             channel='funnel', models=MODELS, expiresAt=request['expiresAt'], quota=QUOTA,
                             usage=dict(daily=0, active=0, storageMiB=0),
                             devices=[dict(id=item['deviceId'], label='设备 1', pending=True,
                                           codeExpiresAt=request['expiresAt'])]))

    def test_code_stays_single_use_beyond_one_day_and_devices_are_isolated(self):
        request = batch(3)
        members = self.admin(request)
        expires = request['expiresAt']
        store.initialize(self.root)
        with patch('access.time.time', return_value=expires - 1):
            self.guest(p5.CAPS, token=code(1), status=401)
            self.assertEqual(self.activate(code(1))['userId'], members[0]['id'])
            self.activate(code(1), p6.EXTRA_TOKEN, status=401)
            self.activate(code(2), p6.EXTRA_TOKEN)
            self.request(p5.CAPS, token=p6.TOKEN, status=401)
            self.guest(p5.ADMIN, 'POST', batch(), status=404)
            caps = self.guest(p5.CAPS)
            self.assertTrue(caps['beta'])
            self.assertEqual((caps['role'], caps['models'], caps['quota']), ('guest', MODELS, QUOTA))
            self.guest(fixtures.URL, 'PUT', fixtures.CREATE, status=202)
            self.guest(fixtures.URL, token=p6.EXTRA_TOKEN, status=404)
            self.assertEqual(self.guest(p5.VIDEO_URL, 'PUT', p5.VIDEO, status=429), dict(error='queue_full'))
            self.guest(fixtures.URL, 'PUT', fixtures.CREATE, token=p6.EXTRA_TOKEN, status=202)
            self.admin(dict(action='revoke', id=members[0]['id'], revision=2))
            self.guest(p5.CAPS, status=401)
            self.assertEqual(self.guest(fixtures.URL, token=p6.EXTRA_TOKEN)['status'], 'queued')
        with patch('access.time.time', return_value=expires):
            self.guest(p5.CAPS, token=p6.EXTRA_TOKEN, status=401)
            self.activate(code(3), p5.DEVICE, status=401)

    def test_normal_durations_and_multiple_videos_still_record_usage(self):
        self.admin(batch(1))
        self.activate(code(1))
        with patch('access.time.time', return_value=int(time.time())):
            for url, spec, low, high in [(p5.VIDEO_URL, p5.VIDEO, 4, 15), (MUSIC_URL, p6.MUSIC, 10, 600)]:
                for seconds in [low - 1, high + 1]:
                    self.guest(url, 'PUT', dict(spec, seconds=seconds), status=400)
                for i, seconds in enumerate([low, high]):
                    job = url[:-1] + str(i)
                    payload = dict(spec, seconds=seconds)
                    receipt = self.guest(job, 'PUT', payload, status=202)
                    self.assertEqual(receipt['seconds'], seconds)
                    self.assertEqual(self.guest(job, 'PUT', payload, status=202), receipt)
                    self.guest(job + '/cancel', 'POST')
            self.assertEqual(self.guest(p5.CAPS)['usage'], dict(daily=4, active=0, storageMiB=0))

    def test_pending_code_updates_and_new_devices_follow_the_beta_grant(self):
        request = batch(1)
        member = self.admin(request)[0]['id']
        expires = request['expiresAt'] + 86400
        update = p5.update(id=member, models=[store.VEDA_MODEL], quota=dict(QUOTA, daily=1), expiresAt=expires)
        self.admin(dict(update, quota=dict(QUOTA, daily=0)), status=400)
        self.admin(dict(update, quota=dict(QUOTA, active=None)), status=400)
        changed = self.admin(update)[0]
        self.assertTrue(changed['beta'])
        self.assertEqual(changed['devices'][0]['codeExpiresAt'], expires)
        add = dict(action='addCode', id=member, device=p5.device(p5.DEVICE), revision=2, confirmed=True)
        self.admin(dict(add, action='addDevice'), status=409)
        self.assertEqual(self.admin(add)[0]['devices'][1]['codeExpiresAt'], expires)
        with patch('access.time.time', return_value=expires - 100):
            self.activate(code(1))
            self.activate(p5.DEVICE, p6.EXTRA_TOKEN)
            self.guest(fixtures.URL, 'PUT', fixtures.CREATE, status=403)
            self.guest(p5.VIDEO_URL, 'PUT', dict(p5.VIDEO, seconds=15), status=202)
            self.guest(p5.VIDEO_URL + '/cancel', 'POST')
            video = p5.VIDEO_URL[:-1] + '2'
            self.assertEqual(self.guest(video, 'PUT', p5.VIDEO, token=p6.EXTRA_TOKEN, status=429),
                             dict(error='quota_daily'))
            changed = self.admin(dict(update, revision=5, quota=QUOTA))[0]
            self.assertTrue(changed['beta'])
            self.assertEqual(changed['quota'], QUOTA)
            self.guest(video, 'PUT', p5.VIDEO, token=p6.EXTRA_TOKEN, status=202)
            self.assertEqual(self.guest(p5.CAPS)['usage']['daily'], 2)

    def test_storage_and_upload_rate_remain_per_member(self):
        first, second = self.admin(batch())
        self.activate(code(1))
        self.activate(code(2), p6.EXTRA_TOKEN)
        now = int(time.time())
        # Seed prior reservations without allocating real upload blobs.
        with store.database(self.root, write=True) as db:
            db.execute('INSERT INTO uploads VALUES(?,?,?,?,?)', (first['id'], '0' * 64, 256 * store.PART, 0, now))
            db.execute('INSERT INTO guest_rates SELECT login,?,? FROM guest_members WHERE id=?',
                       (now // 60, 60 * store.PART, second['id']))
        data = fixtures.png()
        digest = store.digest(data)
        path = '/v1/uploads/' + digest + '/parts/0'
        headers = {'X-Part-Sha256': digest, 'X-Total-Bytes': str(len(data))}
        with patch('access.time.time', return_value=now):
            self.assertEqual(self.guest(path, 'PUT', data, headers=headers, status=429), dict(error='upload_limit'))
            self.assertEqual(self.guest(path, 'PUT', data, headers=headers, status=429, token=p6.EXTRA_TOKEN),
                             dict(error='upload_rate'))
        with patch('access.time.time', return_value=now + 60):
            self.assertTrue(self.guest(path, 'PUT', data, headers=headers, token=p6.EXTRA_TOKEN)['complete'])

    def test_ordinary_grants_cannot_acquire_beta_privileges(self):
        self.admin(p5.grant(quota=QUOTA), status=400)
        self.admin(p6.grant(quota=QUOTA), status=400)
        self.admin(p6.grant(loginSha256='beta:' + p5.MEMBER), status=400)
        self.admin(p6.grant(beta=True), status=400)
        member = self.admin(p6.grant(label='内测 abcdef12-01'))[0]
        self.assertNotIn('beta', member)
        self.admin(p5.update(quota=QUOTA), status=400)
        self.guest(public.ACTIVATE, 'POST', p6.body(beta=True), token=None, status=400)
        self.activate(p6.CODE)
        self.assertNotIn('beta', self.guest(p5.CAPS))
        self.assertEqual(self.guest(p5.VIDEO_URL, 'PUT', dict(p5.VIDEO, seconds=5), status=429),
                         dict(error='duration_limit'))
