"""Private owner administration and independent, CPU-only invitation transactions."""
from concurrent.futures import ThreadPoolExecutor
import time
from unittest.mock import patch

import test_access as p5
import test_api as fixtures
import access
import store


CODE = p5.USER
TOKEN = '0' * 64
EXTRA_TOKEN = '9' * 64
MEMBER = p5.MEMBER
INSTANCE = '2' * 32
MUSIC = dict(model=store.MUSIC_MODEL, prompt='soft', lyrics='', seconds=60, seed=1)


def body(code=CODE, token=TOKEN, **extra):
    return dict(code=code, instanceId=INSTANCE, tokenSha256=store.digest(token.encode())) | extra


def grant(**changes):
    return p5.grant(action='inviteCode', models=list(access.MODELS.values()), **changes)


class InviteCodes(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        self.auth.update(loginSha256=store.digest(p5.LOGINS[p5.OWNER].encode()),
                         tokens={store.digest(p5.OWNER.encode()): 'owner'})
        self.write_auth()

    def admin(self, action=None, status=200):
        result = self.request(p5.ADMIN, 'POST' if action else 'GET', action, status=status,
                              headers={'Tailscale-User-Login': p5.LOGINS[p5.OWNER]})
        if status == 200:
            return result['members']
        return result

    def redeem(self, payload):
        with store.database(self.root, write=True) as db:
            return access.redeem(self.root, db, payload)

    def identity(self, token):
        with store.database(self.root) as db:
            return access.authenticate_public(self.root, db, 'Bearer ' + token)

    def denied(self, code, operation, *args):
        with self.assertRaises(store.Error) as exc:
            operation(*args)
        self.assertEqual(exc.exception.code, code)

    def put_job(self, job_id, spec, token=TOKEN):
        with store.database(self.root, write=True) as db:
            actor = access.authenticate_public(self.root, db, 'Bearer ' + token)
            actor.permit(job_id)
            return store.submit(db, actor.user, job_id, spec, self.root,
                                on_admit=lambda seq, units: access.charge_job(db, actor, seq, units))

    def test_code_exchanges_once_and_never_becomes_a_bearer_secret(self):
        now = int(time.time())
        with patch('access.time.time', return_value=now):
            issued = self.admin(grant(expiresAt=now + 2 * 86400))[0]
        self.assertEqual(issued['channel'], 'funnel')
        self.assertEqual(issued['devices'], [dict(id=p5.device()['id'], label='Mac',
                                                  pending=True, codeExpiresAt=now + 86400)])
        for credential in (CODE, TOKEN, p5.OWNER):
            self.denied('unauthorized', self.identity, credential)
        self.request(p5.CAPS, token=CODE, status=401, headers={'Tailscale-User-Login': p5.LOGINS[CODE]})
        self.assertEqual(self.redeem(body()), dict(instanceId=INSTANCE, userId=MEMBER))
        self.denied('unauthorized', self.redeem, body())
        self.denied('unauthorized', self.redeem, body(token=EXTRA_TOKEN))
        self.denied('unauthorized', self.identity, CODE)
        self.denied('unauthorized', self.identity, EXTRA_TOKEN)
        self.request(p5.CAPS, token=TOKEN, status=401, headers={'Tailscale-User-Login': p5.LOGINS[CODE]})
        actor = self.identity(TOKEN)
        self.assertEqual((actor.role, actor.user, actor.device), ('guest', MEMBER, p5.device()['id']))
        with store.database(self.root) as db:
            self.denied('forbidden', access.members, db, actor)
            self.denied('forbidden', access.manage, db, actor, grant())
            self.assertEqual(db.execute('SELECT token FROM guest_devices').fetchone()[0], 'funnel:' + actor.device)
            hashes = db.execute('SELECT code,token FROM guest_codes').fetchone()
            self.assertEqual(tuple(hashes), (store.digest(CODE.encode()), store.digest(TOKEN.encode())))
        active = self.admin()[0]
        self.assertEqual(active['devices'], [dict(id=actor.device, label='Mac', pending=False, codeExpiresAt=0)])
        self.assertEqual(active['revision'], 2)
        for secret in (CODE, TOKEN, *hashes):
            self.assertNotIn(secret, store.encode([issued, active]))
        store.initialize(self.root)
        with patch('access.time.time', return_value=now + 86401):
            self.assertEqual(self.identity(TOKEN).user, MEMBER)
        with patch('access.time.time', return_value=now + 2 * 86400):
            self.denied('unauthorized', self.identity, TOKEN)

    def test_redemption_is_atomic_across_concurrent_connections(self):
        self.admin(grant())

        def attempt(token):
            try:
                self.redeem(body(token=token))
                return token
            except store.Error as exc:
                self.assertEqual(exc.status, 401)
                return None

        tokens = [f'{i:064x}' for i in range(10)]
        with ThreadPoolExecutor(5) as pool:
            winners = [t for t in pool.map(attempt, tokens) if t]
        self.assertEqual(len(winners), 1)
        self.assertEqual(self.identity(winners[0]).user, MEMBER)
        for other in set(tokens) - set(winners):
            self.denied('unauthorized', self.identity, other)

    def test_malformed_credentials_channel_mixing_and_unbound_owner_fail_closed(self):
        self.admin(grant(confirmed=False), status=403)
        self.admin(grant(device=p5.device(p5.OWNER)), status=409)
        self.admin(p5.grant(p5.SECOND))
        self.denied('unauthorized', self.identity, p5.SECOND)
        self.admin(grant())
        self.admin(dict(action='addDevice', id=MEMBER, device=p5.device(p5.DEVICE),
                        revision=1, confirmed=True), status=409)
        self.admin(dict(action='addCode', id=p5.grant(p5.SECOND)['id'], device=p5.device(p5.DEVICE),
                        revision=1, confirmed=True), status=409)
        for bad in [None, {}, body(unexpected=True), body(code='bad'), body(instanceId='not-an-id'),
                    body(tokenSha256=None), body(code=1), body(tokenSha256='f' * 65)]:
            self.denied('invalid_request', self.redeem, bad)
        for bad in [body(instanceId='3' * 32), body(token=CODE), body(token=p5.OWNER), body(code=p5.SECOND),
                    body(token=p5.SECOND), body(code=TOKEN)]:
            self.denied('unauthorized', self.redeem, bad)
        self.redeem(body())
        self.auth.pop('loginSha256')
        self.write_auth()
        self.denied('unauthorized', self.identity, TOKEN)

    def test_expiry_shortening_never_extends_code_and_revocation_preserves_tombstones(self):
        now = int(time.time())
        issued = self.admin(grant(expiresAt=now + 120))[0]
        self.assertEqual(issued['devices'][0]['codeExpiresAt'], now + 120)
        self.admin(p5.update(expiresAt=now + 60))
        self.admin(p5.update(revision=2, expiresAt=now + 300))
        with patch('access.time.time', return_value=now + 60):
            self.denied('unauthorized', self.redeem, body())
        self.admin(dict(action='revoke', id=MEMBER, revision=3))
        self.denied('unauthorized', self.redeem, body())
        old = dict(p5.device(p5.DEVICE), tokenSha256=store.digest(CODE.encode()))
        self.admin(p5.grant(p5.DEVICE, device=old), status=409)
        self.admin(p5.grant(p5.DEVICE, action='inviteCode', device=old), status=409)
        self.assertEqual(self.admin(), [])

    def test_revoking_one_device_cancels_only_its_queue(self):
        self.admin(grant())
        self.redeem(body())
        add = dict(action='addCode', id=MEMBER, device=p5.device(p5.DEVICE), revision=2, confirmed=True)
        self.admin(add)
        self.denied('unauthorized', self.redeem, body(code=p5.DEVICE))
        self.redeem(body(code=p5.DEVICE, token=EXTRA_TOKEN))
        self.put_job(fixtures.ID, fixtures.CREATE)
        second = fixtures.ID[:-1] + 'b'
        self.put_job(second, fixtures.CREATE, EXTRA_TOKEN)
        revoke = dict(action='revokeDevice', id=MEMBER, revision=4, deviceId=p5.device()['id'])
        member = self.admin(revoke)[0]
        self.assertEqual(member['usage']['daily'], 2)
        self.assertEqual(member['usage']['active'], 1)
        self.denied('unauthorized', self.identity, TOKEN)
        self.assertEqual(self.identity(EXTRA_TOKEN).user, MEMBER)
        with store.database(self.root) as db:
            self.assertEqual(store.job_row(db, MEMBER, fixtures.ID)['status'], 'cancelled')
            self.assertEqual(store.job_row(db, MEMBER, second)['status'], 'queued')
        self.admin(dict(action='revoke', id=MEMBER, revision=5))
        self.denied('unauthorized', self.identity, EXTRA_TOKEN)

    def test_duration_and_daily_video_caps_survive_retry_and_reinvitation(self):
        now = int(time.time()) // 86400 * 86400 + 100
        video = p5.VIDEO_URL.rsplit('/', 1)[-1]
        music = 'music_' + 'b' * 32
        with patch('access.time.time', return_value=now):
            self.admin(grant())
            self.redeem(body())
            self.denied('duration_limit', self.put_job, video, dict(p5.VIDEO, seconds=5))
            self.denied('duration_limit', self.put_job, music, dict(MUSIC, seconds=61))
            self.assertEqual(self.admin()[0]['usage']['daily'], 0)
            self.assertEqual(self.put_job(music, MUSIC)['seconds'], 60)
            self.assertEqual(self.put_job(video, p5.VIDEO), self.put_job(video, p5.VIDEO))
            self.assertEqual(self.admin()[0]['usage']['daily'], 2)
            self.denied('quota_video_daily', self.put_job, video[:-1] + '2', p5.VIDEO)
            self.admin(dict(action='revoke', id=MEMBER, revision=2))
            self.admin(grant(id='guest_' + 'a' * 32, device=p5.device(p5.DEVICE), expiresAt=now + 2 * 86400))
            self.redeem(body(code=p5.DEVICE, token=EXTRA_TOKEN))
            self.denied('quota_video_daily', self.put_job, video, p5.VIDEO, EXTRA_TOKEN)
            self.assertEqual(self.admin()[0]['usage']['daily'], 2)
        with patch('access.time.time', return_value=now + 86400):
            self.assertEqual(self.put_job(video, p5.VIDEO, EXTRA_TOKEN)['status'], 'queued')
