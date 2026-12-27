"""Private Serve grants and independent Funnel invitations. Mutations use the queue's write transaction."""
from dataclasses import dataclass
import hmac
import json
import re
import sqlite3
import time

from store import Error, MODEL, MUSIC_MODEL, PART, SHA, VEDA_MODEL, cancel, digest, encode, require

MODELS = {'h3-image-': MODEL, 'veda_': VEDA_MODEL, 'music_': MUSIC_MODEL}
QUOTAS = {'daily': (1, 1000), 'active': (1, 16), 'storageMiB': (32, 2048), 'uploadMiBPerMinute': (1, 1024)}
MAX_MEMBERS = 24
BETA_QUOTA = dict(daily=None, active=1, storageMiB=256, uploadMiBPerMinute=60)
ACTIONS = {
    'invite': {'label', 'loginSha256', 'models', 'expiresAt', 'quota', 'device', 'confirmed'},
    'update': {'revision', 'models', 'expiresAt', 'quota', 'confirmed'},
    'addDevice': {'revision', 'device', 'confirmed'},
    'revokeDevice': {'revision', 'deviceId'},
    'revoke': {'revision'},
}
ACTIONS['inviteCode'] = ACTIONS['invite']
ACTIONS['addCode'] = ACTIONS['addDevice']
IDENTIFIER = r'[0-9a-f]{32}'
CODE_TTL = 24 * 3600


def match(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def pairing(root):
    path = root / 'auth.json'
    require(not path.is_symlink() and path.is_file() and path.stat().st_mode & 0o077 == 0, 503, 'auth_unavailable')
    auth = json.loads(path.read_bytes())
    require(match(IDENTIFIER, auth['instanceId']) and isinstance(auth['tokens'], dict) and
            ('loginSha256' not in auth or match(SHA, auth['loginSha256'])) and
            all(match(SHA, key) for key in auth['tokens']), 503, 'auth_unavailable')
    return auth


def bound(auth):
    # Only the provisioner's single, login-bound owner token has administrative authority.
    return list(auth['tokens'].values()) == ['owner'] and match(SHA, auth.get('loginSha256'))


@dataclass(frozen=True, repr=False)
class Principal:
    instance: str
    user: str
    role: str
    token: str
    guest: sqlite3.Row | None = None
    device: str | None = None
    funnel: bool = False

    @property
    def models(self):
        return list(MODELS.values()) if self.guest is None else json.loads(self.guest['models'])

    def permit(self, job_id=None, *, upload=False):
        if upload:
            allowed = MODEL in self.models or VEDA_MODEL in self.models
        else:
            allowed = MODELS[job_id[:-32]] in self.models
        require(allowed, 403, 'model_not_allowed')


def bearer(header):
    require(match('Bearer ' + SHA, header), 401, 'unauthorized')
    return digest(header[7:].encode('ascii'))


def authenticate(root, db, header, login):
    key = bearer(header)
    auth = pairing(root)
    identity = (login or '').strip().lower()
    account = digest(identity.encode()) if identity else ''
    for stored, user in auth['tokens'].items():
        if hmac.compare_digest(key, stored):
            require(match('[A-Za-z0-9_-]{1,64}', user) and not user.startswith('guest_'), 503, 'auth_unavailable')
            if 'loginSha256' in auth:
                require(identity and hmac.compare_digest(account, auth['loginSha256']), 403, 'forbidden')
            return Principal(auth['instanceId'], user, 'owner' if bound(auth) else 'legacy', key)
    require(bound(auth), 401, 'unauthorized')
    guest = db.execute("""SELECT m.*,d.id AS device FROM guest_devices d JOIN guest_members m ON m.id=d.member
                          WHERE d.token=? AND d.revoked IS NULL AND m.revoked IS NULL AND m.instance=?
                          AND m.expires>? AND NOT EXISTS (SELECT 1 FROM guest_codes WHERE device=d.id)""",
                       (key, auth['instanceId'], int(time.time()))).fetchone()
    require(guest, 401, 'unauthorized')
    require(identity and hmac.compare_digest(account, guest['login']), 403, 'forbidden')
    return Principal(auth['instanceId'], guest['id'], 'guest', key, guest, guest['device'])


def authenticate_public(root, db, header):
    """Only the independent public listener may use this path. Ignore all identity headers."""
    key = bearer(header)
    auth = pairing(root)
    require(bound(auth) and key not in auth['tokens'], 401, 'unauthorized')
    guest = db.execute("""SELECT m.*,d.id AS device FROM guest_codes c JOIN guest_devices d ON d.id=c.device
                          JOIN guest_members m ON m.id=d.member WHERE c.token=? AND c.redeemed IS NOT NULL
                          AND d.token='funnel:'||d.id AND d.revoked IS NULL AND m.revoked IS NULL
                          AND m.instance=? AND m.expires>?""",
                       (key, auth['instanceId'], int(time.time()))).fetchone()
    require(guest, 401, 'unauthorized')
    return Principal(auth['instanceId'], guest['id'], 'guest', key, guest, guest['device'], funnel=True)


def unused(db, key):
    # Keep old codes and credential hashes reserved, including after revocation.
    return not db.execute("""SELECT 1 FROM guest_devices WHERE token=?
                             UNION ALL SELECT 1 FROM guest_codes WHERE token=? OR code=? LIMIT 1""",
                          (key, key, key)).fetchone()


def redeem(root, db, body):
    """Exchange a single-use code for a client-generated credential, atomically."""
    require(isinstance(body, dict) and set(body) == {'code', 'tokenSha256', 'instanceId'} and
            match(SHA, body['code']) and match(SHA, body['tokenSha256']) and match(IDENTIFIER, body['instanceId']))
    auth, now = pairing(root), int(time.time())
    code, key = digest(body['code'].encode('ascii')), body['tokenSha256']
    require(bound(auth) and auth['instanceId'] == body['instanceId'] and code not in auth['tokens'] and
            key not in auth['tokens'], 401, 'unauthorized')
    row = db.execute("""SELECT d.id,d.member FROM guest_codes c JOIN guest_devices d ON d.id=c.device
                        JOIN guest_members m ON m.id=d.member WHERE c.code=? AND c.redeemed IS NULL
                        AND c.expires>? AND d.token='funnel:'||d.id AND d.revoked IS NULL
                        AND m.instance=? AND m.expires>? AND m.revoked IS NULL""",
                     (code, now, auth['instanceId'], now)).fetchone()
    require(row and unused(db, key), 401, 'unauthorized')
    require(db.execute("""UPDATE guest_codes SET token=?,redeemed=?
                          WHERE device=? AND redeemed IS NULL""", (key, now, row['id'])).rowcount,
            401, 'unauthorized')
    db.execute('UPDATE guest_members SET revision=revision+1 WHERE id=?', (row['member'],))
    return dict(instanceId=auth['instanceId'], userId=row['member'])


def storage(db, login):
    return db.execute("""SELECT coalesce(sum(u.total),0), count(*) FROM uploads u JOIN guest_members m
                         ON u.owner=m.id WHERE m.login=?""", (login,)).fetchone()


def usage(db, login, now):
    # The login carries usage across devices and re-invitations. Content is
    # always scoped to one guest ID and never inherited by a new invitation.
    daily = db.execute("""SELECT coalesce(sum(g.units),0) FROM guest_jobs g JOIN jobs j ON g.seq=j.seq
                          JOIN guest_members m ON m.id=j.owner WHERE m.login=? AND g.day=?""",
                       (login, now // 86400)).fetchone()[0]
    active = db.execute("""SELECT count(*) FROM jobs j JOIN guest_members m ON m.id=j.owner
                           WHERE m.login=? AND j.status IN ('queued','running')""", (login,)).fetchone()[0]
    total, _ = storage(db, login)
    return dict(daily=daily, active=active, storageMiB=(total + PART - 1) // PART)


def beta_login(member):
    # A separate usage bucket per invitation, outside the SHA-256 namespace of
    # ordinary grants. Changing a label, device or quota cannot change the tier.
    return 'beta:' + member


def is_beta(guest):
    return guest['login'] == beta_login(guest['id'])


def limits(db, guest, now):
    result = dict(expiresAt=guest['expires'], quota=json.loads(guest['quota']), usage=usage(db, guest['login'], now))
    if is_beta(guest):
        result['beta'] = True
    return result


def members(db, owner):
    require(owner.role == 'owner', 403, 'forbidden')
    now, result = int(time.time()), []
    for row in db.execute("SELECT * FROM guest_members WHERE revoked IS NULL AND instance=? ORDER BY rowid",
                          (owner.instance,)):
        devices = db.execute("""SELECT d.id,d.label,c.expires,c.redeemed FROM guest_devices d
                                LEFT JOIN guest_codes c ON c.device=d.id WHERE d.member=? AND d.revoked IS NULL
                                ORDER BY d.rowid""", (row['id'],))
        member = dict(id=row['id'], label=row['label'], models=json.loads(row['models']),
                      devices=[], revision=row['revision'], **limits(db, row, now))
        for d in devices:
            item = dict(id=d['id'], label=d['label'])
            if d['expires'] is not None:
                member['channel'] = 'funnel'
                pending = d['redeemed'] is None
                item.update(pending=pending, codeExpiresAt=d['expires'] if pending else 0)
            member['devices'].append(item)
        result.append(member)
    return dict(members=result)


def label(value):
    require(isinstance(value, str) and value.isprintable() and 1 <= len(value.strip()) <= 40)
    return value.strip()


def no_conflict(ok):
    require(ok, 409, 'access_conflict')


def add_device(db, member, device, owner, *, code_expires=None):
    require(isinstance(device, dict) and set(device) == {'id', 'label', 'tokenSha256'} and
            match(IDENTIFIER, device['id']) and match(SHA, device['tokenSha256']))
    key = device['tokenSha256']
    no_conflict(not hmac.compare_digest(owner.token, key) and unused(db, key))
    count = db.execute('SELECT count(*) FROM guest_devices WHERE member=? AND revoked IS NULL', (member,)).fetchone()[0]
    no_conflict(count < 8)
    marker = 'funnel:' + device['id'] if code_expires is not None else key
    db.execute("INSERT INTO guest_devices VALUES(?,?,?,?,NULL)",
               (device['id'], member, label(device['label']), marker))
    if code_expires is not None:
        db.execute("INSERT INTO guest_codes(device,code,expires) VALUES(?,?,?)",
                   (device['id'], key, code_expires))


def policy(body, now, *, beta=False):
    models, quota, expires = body['models'], body['quota'], body['expiresAt']
    require(isinstance(models, list) and 1 <= len(models) <= len(MODELS) and
            all(item in MODELS.values() for item in models) and len(models) == len(set(models)))
    require(isinstance(quota, dict) and set(quota) == set(QUOTAS))
    for key, (low, high) in QUOTAS.items():
        if beta and key == 'daily' and quota[key] is None:
            continue
        require(type(quota[key]) is int and low <= quota[key] <= high)
    require(type(expires) is int and now < expires <= now + 366 * 86400)
    return encode(models), encode(quota), expires


def check_capacity(db, count):
    used = db.execute('SELECT count(*) FROM guest_members WHERE revoked IS NULL').fetchone()[0]
    no_conflict(used + count <= MAX_MEMBERS)


def create_member(db, owner, member, login, name, settings, device, code_expires):
    # A migrated database may predate the reserved guest_ namespace.
    no_conflict(not db.execute("""SELECT 1 FROM jobs WHERE owner=?
                                  UNION ALL SELECT 1 FROM uploads WHERE owner=? LIMIT 1""",
                               (member, member)).fetchone())
    db.execute("""INSERT INTO guest_members VALUES(?,?,?,?,?,?,?,1,NULL)""",
               (member, owner.instance, login, label(name), *settings))
    add_device(db, member, device, owner, code_expires=code_expires)


def batch_codes(db, owner, body, now):
    """Issue all independent grants inside the owner's single write transaction."""
    require(set(body) == {'action', 'batchId', 'items', 'expiresAt'})
    batch, items, expires = body['batchId'], body['items'], body['expiresAt']
    require(match(IDENTIFIER, batch) and isinstance(items, list) and 1 <= len(items) <= MAX_MEMBERS)
    settings = policy(dict(models=list(MODELS.values()), quota=BETA_QUOTA, expiresAt=expires), now, beta=True)
    check_capacity(db, len(items))
    for index, item in enumerate(items, 1):
        require(isinstance(item, dict) and set(item) == {'id', 'deviceId', 'codeSha256'} and
                match('guest_' + IDENTIFIER, item['id']))
        member = item['id']
        device = dict(id=item['deviceId'], label='设备 1', tokenSha256=item['codeSha256'])
        create_member(db, owner, member, beta_login(member), f'内测 {batch[:8]}-{index:02d}', settings, device, expires)


def manage(db, owner, body):
    require(owner.role == 'owner', 403, 'forbidden')
    require(isinstance(body, dict) and isinstance(body.get('action'), str))
    action, member, now = body['action'], body.get('id'), int(time.time())
    try:
        if action == 'batchCodes':
            return batch_codes(db, owner, body, now)
        require(action in ACTIONS and match('guest_' + IDENTIFIER, member))
        if 'confirmed' in ACTIONS[action]:
            require(body.get('confirmed') is True, 403, 'forbidden')
        require(set(body) == {'action', 'id'} | ACTIONS[action])
        if action in ('invite', 'inviteCode'):
            require(match(SHA, body['loginSha256']))
            check_capacity(db, 1)
            settings = policy(body, now)
            expiry = min(now + CODE_TTL, body['expiresAt']) if action == 'inviteCode' else None
            return create_member(db, owner, member, body['loginSha256'], body['label'], settings, body['device'], expiry)
        revision = body['revision']
        require(type(revision) is int and 1 <= revision <= 2147483647)
        row = db.execute("""SELECT * FROM guest_members WHERE id=? AND instance=? AND revision=?
                            AND revoked IS NULL""", (member, owner.instance, revision)).fetchone()
        no_conflict(row)
        if action == 'update':
            no_conflict(row['expires'] > now)
            beta = is_beta(row)
            db.execute('UPDATE guest_members SET models=?,quota=?,expires=? WHERE id=?',
                       (*policy(body, now, beta=beta), member))
            # Pending beta codes follow the grant. Ordinary codes can only be shortened.
            db.execute("""UPDATE guest_codes SET expires=? WHERE redeemed IS NULL AND (? OR expires>?)
                          AND device IN (SELECT id FROM guest_devices WHERE member=?)""",
                       (body['expiresAt'], beta, body['expiresAt'], member))
        elif action in ('addDevice', 'addCode'):
            no_conflict(row['expires'] > now)
            public = action == 'addCode'
            # Do not let a stale client add private credentials to a public account, or vice versa.
            channels = db.execute("""SELECT DISTINCT c.device IS NOT NULL FROM guest_devices d
                                     LEFT JOIN guest_codes c ON c.device=d.id WHERE d.member=?""", (member,))
            no_conflict([entry[0] for entry in channels] == [public])
            expiry = row['expires'] if public else None
            if public and not is_beta(row):
                expiry = min(now + CODE_TTL, expiry)
            add_device(db, member, body['device'], owner, code_expires=expiry)
        else:
            if action == 'revokeDevice':
                require(match(IDENTIFIER, body['deviceId']))
                no_conflict(db.execute("""UPDATE guest_devices SET revoked=?,label='' WHERE id=? AND member=?
                                      AND revoked IS NULL""", (now, body['deviceId'], member)).rowcount)
            else:
                db.execute("""UPDATE guest_devices SET revoked=?,label='' WHERE member=? AND revoked IS NULL""",
                           (now, member))
            if not db.execute('SELECT 1 FROM guest_devices WHERE member=? AND revoked IS NULL', (member,)).fetchone():
                db.execute("UPDATE guest_members SET revoked=?,label='',models='[]',quota='{}' WHERE id=?",
                           (now, member))
        db.execute('UPDATE guest_members SET revision=revision+1 WHERE id=?', (member,))
        # Cancel queued work in this transaction before a dispatcher can claim it.
        for queued in db.execute("SELECT * FROM jobs WHERE owner=? AND status='queued'", (member,)).fetchall():
            if not eligible(db, queued, owner.instance, now):
                cancel(db, member, queued['id'])
    except sqlite3.IntegrityError as exc:
        # A previously used ID, token or active login conflicts with the grant.
        raise Error(409, 'access_conflict') from exc


def eligible(db, job, instance, now):
    row = db.execute("""SELECT m.models FROM guest_jobs g JOIN guest_devices d ON d.id=g.device
                        JOIN guest_members m ON m.id=d.member WHERE g.seq=? AND m.id=? AND m.instance=?
                        AND m.revoked IS NULL AND d.revoked IS NULL AND m.expires>?""",
                     (job['seq'], job['owner'], instance, now)).fetchone()
    return bool(row and MODELS[job['id'][:-32]] in json.loads(row['models']))


def can_dispatch(root, db, job):
    if not job['owner'].startswith('guest_'):
        return True
    auth = pairing(root)
    return bound(auth) and eligible(db, job, auth['instanceId'], int(time.time()))


def charge_job(db, principal, seq, weight):
    """Called once after validating a *new* job, in the admission transaction."""
    guest, now = principal.guest, int(time.time())
    if guest is None:
        return
    require(guest['expires'] > now, 401, 'unauthorized')
    quota = json.loads(guest['quota'])
    used = usage(db, guest['login'], now)
    # The new job is in the active count already; daily units aren't recorded yet.
    require(used['active'] <= quota['active'], 429, 'queue_full')
    beta = principal.funnel and is_beta(guest)
    if quota['daily'] is None:
        require(beta, 403, 'forbidden')
    else:
        require(used['daily'] + weight <= quota['daily'], 429, 'quota_daily')
    if principal.funnel and not beta:
        job = db.execute("SELECT id,receipt FROM jobs WHERE seq=? AND owner=?", (seq, principal.user)).fetchone()
        kind = job['id'][:-32]
        if kind in ('veda_', 'music_'):
            require(json.loads(job['receipt'])['seconds'] <= (4 if kind == 'veda_' else 60),
                    429, 'duration_limit')
        if kind == 'veda_':
            prior = db.execute("""SELECT 1 FROM guest_jobs g JOIN jobs j ON g.seq=j.seq
                                  JOIN guest_members m ON m.id=j.owner
                                  WHERE m.login=? AND g.day=? AND j.id GLOB 'veda_*' LIMIT 1""",
                               (guest['login'], now // 86400)).fetchone()
            require(not prior, 429, 'quota_video_daily')
    db.execute('INSERT INTO guest_jobs VALUES(?,?,?,?)', (seq, principal.device, now // 86400, weight))


def charge_upload(db, principal, key, index, total, size):
    """Reserve the declared file size once and rate-limit each accepted new part."""
    guest = principal.guest
    if guest is None:
        return
    login, quota = guest['login'], json.loads(guest['quota'])
    row = db.execute('SELECT received FROM uploads WHERE owner=? AND digest=?', (principal.user, key)).fetchone()
    if not row:
        used, count = storage(db, login)
        require(count < 256 and used + total <= quota['storageMiB'] * PART, 429, 'upload_limit')
    elif index * PART < row['received']:
        # An acknowledgement may have been lost. The caller still verifies the
        # existing part byte for byte before reporting the original offset.
        return
    minute = int(time.time()) // 60
    previous = db.execute('SELECT bytes FROM guest_rates WHERE login=? AND minute=?', (login, minute)).fetchone()
    current = size + (previous[0] if previous else 0)
    require(current <= quota['uploadMiBPerMinute'] * PART, 429, 'upload_rate')
    db.execute('INSERT OR REPLACE INTO guest_rates VALUES(?,?,?)', (login, minute, current))
