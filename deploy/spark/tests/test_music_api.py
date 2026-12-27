"""Loopback-only ACE Music tests. A tiny CPU-only process emits runner_v2 receipts."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import time
from unittest.mock import patch

import test_api as fixtures
import music
import store
import worker

ID = 'music_' + '4' * 32
URL = '/v1/jobs/' + ID
SPEC = dict(model='ace-music-v1-flash', prompt='清晨，弦乐四重奏', lyrics='', seconds=10, seed=0)
VIDEO = dict(model=store.VEDA_MODEL, prompt='晨光', references=[], seconds=4, seed=1101)
VIDEO_ID = 'veda_' + 'd' * 32
# A stand-in for the external guard. No executable or data from the actual
# model installation is loaded. Each stage must wait for a distinct proof.
RUNNER = r"""
import hashlib, json, sys, time, wave
from pathlib import Path
root = Path(__file__).resolve().parents[1]
def idle():
    return ['boot', 'p2']
def write(path, data):
    temp = path.with_suffix('.writing')
    temp.write_text(json.dumps(data))
    temp.replace(path)
def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()
if __name__=='__main__':
    job, mode = sys.argv[1:]
    assert job.startswith('nova-') and len(job)==37 and '_' not in job
    work = root/'jobs'/job
    folder = work/mode
    folder.mkdir()
    with (work/'started').open('a') as f:
        print(mode, file=f)
    incoming = work/'input'
    req = json.loads((incoming/'request.json').read_bytes())
    assert set(req)=={'duration','seed','caption','abc'} and not req['abc']
    prompt = req['caption']
    config = dict(image=(root/'manifests/image.id').read_text().strip(),entry=sha(root/'tools/studio_entry.py'),
                  input={p.name:sha(p) for p in incoming.iterdir()})
    if mode == 'song':
        assert json.loads((work/'check/passed.json').read_text())['configuration'] == config
    if prompt=='bad-config':
        config['entry']='9'*64
    nonce = ('1' if mode=='check' else '2')*40
    state = idle() if prompt!='stale' else ['different','p2']
    write(folder/'ready.json', dict(nonce=nonce,admission=state,configuration=config))
    if prompt=='expired':
        import os
        os.utime(folder/'ready.json',(1,1))
    until = time.monotonic()+(.5 if prompt in ('bad-config','expired','stale') else 4)
    while not (folder/'dispatch').exists():
        if time.monotonic()>until:
            (folder/'failed.log').write_text('not dispatched')
            sys.exit(1)
        time.sleep(.02)
    assert (folder/'dispatch').read_text()==nonce
    container = 'a'*64 if mode=='check' else 'b'*64
    write(folder/'run.json',dict(id=container,mode=mode,configuration=config,window=100))
    fail = prompt=='fail-'+mode
    write(folder/'exit.json',dict(ExitCode=int(fail),Running=False,OOMKilled=False))
    write(folder/'released.json',dict(id=container,admission=state,available_gib=115))
    if fail:
        (folder/'failed.log').write_text('SECRET host path')
        sys.exit(1)
    if mode=='song':
        out = folder/'output'/'result'
        out.mkdir(parents=True)
        with wave.open(str(out/'music.wav'), 'wb') as f:
            f.setparams((2, 3, 48000, 0, 'NONE', 'not compressed'))
            f.writeframes(b'\0'*(6*48000*10))
        if prompt=='bad-audio':
            with (out/'music.wav').open('r+b') as f:
                f.write(b'FAKE')
        if prompt=='symlink':
            (out/'music.wav').unlink()
            (out/'music.wav').symlink_to(incoming/'request.json')
        if prompt=='hold':
            (root/'hold').touch()
    if prompt=='changed' and mode=='check':
        (incoming/'lyrics.txt').write_text('changed')
    write(folder/'passed.json',dict(configuration=config,elapsed=0.4))
"""


class MusicTests(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, HOME=str(self.root)))
        self.ace = self.root / 'ace-music-v1-flash'
        for subdir in ('jobs', 'manifests', 'tools'):
            (self.ace / subdir).mkdir(mode=0o700, parents=True)
        (self.ace / 'tools/runner_v2.py').write_text(RUNNER)
        (self.ace / 'tools/studio_entry.py').write_bytes(b'fake')
        (self.ace / 'manifests/image.id').write_text(music.IMAGE + '\n')
        self.enterContext(patch.object(music, 'RUNNER_SHA', store.digest(RUNNER.encode())))
        self.enterContext(patch.object(music, 'ENTRY_SHA', store.digest(b'fake')))

    def work(self, url=URL):
        with store.database(self.root) as db:
            internal = store.job_row(db, 'owner', url.split('/')[-1])['internal']
        return music.location(internal)

    def run_step(self):
        with worker.dispatcher(self.root):
            self.assertTrue(worker.step(self.root, self.image))

    def test_instrumental_dedup_ranges_and_retirement(self):
        with ThreadPoolExecutor(4) as pool:
            receipts = list(pool.map(lambda _: self.put(SPEC, path=URL), range(4)))
        self.assertEqual(receipts, [receipts[0]] * 4)
        self.assertEqual(receipts[0], dict(id=ID, status='queued', model=store.MUSIC_MODEL, seed=0, seconds=10,
                                           promptSha256=store.digest(SPEC['prompt'].encode()),
                                           lyricsSha256=store.digest(b'')))
        self.put(dict(SPEC, lyrics='changed'), path=URL, status=409)
        self.request(URL + '/outputs/0', status=404)
        self.request(URL, token=fixtures.OTHER, status=404)
        self.assertFalse(self.work().exists())
        self.run_step()
        folder = self.work()
        self.assertEqual((folder/'started').read_text(), 'check\nsong\n')
        self.assertEqual((folder/'input/lyrics.txt').read_bytes(), b'')
        self.assertEqual(json.loads((folder/'input/request.json').read_text()),
                         dict(caption=SPEC['prompt'], duration=10, seed=0, abc=False))
        final = self.request(URL)
        self.assertEqual(final['status'], 'succeeded')
        self.assertEqual(final['frames'], 480000)
        self.assertEqual(self.put(SPEC, path=URL), final)
        self.assertEqual(self.request(URL + '/cancel', 'POST'), final)
        self.assertNotIn('nonce', str(final))
        self.assertNotIn('admission', str(final))
        output = URL + '/outputs/0'
        wav = (folder/'song/output/result/music.wav').read_bytes()
        self.assertEqual((final['bytes'], final['sha256']), (len(wav), store.digest(wav)))
        self.request(output, token=fixtures.OTHER, status=404)
        self.request(URL + '/outputs/1', status=404)
        data, headers = self.request(output, headers={'Range':'bytes=1048575-'}, status=206)
        self.assertEqual(data, wav[1048575:])
        self.assertEqual(headers['Content-Type'], 'audio/wav')
        self.assertEqual(headers['Content-Range'], f'bytes 1048575-{len(wav)-1}/{len(wav)}')
        self.assertEqual(headers['X-Content-Sha256'], final['sha256'])
        self.assertEqual(self.request(output)[0], wav)
        other = self.ace / 'jobs/legacy'
        other.mkdir()
        worker.collect(self.root, int(time.time()) + store.RETENTION + 60)
        self.assertFalse(folder.exists())
        self.assertTrue(other.exists())
        self.request(output, status=410)
        self.put(SPEC, path=URL, status=410)

    def test_request_limits_and_early_cancellation(self):
        for changes in [dict(lyrics=None), dict(lyrics='\x00'), dict(lyrics='词'*4096), dict(prompt='\n'),
                        dict(seconds=True), dict(seconds=9), dict(seconds=601), dict(seed=-1), dict(seed=2147483648),
                        dict(seed=False), dict(studio={}), dict(dispatch='x'), dict(path='/home'), dict(references=[])]:
            with self.subTest(fields=list(changes)):
                self.put(dict(SPEC, **changes), path=URL, status=400)
        self.put(dict(SPEC, model=store.VEDA_MODEL), path=URL, status=403)
        self.put(SPEC, path=fixtures.URL, status=400)
        self.put(SPEC, path=URL[:-1] + 'g', status=404)
        self.assertIsNone(worker.claim(self.root)[0])
        self.put(dict(SPEC, seconds=600, seed=2147483647, prompt='乐', lyrics='🎶' * 4095), path=URL)
        self.request(URL + '/cancel', 'POST', token=fixtures.OTHER, status=404)
        self.assertEqual(self.request(URL + '/cancel', 'POST')['status'], 'cancelled')
        self.assertIsNone(worker.claim(self.root)[0])
        self.assertFalse(list((self.ace/'jobs').iterdir()))

    def test_invalid_admission_withholds_dispatch_and_preflight_failures_never_start_song(self):
        for i, key in enumerate(('bad-config', 'expired', 'stale', 'fail-check', 'changed')):
            with self.subTest(key):
                url = URL[:-1] + str(i)
                self.put(dict(SPEC, prompt=key), path=url)
                self.run_step()
                result = self.request(url)
                self.assertEqual(result['status'], 'failed')
                self.assertNotIn('SECRET', str(result))
                self.assertEqual(result['error_code'], music.SONG_FAILED if key=='changed' else music.CHECK_FAILED)
                self.assertEqual((self.work(url)/'started').read_text(), 'check\n')
                if key in ('bad-config','expired','stale'):
                    self.assertFalse((self.work(url)/'check/dispatch').exists())
                self.request(url + '/outputs/0', status=404)

    def test_failed_song_and_invalid_wav_are_terminal_without_leaking_logs(self):
        for i, key in enumerate(('fail-song', 'bad-audio', 'symlink')):
            url = URL[:-1] + str(i)
            self.put(dict(SPEC, prompt=key), path=url)
            self.run_step()
            result = self.request(url)
            self.assertEqual(result['status'], 'failed')
            self.assertEqual(result['error_code'], music.SONG_FAILED if key=='fail-song' else music.BAD_OUTPUT)
            self.assertNotIn('SECRET', str(result))
            self.assertFalse({'bytes','sha256','frames'} & result.keys())
            self.request(url + '/outputs/0', status=404)

    def test_restart_reconciles_completed_song_no_repeat_while_other_models_wait(self):
        request = dict(SPEC, lyrics='(original lyrics)\n风和晨光', seed=987)
        self.put(request, path=URL)
        self.put()
        video_url = '/v1/jobs/' + VIDEO_ID
        self.put(VIDEO, path=video_url)
        # Emulate a dead worker just after the guard released the GPU.
        with patch.object(worker, 'store_media', side_effect=RuntimeError('lost publish')):
            with self.assertRaisesRegex(RuntimeError, 'lost publish'):
                self.run_step()
        folder = self.work()
        self.assertEqual((folder/'input/lyrics.txt').read_text(), request['lyrics'])
        self.assertEqual(self.request(URL)['phase'], 'song')
        self.assertEqual(self.request()['status'], 'queued')
        self.assertEqual(self.request(video_url)['status'], 'queued')
        self.run_step()
        self.assertEqual(self.request(URL)['status'], 'succeeded')
        self.assertEqual((folder/'started').read_text(), 'check\nsong\n')
        self.assertEqual(self.request()['status'], 'queued')
        self.assertEqual(self.complete()['status'], 'succeeded')
        self.assertEqual(self.request(video_url)['status'], 'queued')
        with patch.object(worker, 'prepare'), patch.object(worker, 'invoke', side_effect=TimeoutError):
            self.run_step()
        self.assertEqual(self.request(video_url)['phase'], 'manual_check')

    def test_unknown_release_blocks_queue_and_checks_old_job_after_restart(self):
        self.put(dict(SPEC, prompt='hold'), path=URL)
        self.put()
        self.run_step()
        self.run_step()
        self.assertEqual(self.request(URL)['phase'], 'manual_check')
        self.assertEqual(self.request()['status'], 'queued')
        self.assertEqual((self.work()/'started').read_text(), 'check\nsong\n')
        (self.ace/'hold').unlink()
        self.run_step()
        self.assertEqual(self.request(URL)['status'], 'succeeded')
        self.assertEqual((self.work()/'started').read_text(), 'check\nsong\n')

    def test_changed_launcher_is_not_executed(self):
        self.put(SPEC, path=URL)
        (self.ace/'tools/runner_v2.py').write_text('raise AssertionError')
        self.run_step()
        self.assertEqual(self.request(URL)['error_code'], music.UNAVAILABLE)
        self.assertFalse(self.work().exists())
