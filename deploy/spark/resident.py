"""Opt-in single-owner H3 session, supervised inside the serial Spark dispatcher.

The worker owns the queue and starts exactly one trusted profile thread. Only
the GPU container survives between jobs. It cannot read the queue or a user's
workspace. Each subsequent request gets a fresh inbox, output and draw proof.
"""
from concurrent.futures import Future
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
import time
from typing import Callable, NamedTuple

from store import Error, H3_SIZES, MODEL, image_job, unique_keys

MAX_JOBS = 4
MAX_IDLE_SECONDS = 240
RESERVE_SECONDS = 180
MIN_REUSE_GIB = 80
MARKER = '.h3-resident'


def eligible(row):
    spec = json.loads(row['request'])
    return (row['internal'].startswith('h3-image-') and spec.get('model') == MODEL
            and spec.get('size') in H3_SIZES and spec.get('mode') in ('create', 'edit')
            and 'count' not in spec and len(spec.get('references', ())) == int(spec['mode'] == 'edit'))


def enabled_size(row):
    sizes = os.getenv('OPENNOVA_H3_RESIDENT_SIZES', '960x1280').split(',')
    return (len(sizes) == len(set(sizes)) and set(sizes).issubset(H3_SIZES)
            and json.loads(row['request']).get('size') in sizes)


def load_profile(image):
    # No executable from a job or upload directory. Match the standalone
    # supervisor's exact, digest-checked host runtime.
    image = image.resolve(strict=True)
    profile = image / 'spark_profile'
    original = sys.path[:]
    sys.path[:0] = [str(profile), str(image)]
    try:
        import spark_worker
        import generate
        import edit_probe
        import portrait_stage
        for module, directory in ((spark_worker, image), (generate, profile), (edit_probe, profile),
                                  (portrait_stage, profile)):
            if Path(module.__file__).resolve() != directory / (module.__name__ + '.py'):
                raise RuntimeError('unexpected H3 supervisor source')
        return spark_worker, generate, edit_probe
    finally:
        sys.path[:] = original


class Ticket(NamedTuple):
    folder: Path
    job: dict
    prompt: str
    reference: Path | None
    result: Future
    accept: Callable[[], bool] | None = None


def verified_file(path, limit):
    if path.resolve() != path or not path.is_file() or not 0 < path.stat().st_size <= limit:
        raise ValueError('invalid resident artifact')
    return path


def read(path, limit=65536):
    return json.loads(verified_file(path, limit).read_bytes())


def check_cleanup(run):
    """All three containers belong to the first job, even before the image mounts exist."""
    for name in ('geometry', 'warm', 'image'):
        stage = run / name
        try:
            if stage.resolve() != stage:
                raise ValueError('unexpected stage path')
            try:
                entries = {p.name for p in stage.iterdir()}
            except FileNotFoundError:
                continue
            # The host persists cid before docker start. A request alone is
            # allowed when creation failed. Later artifacts require a cid.
            if not entries.intersection({'cid', 'cleanup.json', 'exit.json', 'container.log', 'passed'}):
                continue
            cid = verified_file(stage / 'cid', 64).read_bytes()
            proof = json.loads(verified_file(stage / 'cleanup.json', 65536).read_bytes(),
                               object_pairs_hook=unique_keys)
            if (not re.fullmatch(b'[0-9a-f]{64}', cid) or not isinstance(proof, dict)
                    or proof.get('cid') != cid.decode('ascii')):
                raise ValueError('invalid cleanup proof')
        except (Error, OSError, ValueError, RuntimeError) as exc:
            raise OSError(f'resident {name} cleanup unconfirmed') from exc


def reconcile(work):
    """Only after taking the process lease. Never dispatch over an orphaned session."""
    marker = work / MARKER
    first = verified_file(marker, 64).read_text()
    if (not re.fullmatch('h3-image-[0-9a-f]{32}', first)
            or read(work / first / 'job.json').get('id') != first):
        raise OSError('unrecognized resident session')
    run = Path.home() / 'h3-image-deploy' / 'runs' / first
    inbox = run / 'resident-in'
    if inbox.is_dir() and inbox.resolve() == inbox:
        stop = inbox / 'stop'
        if not os.path.lexists(stop):
            stop.touch(mode=0o600, exist_ok=False)
    # Only ask the previous session to retire. Never stop unrelated Docker
    # processes. systemd retries startup while the device is still occupied.
    for command in (['docker', 'ps', '-q', '--filter', 'name=^/' + first + '-'],
                    ['nvidia-smi', '--query-compute-apps=pid', '--format=csv,noheader']):
        if subprocess.check_output(command, timeout=15).strip():
            raise OSError('waiting for previous image session to release GPU')
    check_cleanup(run)
    marker.unlink()


def check_cache(cache, objects):
    for name, item in objects.items():
        path = cache / name
        if not path.resolve().is_relative_to(cache):
            raise ValueError('unexpected FA4 object path')
        with verified_file(path, item['bytes']).open('rb') as stream:
            if path.stat().st_size != item['bytes'] or hashlib.file_digest(stream, 'sha256').hexdigest() != item['sha256']:
                raise ValueError('FA4 object changed')


class Session:
    """All admission, locks, PSI, cgroup and cleanup checks stay in generate.run."""

    def __init__(self, modules, owner, ttl, ticket):
        self.worker, self.profile, self.probe = modules
        self.owner = owner
        self.first_id = ticket.folder.name
        self.size = ticket.job['size']
        self.ttl = ttl
        self.active = ticket
        self.sent = True  # first job goes through the original profile
        self.index = 0
        self.guard = threading.Lock()
        self.expires = 0
        self.closing = False
        self.stop_time = None
        self.out = None
        self.requests = set()
        self.thread = threading.Thread(target=self.serve, name='h3-resident')

    def mounts(self, out, cache, deadline):
        self.out, self.cache, self.deadline = out, cache, deadline
        self.warmed = read(out / 'fa4-warm.json')
        self.inbox = out.parent / 'resident-in'
        self.results = out.parent / 'resident-out'
        for path in (self.inbox, self.results):
            path.mkdir(mode=0o700)
        return self.inbox, self.results

    def compatible(self, owner, size):
        return (not self.closing and self.active is None and self.owner == owner
                and self.size == size and time.monotonic() < self.expires)

    def admit(self, owner, ticket):
        with self.guard:
            if not self.compatible(owner, ticket.job['size']):
                return False
            self.active, self.sent = ticket, False
            return True

    def retire(self):
        with self.guard:
            self.closing = True

    def send(self, ticket):
        folder = self.inbox / str(self.index)
        folder.mkdir(mode=0o700)
        if ticket.reference is not None:
            shutil.copyfile(ticket.reference, folder / 'reference.png')
            self.profile.check_native_base(folder / 'reference.png', self.worker.EDIT_INPUTS[self.size])
        data = dict(prompt=ticket.prompt, seed=ticket.job.get('seed', 42),
                    referenceSha256=ticket.job['referenceSha256'])
        (folder / 'request.json').write_text(json.dumps(data, ensure_ascii=False))
        if ticket.accept is not None:
            with self.guard:
                if self.closing or not ticket.accept():
                    raise RuntimeError('resident handoff no longer eligible')
        # A crash after this one-way transition can only reconcile this ID.
        self.sent = True
        (folder / 'ready').touch(exist_ok=False)

    def tick(self, cid, sample, pending):
        """Called by the original monitor after a successful pressure sample."""
        now = time.monotonic()
        healthy = (sample['available_gib'] >= MIN_REUSE_GIB and not pending
                   and sample.get('memory_current', 104 << 30) < 90 << 30
                   and now < self.deadline - RESERVE_SECONDS)
        with self.guard:
            if not healthy or self.active is None and now >= self.expires:
                self.closing = True
            ticket = self.active
        if not ticket:
            if self.closing:
                if self.stop_time is None:
                    (self.inbox / 'stop').touch(exist_ok=False)
                    self.stop_time = now
                elif now - self.stop_time > 15:
                    raise RuntimeError('resident shutdown timeout')
            return
        if not self.sent:
            if not healthy or self.closing:
                raise RuntimeError('PSI or memory reserve prevents H3 reuse')
            check_cache(self.cache, self.warmed['objects'])
            self.send(ticket)
            return
        out = self.results / str(self.index) if self.index else self.out
        if pending or not (out / 'smoke.json').exists():
            return
        result = self.validate(ticket, out, cid)
        with self.guard:
            self.active = None
            self.index += 1
            self.expires = min(time.monotonic() + self.ttl, self.deadline - RESERVE_SECONDS)
            if self.index >= MAX_JOBS:
                self.closing = True
        ticket.result.set_result(result)

    def validate(self, ticket, out, cid):
        job = ticket.job
        seed = job.get('seed', 42)
        references = [] if ticket.reference is None else [job['referenceSha256']]
        if self.index:
            spec = read(out / 'fa4-geometry.json')
        else:
            spec = self.warmed['geometry']
            logs = subprocess.run(['docker', 'logs', cid], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  check=True, timeout=15).stdout.decode(errors='replace')
            hits = set(re.findall(r'FA4_CACHE phase=image event=disk-hit object=(\S+)', logs))
            if hits != self.warmed['objects'].keys():
                raise ValueError('missing initial FA4 disk hits')
        self.probe.validate_geometry(spec)
        meta = read(out / 'smoke.json', 4096)
        proof = read(out / f'sampling-{seed}.json', 4096)
        request = proof.get('requestId')
        if (not spec.get('native') or spec.get('reference_mode') or spec['task'] != job['mode']
                or spec['prompt_sha256'] != job['promptSha256'] or spec['references_sha256'] != references
                or meta.get('promptSha256') != job['promptSha256'] or meta['referenceSha256'] != job['referenceSha256']
                or meta.get('residentIndex') != self.index or proof.get('residentIndex') != self.index
                or not isinstance(request, str) or not re.fullmatch('[0-9a-f]{32}', request) or request in self.requests
                or proof.get('references_sha256') != references or proof != meta['sampling']
                or meta.get('cacheHits') != sorted(self.warmed['objects'])
                or self.probe.sampling_size(proof, seed, spec) != self.size):
            raise ValueError('resident job evidence mismatch')
        self.requests.add(request)
        check_cache(self.cache, self.warmed['objects'])
        if self.index:
            root = self.profile.ROOT / 'runs' / job['id']
            root.mkdir(mode=0o700)
            target = root / 'image'
            target.mkdir(mode=0o700)
            for name in ('smoke.json', f'sampling-{seed}.json', 'smoke.png', 'fa4-geometry.json'):
                shutil.copyfile(verified_file(out / name, self.worker.MAX_OUTPUT_BYTES), target / name)
            out = target
        canvas = tuple(map(int, self.size.split('x')))
        image = self.profile.edit_runner.series_output(out, 0, canvas, seed=seed)
        if not image:
            raise ValueError('missing H3 output')
        result = self.worker.publish_image(image, ticket.folder / 'output.png', canvas)
        if result['sha256'] != meta['sha256'] or result['bytes'] != meta['bytes']:
            raise ValueError('resident PNG changed before publication')
        (ticket.folder / 'resident.json').write_text(json.dumps(dict(
            session=self.first_id, index=self.index, requestId=request, seconds=meta['seconds'],
            reused=bool(self.index))))
        return dict(result, samplingSize=self.size)

    def serve(self):
        first = self.active
        failure = 'spark_image_generation_failed'
        try:
            self.profile.run(first.job['id'], first.prompt, first.reference, lambda: None,
                             size=self.size, seed=first.job.get('seed', self.profile.edit_runner.UNSET_SEED),
                             on_sampling=lambda size: None, resident=self)
        except Exception as exc:
            if 'PSI' in str(exc) or 'GiB startup threshold' in str(exc):
                failure = 'spark_image_memory_pressure'
            elif isinstance(exc, BlockingIOError):
                failure = 'spark_image_gpu_reserved'
            elif isinstance(exc, ValueError):
                failure = 'spark_image_output_publish_failed'
            print('h3_session_stopped', failure, type(exc).__name__, flush=True)
        finally:
            with self.guard:
                self.closing = True
                ticket = self.active
            if ticket and not ticket.result.done():
                ticket.result.set_result(dict(reason=failure))

    def close(self):
        self.retire()
        self.thread.join(timeout=45)
        if self.thread.is_alive():
            raise OSError('resident cleanup still running')
        run = self.profile.ROOT / 'runs' / self.first_id
        if self.out is not None and self.out != run / 'image':
            raise OSError('unexpected resident image directory')
        check_cleanup(run)


class Pool:
    """One retained profile at most. Only the dispatcher issues new tickets."""

    def __init__(self, image, ttl):
        if type(ttl) is not int or not 1 <= ttl <= MAX_IDLE_SECONDS:
            raise ValueError('invalid H3 idle timeout')
        self.image, self.ttl = image, ttl
        self.session = None
        self.modules = None
        self.marker = None

    def compatible(self, row):
        if not self.session:
            return True
        with self.session.guard:
            return self.session.compatible(row['owner'], json.loads(row['request'])['size'])

    def close(self):
        if self.session:
            self.session.close()
            if self.marker:
                self.marker.unlink()
                self.marker = None
            self.session = None

    def poll(self):
        session = self.session
        if session and (session.closing or time.monotonic() >= session.expires):
            self.close()

    def handoff(self, row, staged, target, accept):
        """A tentative follow-up has no authority to cold-start or retry a job."""
        session = self.session
        worker = session.worker
        job = image_job(row['internal'], json.loads(row['request']))
        with (staged / 'supervisor.lock').open('x') as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            worker.write_at(staged, job, 'running')
            ticket = self.ticket(worker, staged, target, job, accept)
            if not session.admit(row['owner'], ticket):
                return None
            result = ticket.result.result()
            if not session.sent:
                return None
            return worker.write_at(target, job, 'failed' if 'reason' in result else 'succeeded', **result)

    @staticmethod
    def ticket(worker, source, target, job, accept=None):
        if worker.read_job(source) != job:
            raise ValueError('unexpected H3 job')
        prompt = (source / 'prompt.txt').read_bytes()
        if hashlib.sha256(prompt).hexdigest() != job['promptSha256']:
            raise ValueError('unexpected H3 prompt')
        return Ticket(target, job, prompt.decode(), worker.checked_references(job, source), Future(), accept)

    def run(self, row, folder):
        if not eligible(row):
            raise ValueError('not a single native H3 job')
        job = image_job(row['internal'], json.loads(row['request']))
        with (folder / 'supervisor.lock').open('x') as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            if self.modules is None:
                try:
                    self.modules = load_profile(self.image)
                except Exception:
                    # No supervisor exists yet, including its state writer.
                    state = dict(job, status='failed', reason='spark_image_deployment_unavailable')
                    with (folder / 'state.next').open('x') as tmp:
                        json.dump(state, tmp)
                        tmp.flush()
                        os.fsync(tmp.fileno())
                    (folder / 'state.next').replace(folder / 'state.json')
                    return state
            worker = self.modules[0]
            worker.write_at(folder, job, 'running')
            try:
                ticket = self.ticket(worker, folder, folder, job)
                if not self.session or not self.session.admit(row['owner'], ticket):
                    self.close()
                    session = Session(self.modules, row['owner'], self.ttl, ticket)
                    marker = folder.parent / MARKER
                    with marker.open('x') as record:
                        record.write(job['id'])
                        record.flush()
                        os.fsync(record.fileno())
                    try:
                        session.thread.start()
                    except RuntimeError:
                        marker.unlink()
                        raise
                    self.marker = marker
                    self.session = session
                result = ticket.result.result()
            except (OSError, ValueError, RuntimeError):
                if self.session:
                    self.session.retire()
                result = dict(reason='spark_image_deployment_unavailable')
            return worker.write_at(folder, job, 'failed' if 'reason' in result else 'succeeded', **result)
