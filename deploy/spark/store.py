"""Durable media jobs shared by the loopback API and the sole Spark dispatcher."""
from contextlib import contextmanager
import hashlib
import json
from math import gcd
import os
from pathlib import Path
import re
import shutil
import sqlite3
import struct
import time
import uuid
import zlib

MODEL = 'minimax-h3-image'
H3_INPUTS = {
    '1536x2048': (768, 1024), '2048x2048': (1024, 1024), '2048x1536': (1024, 768),
    '1152x2048': (576, 1024), '2048x1152': (1024, 576),
    '1024x1024': (1024, 1024), '960x1280': (768, 1024), '1280x960': (1024, 768),
    '864x1536': (720, 1280), '1536x864': (1024, 576),
}
H3_SIZES = tuple(H3_INPUTS)
# Text keywords are uncompressed even in zTXt and compressed iTXt. Check
# them before admission without inflating untrusted metadata in the API.
H3_REFERENCE_METADATA = frozenset({
    b'exif', b'raw profile type exif', b'raw profile type app1',
    b'xmp', b'xml:com.adobe.xmp', b'raw profile type xmp', b'transparency',
})
# The .102 client validates every size in all three lists before submitting.
H3_LEGACY_CREATE = frozenset({'1536x2048', '2048x2048', '2048x1536', '1152x2048', '2048x1152'})
H3_LEGACY_EDIT = H3_LEGACY_CREATE | {'864x1536'}
VEDA_MODEL = 'minimax-h3-veda'
MUSIC_MODEL = 'ace-music-v1-flash'
VEDA_MEMORY_GIB = 64
VEDA_SIZES = {'9:16': (576, 1024), '16:9': (1024, 576)}
JOB = r'(?:h3-image-|veda_|music_)[a-f0-9]{32}'
SHA = r'[a-f0-9]{64}'
PART = 1024 * 1024
MAX_IMAGE = 20 * PART
MAX_FRAME = 30 * PART
MAX_VIDEO = 512 * PART
RETENTION = 7 * 86400
SCHEMA = """
CREATE TABLE IF NOT EXISTS uploads (
    owner TEXT NOT NULL, digest TEXT NOT NULL, total INTEGER NOT NULL, received INTEGER NOT NULL,
    touched INTEGER NOT NULL, PRIMARY KEY(owner, digest)
);
CREATE TABLE IF NOT EXISTS parts (
    owner TEXT NOT NULL, digest TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(owner, digest, idx), FOREIGN KEY(owner, digest) REFERENCES uploads ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS jobs (
    seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, id TEXT NOT NULL, internal TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL, request TEXT, receipt TEXT, status TEXT NOT NULL,
    started INTEGER, finished INTEGER, UNIQUE(owner, id)
);
CREATE INDEX IF NOT EXISTS pending ON jobs(status, seq);
CREATE TABLE IF NOT EXISTS inputs (
    seq INTEGER NOT NULL REFERENCES jobs, owner TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(seq, digest), FOREIGN KEY(owner,digest) REFERENCES uploads
);
CREATE TABLE IF NOT EXISTS outputs (
    seq INTEGER NOT NULL REFERENCES jobs, idx INTEGER NOT NULL, digest TEXT NOT NULL,
    data BLOB NOT NULL, PRIMARY KEY(seq, idx)
);
CREATE TABLE IF NOT EXISTS scheduler (singleton INTEGER PRIMARY KEY CHECK(singleton=1), previous TEXT);
INSERT OR IGNORE INTO scheduler VALUES(1,NULL);

-- Additive tables only. Legacy job IDs, receipts and the owner pairing are unchanged.
CREATE TABLE IF NOT EXISTS guest_members (
    id TEXT PRIMARY KEY, instance TEXT NOT NULL, login TEXT, label TEXT NOT NULL,
    models TEXT NOT NULL, quota TEXT NOT NULL, expires INTEGER NOT NULL,
    revision INTEGER NOT NULL, revoked INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS guest_login ON guest_members(login) WHERE revoked IS NULL;
CREATE INDEX IF NOT EXISTS guest_accounts ON guest_members(login);
CREATE TABLE IF NOT EXISTS guest_devices (
    id TEXT PRIMARY KEY, member TEXT NOT NULL REFERENCES guest_members,
    label TEXT NOT NULL, token TEXT NOT NULL UNIQUE, revoked INTEGER
);
CREATE INDEX IF NOT EXISTS guest_by_member ON guest_devices(member);
CREATE TABLE IF NOT EXISTS guest_jobs (
    seq INTEGER PRIMARY KEY REFERENCES jobs, device TEXT NOT NULL REFERENCES guest_devices,
    day INTEGER NOT NULL, units INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS guest_daily ON guest_jobs(day);
CREATE TABLE IF NOT EXISTS guest_rates (
    login TEXT PRIMARY KEY, minute INTEGER NOT NULL, bytes INTEGER NOT NULL
);
-- A code is never a bearer token. Old private servers cannot match the
-- non-digest marker stored for these devices in guest_devices.token.
CREATE TABLE IF NOT EXISTS guest_codes (
    device TEXT PRIMARY KEY REFERENCES guest_devices,
    code TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL,
    redeemed INTEGER, token TEXT UNIQUE,
    CHECK ((redeemed IS NULL) = (token IS NULL)),
    CHECK (token IS NULL OR (code != token AND redeemed < expires))
);
"""


class Error(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__(code)


def require(condition, status=400, code='invalid_request'):
    if not condition:
        raise Error(status, code)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, separators=(',', ':'), sort_keys=True, ensure_ascii=False)


def unique_keys(pairs):
    require(len(dict(pairs)) == len(pairs))
    return dict(pairs)


def _h3_policy(raw, modes):
    settings = json.loads(raw, object_pairs_hook=unique_keys)
    require(isinstance(settings, dict) and set(settings) == {'version', *modes})
    require(type(settings['version']) is int and settings['version'] == 1)
    for mode in modes:
        sizes = settings[mode]
        require(isinstance(sizes, list) and len(sizes) <= len(H3_SIZES)
                and all(isinstance(size, str) and size in H3_SIZES for size in sizes)
                and len(set(sizes)) == len(sizes))
    return settings


def parse_h3_capabilities(raw):
    return _h3_policy(raw, ('create', 'edit', 'multi'))


def parse_h3_reference_capabilities(raw):
    return _h3_policy(raw, ('sizes',))


def legacy_h3_capabilities(policy):
    """Project the active policy without broadening any mode's permissions."""
    return dict(version=1, create=[s for s in policy['create'] if s in H3_LEGACY_CREATE],
                edit=[s for s in policy['edit'] if s in H3_LEGACY_EDIT],
                multi=[s for s in policy['multi'] if s in H3_LEGACY_EDIT])


def _active_h3_policy(variable, parse, empty):
    # Fail closed on a missing or malformed rollout, without blocking legacy jobs.
    raw = os.environ.get(variable)
    if raw:
        try:
            return parse(raw)
        except (ValueError, RecursionError, Error):
            pass
    return empty


def h3_capabilities():
    return _active_h3_policy('OPENNOVA_H3_IMAGE', parse_h3_capabilities, dict(version=1, create=[], edit=[], multi=[]))


def h3_reference_capabilities():
    return _active_h3_policy('OPENNOVA_H3_IMAGE_REFERENCE', parse_h3_reference_capabilities, dict(version=1, sizes=[]))


def data_root():
    return Path(os.environ.get('OPENNOVA_SPARK_DATA', '~/opennova-api/data')).expanduser().resolve()


def initialize(root):
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    with database(root) as db:
        db.execute('PRAGMA journal_mode=WAL')
        db.executescript(SCHEMA)


@contextmanager
def database(root, *, write=False):
    connection = sqlite3.connect(root / 'jobs.sqlite3', isolation_level=None, timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        connection.execute('PRAGMA foreign_keys=ON')
        connection.execute('PRAGMA synchronous=FULL')
        if write:
            connection.execute('BEGIN IMMEDIATE')
        yield connection
        if write:
            connection.commit()
    finally:
        connection.close()


def space(root):
    require(shutil.disk_usage(root).free >= 1024 * PART, 507, 'insufficient_storage')


def png_size(data, *, frame=False, reference=False):
    """Validate the bounded PNG container without loading codecs in the HTTP process."""
    require(data.startswith(b'\x89PNG\r\n\x1a\n') and 45 <= len(data) <= (MAX_FRAME if frame else MAX_IMAGE),
            422, 'invalid_png')
    pos, pixels, size = 8, False, None
    while pos + 12 <= len(data):
        length, kind = struct.unpack_from('>I4s', data, pos)
        end = pos + 8 + length
        require(end + 4 <= len(data) and zlib.crc32(data[pos + 4:end]) == int.from_bytes(data[end:end + 4]),
                422, 'invalid_png')
        if pos == 8:
            require(kind == b'IHDR' and length == 13, 422, 'invalid_png')
            size = struct.unpack_from('>II', data, pos + 8)
            require(min(size) > 0 and max(size) <= (16384 if frame else 2048), 422, 'invalid_png')
            if reference:
                # Truecolour RGB8, standard compression and filtering, no alpha.
                require(data[24:28] == bytes((8, 2, 0, 0)) and data[28] in (0, 1), 422, 'invalid_png')
        elif kind == b'IEND':
            require(pixels and not length and end + 4 == len(data), 422, 'invalid_png')
            return size
        elif kind == b'IDAT':
            pixels |= bool(length)
        else:
            require(kind not in (b'IHDR', b'acTL', b'fcTL', b'fdAT'), 422, 'invalid_png')
            if reference:
                require(kind not in (b'tRNS', b'eXIf'), 422, 'invalid_png')
                if kind in (b'tEXt', b'zTXt', b'iTXt'):
                    # PNG keywords are 1–79 bytes, followed by a NUL separator.
                    start = pos + 8
                    key, separator, _ = data[start:min(end, start + 80)].partition(b'\0')
                    require(key and separator and key.strip().lower() not in H3_REFERENCE_METADATA,
                            422, 'invalid_png')
        pos = end + 4
    raise Error(422, 'invalid_png')


def jpeg_size(data):
    """Read the dimensions from a sequential/progressive JPEG frame header before the first scan."""
    require(data.startswith(b'\xff\xd8\xff') and data.endswith(b'\xff\xd9'), 422, 'invalid_jpeg')
    pos, size = 2, None
    while pos + 4 <= len(data):
        require(data[pos] == 0xff, 422, 'invalid_jpeg')
        while pos < len(data) and data[pos] == 0xff:
            pos += 1
        require(pos + 3 <= len(data), 422, 'invalid_jpeg')
        marker, length = struct.unpack_from('>BH', data, pos)
        end = pos + 1 + length
        require(length >= 2 and end <= len(data) - 2, 422, 'invalid_jpeg')
        if marker in (0xc0, 0xc1, 0xc2):
            require(size is None and length >= 11 and length == 8 + 3 * data[pos + 8], 422, 'invalid_jpeg')
            size = struct.unpack_from('>HH', data, pos + 4)
        if marker == 0xda:
            require(size and length >= 8 and end < len(data) - 2, 422, 'invalid_jpeg')
            return size
        pos = end
    raise Error(422, 'invalid_jpeg')


def frame_name(data):
    require(0 < len(data) <= MAX_FRAME, 422, 'invalid_frame')
    jpeg = data.startswith(b'\xff\xd8')
    size = jpeg_size(data) if jpeg else png_size(data, frame=True)
    require(min(size) > 0 and max(size) <= 16384 and size[0] * size[1] <= 32_000_000, 422, 'invalid_frame_size')
    return 'frame.jpg' if jpeg else 'frame.png'


def upload_status(db, owner, key, *, prefix=False):
    row = db.execute('SELECT received,total FROM uploads WHERE owner=? AND digest=?', (owner, key)).fetchone()
    status = {'offset': row['received'] if row else 0, 'complete': bool(row and row['received'] == row['total'])}
    if prefix and status['offset'] and not status['complete']:
        h = hashlib.sha256()
        for part in db.execute('SELECT data FROM parts WHERE owner=? AND digest=? AND idx<? ORDER BY idx',
                               (owner, key, status['offset'] // PART)):
            h.update(part[0])
        status['prefix'] = h.hexdigest()
    return status


def read_input(db, owner, key):
    data = b''.join(row[0] for row in db.execute(
        'SELECT data FROM parts WHERE owner=? AND digest=? ORDER BY idx', (owner, key)))
    require(digest(data) == key, 422, 'upload_digest_mismatch')
    return data


def upload_part(db, owner, key, index, data, total, part_digest):
    require(0 < total <= MAX_FRAME and 0 <= index * PART < total and
            len(data) == min(PART, total - index * PART), 400, 'invalid_part_size')
    require(digest(data) == part_digest, 422, 'part_digest_mismatch')
    now = int(time.time())
    row = db.execute('SELECT total,received FROM uploads WHERE owner=? AND digest=?', (owner, key)).fetchone()
    if not row:
        require(index == 0, 409, 'unexpected_offset')
        used = db.execute('SELECT COALESCE(SUM(total),0) FROM uploads WHERE owner=?', (owner,)).fetchone()[0]
        require(used + total <= 2048 * PART, 429, 'upload_limit')
        db.execute('INSERT INTO uploads VALUES(?,?,?,0,?)', (owner, key, total, now))
    else:
        require(row['total'] == total and row['received'] >= index * PART, 409, 'unexpected_offset')
        if index * PART < row['received']:
            saved = db.execute('SELECT data FROM parts WHERE owner=? AND digest=? AND idx=?',
                               (owner, key, index)).fetchone()
            require(saved and saved[0] == data, 409, 'part_conflict')
            return upload_status(db, owner, key)
    db.execute('INSERT INTO parts VALUES(?,?,?,?)', (owner, key, index, data))
    db.execute('UPDATE uploads SET received=received+?,touched=? WHERE owner=? AND digest=?',
               (len(data), now, owner, key))
    status = upload_status(db, owner, key)
    if status['complete']:
        frame_name(read_input(db, owner, key))
    return status


def image_job(job_id, spec):
    require(isinstance(spec, dict) and
            set(spec) - {'count', 'seed', 'size'} == {'model', 'mode', 'prompt', 'references'})
    require(spec['model'] == MODEL, 403, 'model_not_allowed')
    mode, refs, prompt = spec['mode'], spec['references'], spec['prompt']
    require(isinstance(prompt, str) and prompt.strip() and len(prompt) <= 32000 and '\x00' not in prompt)
    require(isinstance(refs, list) and len(refs) <= 16 and
            all(isinstance(key, str) and re.fullmatch(SHA, key) for key in refs))
    if mode == 'reference':
        require('size' in spec and 1 <= len(refs) <= 4)
    else:
        require(mode == ('edit' if refs else 'create'))
    job = dict(id=job_id, mode=mode, promptSha256=digest(prompt.encode()), referenceSha256=refs[0] if refs else None)
    if 'size' in spec:
        size = spec['size']
        require(isinstance(size, str) and size in H3_SIZES)
        job['size'] = size
    if len(refs) > 1:
        job['additionalReferenceSha256'] = refs[1:]
    for field, low, high in [('count', 2, 4), ('seed', 1, 2147483644)]:
        if field in spec:
            value = spec[field]
            require(refs and type(value) is int and low <= value <= high)
            job[field] = value
    return job


def check_h3_reference(spec, index, data):
    independent = spec['mode'] == 'reference'
    size = png_size(data, reference=independent)
    if independent:
        # Every reference is already on the common Qwen/VAE grid. No base image.
        short, long = sorted(size)
        valid = (32 <= short <= 576 and long <= 1792 and 3 * long <= 7 * short
                 and not short % 32 and not long % 32 and short * long >= 65536)
    elif 'size' not in spec:
        valid = index != 0 or size in ((1024, 1024), (720, 1280))
    elif index == 0:
        valid = size == H3_INPUTS[spec['size']]
    else:
        short, long = sorted(size)
        # The smallest exact 32-pixel grid uses one block per reduced ratio unit.
        grid_limit = 576 if spec['size'] == '864x1536' else 768
        valid = (0 < short <= 768 and long <= 1792 and 3 * long <= 7 * short
                 and 32 * (short // gcd(short, long)) <= grid_limit)
    require(valid, 422, 'invalid_reference_size')


def veda_job(job_id, spec):
    require(isinstance(spec, dict) and set(spec) - {'ratio'} == {'model', 'prompt', 'seconds', 'seed', 'references'})
    require(spec.get('ratio', '9:16') in tuple(VEDA_SIZES))
    require(spec['model'] == VEDA_MODEL, 403, 'model_not_allowed')
    prompt, seconds, seed, refs = (spec[k] for k in ('prompt', 'seconds', 'seed', 'references'))
    require(isinstance(prompt, str) and prompt.strip() and len(prompt) <= 30000 and '\x00' not in prompt)
    require(type(seconds) is int and 4 <= seconds <= 15 and type(seed) is int and 0 <= seed <= 2147483647)
    require(isinstance(refs, list) and len(refs) <= 1 and
            all(isinstance(key, str) and re.fullmatch(SHA, key) for key in refs))
    job = dict(id=job_id, model=VEDA_MODEL, memory_limit_gib=VEDA_MEMORY_GIB,
               promptSha256=digest(prompt.encode()), seconds=seconds, seed=seed)
    if 'ratio' in spec:
        job['ratio'] = spec['ratio']
    if refs:
        job['first_frame_sha256'] = refs[0]
    return job


def music_job(job_id, spec):
    require(isinstance(spec, dict) and set(spec) == {'model', 'prompt', 'lyrics', 'seconds', 'seed'})
    require(spec['model'] == MUSIC_MODEL, 403, 'model_not_allowed')
    prompt, lyrics, seconds, seed = (spec[k] for k in ('prompt', 'lyrics', 'seconds', 'seed'))
    require(isinstance(prompt, str) and prompt.strip() and isinstance(lyrics, str)
            and len(prompt) + len(lyrics) <= 4096 and '\x00' not in prompt + lyrics)
    require(type(seconds) is int and 10 <= seconds <= 600 and type(seed) is int and 0 <= seed <= 2147483647)
    return dict(id=job_id, model=MUSIC_MODEL, promptSha256=digest(prompt.encode()),
                lyricsSha256=digest(lyrics.encode()), seconds=seconds, seed=seed)


def job_row(db, owner, job_id):
    row = db.execute('SELECT * FROM jobs WHERE owner=? AND id=?', (owner, job_id)).fetchone()
    require(row, 404, 'job_not_found')
    require(row['status'] != 'expired', 410, 'job_expired')
    return row


def submit(db, owner, job_id, spec, root, *, on_admit=None):
    encoded = encode(spec)
    fingerprint = digest(encoded.encode())
    old = db.execute('SELECT * FROM jobs WHERE owner=? AND id=?', (owner, job_id)).fetchone()
    if old:
        require(old['status'] != 'expired', 410, 'job_expired')
        require(old['fingerprint'] == fingerprint, 409, 'job_conflict')
        return json.loads(old['receipt'])
    require(re.fullmatch(JOB, job_id))
    prefix = job_id[:-32]
    validate = {'h3-image-': image_job, 'veda_': veda_job, 'music_': music_job}[prefix]
    receipt = dict(validate(job_id, spec), status='queued')
    # Only gate new admissions. Replays and the dispatcher must be able to
    # recover a committed job even when the advertised sizes change.
    if prefix == 'h3-image-' and 'size' in spec:
        if spec['mode'] == 'reference':
            sizes = h3_reference_capabilities()['sizes']
        else:
            mode = 'multi' if len(spec['references']) > 1 else spec['mode']
            sizes = h3_capabilities()[mode]
        require(spec['size'] in sizes, 422, 'unsupported_h3_size')
    space(root)
    active = db.execute("SELECT COUNT(*) FROM jobs WHERE owner=? AND status IN ('queued','running')",
                        (owner,)).fetchone()[0]
    require(active < 16, 429, 'queue_full')
    total = 0
    refs = spec.get('references', [])
    for i, key in enumerate(refs):
        status = upload_status(db, owner, key)
        require(status['complete'], 409, 'upload_incomplete')
        total += status['offset']
        require(total <= 128 * PART, 413, 'inputs_too_large')
        data = read_input(db, owner, key)
        if prefix == 'veda_':
            frame_name(data)
        else:
            check_h3_reference(spec, i, data)
    internal = prefix + uuid.uuid4().hex
    seq = db.execute("""INSERT INTO jobs(owner,id,internal,fingerprint,request,receipt,status)
                        VALUES(?,?,?,?,?,?,'queued')""",
                     (owner, job_id, internal, fingerprint, encoded, encode(receipt))).lastrowid
    if on_admit:
        on_admit(seq, spec.get('count', 1))
    db.executemany('INSERT INTO inputs VALUES(?,?,?)', [(seq, owner, k) for k in set(refs)])
    return receipt


def cancel(db, owner, job_id):
    row = job_row(db, owner, job_id)
    receipt = json.loads(row['receipt'])
    if row['status'] == 'queued':
        receipt['status'] = 'cancelled'
        db.execute("UPDATE jobs SET status='cancelled',receipt=?,finished=? WHERE seq=?",
                   (encode(receipt), int(time.time()), row['seq']))
    return receipt


def cleanup(db, now):
    # The unique job ID and fingerprint outlive the private request and output.
    # Retire at most one large MP4 per transaction, so removing a week's worth
    # of videos does not allocate a single multi-gigabyte WAL.
    expired = db.execute("""SELECT seq,internal FROM jobs WHERE finished<=? AND status IN
                            ('succeeded','failed','cancelled') LIMIT 1""", (now - RETENTION,)).fetchall()
    for row in expired:
        db.execute('DELETE FROM guest_jobs WHERE seq=?', (row['seq'],))
        db.execute('DELETE FROM outputs WHERE seq=?', (row['seq'],))
        db.execute('DELETE FROM inputs WHERE seq=?', (row['seq'],))
        db.execute("UPDATE jobs SET status='expired',request=NULL,receipt=NULL WHERE seq=?", (row['seq'],))
    cleared = db.execute("""DELETE FROM uploads WHERE rowid IN (
                            SELECT rowid FROM uploads WHERE touched<=? AND NOT EXISTS
                            (SELECT 1 FROM inputs WHERE owner=uploads.owner AND digest=uploads.digest)
                            LIMIT 8)""", (now - 86400,)).rowcount
    db.execute('DELETE FROM guest_rates WHERE minute<?', (now // 60,))
    # Keep tombstones for revoked IDs and token hashes. The login digest is only
    # needed for quota accounting while a previous invitation still holds data.
    db.execute("""UPDATE guest_members SET login=NULL WHERE revoked IS NOT NULL AND login IS NOT NULL
                  AND revoked<=? AND NOT EXISTS (SELECT 1 FROM uploads WHERE owner=guest_members.id)
                  AND NOT EXISTS (SELECT 1 FROM jobs WHERE owner=guest_members.id AND status!='expired')""",
               (now - RETENTION,))
    return [row['internal'] for row in expired], cleared
