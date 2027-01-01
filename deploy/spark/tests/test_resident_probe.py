"""Exercise the in-container reuse loop with isolated paths and a synthetic sampler."""
from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as Obj
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).resolve().parents[3] / 'tools/image/providers/spark_profile/edit_probe.py'
CACHE_OBJECT = 'model/fwd/test.o'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def save(path, value):
    Path(path).write_text(json.dumps(value))


def load(path):
    return json.loads(Path(path).read_text())


def fixture(prompt, reference=None):
    refs = [digest(reference)] if reference else []
    text = len(prompt) + 768 * len(refs)
    used = text + 1200 + 768 * len(refs)
    spec = dict(task='edit' if refs else 'create', native=True, width=960, height=1280,
                prompt_sha256=digest(prompt.encode()), references_sha256=refs,
                dtype='bfloat16', heads=56, head_dim=128, target_rows=1200,
                reference_sizes=[[768, 1024]] * len(refs), vae_reference_grids=[[64, 48]] * len(refs),
                qwen_image_grid_thw=[[1, 64, 48]] * len(refs), image_tokens_each=[768] * len(refs),
                qwen_image_tokens=768 * len(refs), vae_reference_rows=768 * len(refs),
                variants=[dict(name='refiner', bounds=[0, text, text]),
                          dict(name='main', bounds=[0, used, ((used + 15) // 16) * 16 + 16])])
    if refs:
        spec['reference_sha256'] = refs[0]
    return spec


class ResidentProbeTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.inbox = self.root / 'in'
        self.out = self.root / 'out'
        self.first = self.root / 'first'
        for folder in (self.inbox, self.out, self.first):
            folder.mkdir()
        self.generated = []
        self.bad = None
        self.seen = set()
        self.loads = 0
        test = self

        class Cache:
            cache_path = test.root / 'cache/model/fwd'

            def _key_to_hash(self, key):
                return key

            def __contains__(self, key):
                if key != 'test':
                    raise RuntimeError('mocked image_audit rejected unwarmed key')
                return True

        class Generator:
            def generate(self, sampling_params_kwargs, external_trace_header):
                params = sampling_params_kwargs
                n = len(test.generated)
                test.generated.append(params)
                batch = Obj(**params)
                output = Path(params['output_path'])
                test.assertFalse((output / 'smoke.json').exists())
                if n and test.bad in ('prompt', 'image_path', 'request_id'):
                    setattr(batch, test.bad, test.generated[n-1][test.bad])
                if n and test.bad == 'reference':
                    Path(params['image_path'][0]).write_bytes(b'changed')
                shape = dict(width=960, height=1280, output_width=None, output_height=None,
                             video_latent_h=80, video_latent_w=60, video_latent_t=1, audio_latent_t=0)
                plan = Obj(shape=shape, seed=batch.seed)
                grids = [[64, 48]] if params['image_path'] else []
                for _ in range(2):  # one real draw plus a read of the same cached draw
                    test.noise.minimax_h3_image_noise(batch, plan, None, reference_grids=grids)
                if not n or test.bad != 'nohit':
                    for _ in range(2):
                        key = 'unknown' if n and test.bad == 'miss' else 'test'
                        test.assertIn(key, Cache())
                if n and test.bad == 'proof':
                    source = test.first / 'sampling-42.json'
                    (output / source.name).write_bytes(source.read_bytes())
                (output / params['output_file_name']).write_bytes(b'synthetic output')
                return object()

        def draw(batch, plan, server_args, *, reference_grids):
            if batch.request_id not in self.seen:
                for grid in [[80, 60], *reference_grids]:
                    tensor = Obj(shape=(1, 24, 1, *grid))
                    self.noise.minimax_h3_patchify_video_latent(tensor, patch_size=[1, 2, 2])
                self.seen.add(batch.request_id)
            return Obj(target_rows=Obj(shape=(1200, 96)), reference_grids=reference_grids)

        def main():
            self.loads += 1
            Generator().generate(dict(seed=42, prompt='stale', prompt_path='foreign', image_path=['foreign'],
                                      output_file_name='stale.png', output_path='stale'))

        def geometry(args, *, sampling):
            image = Path(args.reference[0]).read_bytes() if args.reference else None
            self.assertTrue(args.native)
            self.assertFalse(args.reference_mode)
            spec = fixture(sampling['prompt'], image)
            if self.bad == 'grid':
                spec['vae_reference_grids'][0].reverse()
            save(args.output, spec)

        self.noise = Obj(minimax_h3_image_noise=draw, minimax_h3_patchify_video_latent=lambda *a, **k: None)
        virtual = {'/fa4-warm.json': self.root / 'warm.json', '/run-output': self.first,
                   '/run-output/sampling.json': self.first / 'sampling.json', '/reference.png': self.root / 'ref'}
        self.enterContext(patch.dict(sys.modules, {
            'fa4_2k_probe': Obj(cache_root=lambda: self.root / 'cache', file_digest=lambda p: digest(p.read_bytes()),
                                install_cache_trace=None, image_audit=lambda: None, IMAGE_AUDIT_ENV='H3_IMAGE_FA4_AUDIT',
                                read_json=lambda p: load(virtual.get(p, p)), write_json=save),
            'sglang.cli.main': Obj(main=main),
            'sglang.kernels.jit.cute_aot_cache': Obj(JITPersistentCache=Cache),
            'sglang.multimodal_gen.runtime.entrypoints.diffusion_generator': Obj(DiffGenerator=Generator),
            'sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3':
                Obj(image_noise=self.noise),
        }))
        self.enterContext(patch.dict(os.environ, H3_RESIDENT='1', H3_ONCE_COUNT='1', H3_ONCE_SEED='42',
                                     H3_NATIVE_SIZE='960x1280', CUDA_LAUNCH_BLOCKING='1'))
        os.environ.pop('H3_REFERENCE_INPUTS', None)
        self.enterContext(patch.object(sys, 'argv', ['probe', 'series', '--']))
        self.enterContext(redirect_stdout(io.StringIO()))
        spec = importlib.util.spec_from_file_location('resident_probe', SOURCE)
        self.probe = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.probe)
        self.probe.Path = lambda p: Path(virtual.get(p, p))
        self.probe.RESIDENT_IN, self.probe.RESIDENT_OUT = self.inbox, self.out
        self.probe.geometry = geometry
        self.stage(0, 'first')

    def stage(self, index, prompt, reference=None, seed=42):
        if not index:
            save(self.first / 'sampling.json', dict(prompt=prompt))
            save(self.root / 'warm.json', dict(geometry=fixture(prompt, reference), objects={CACHE_OBJECT: {}}))
            if reference:
                (self.root / 'ref').write_bytes(reference)
            return
        folder = self.inbox / str(index)
        folder.mkdir()
        if reference:
            (folder / 'reference.png').write_bytes(reference)
        save(folder / 'request.json', dict(prompt=prompt, seed=seed,
                                           referenceSha256=digest(reference) if reference else None))
        (folder / 'ready').touch()

    def test_same_generator_independent_prompts_inputs_seeds_noise_and_cache_proofs(self):
        self.stage(1, 'modify', b'one')
        self.stage(2, 'change again', b'two', seed=21)
        self.stage(3, 'new creation')
        self.stage(4, 'out of window')

        def acknowledge(_):
            self.assertEqual(load(self.out / '3/smoke.json')['residentIndex'], 3)
            self.assertFalse((self.out / '4').exists())
            (self.inbox / 'stop').touch(exist_ok=False)

        with patch.object(self.probe.time, 'sleep', side_effect=acknowledge) as wait:
            self.probe.run_series()
        wait.assert_called_once()
        self.assertEqual(self.loads, 1)
        self.assertEqual([p['prompt'] for p in self.generated], ['first', 'modify', 'change again', 'new creation'])
        self.assertEqual(len(self.seen), 4)
        for i, ref in enumerate([None, b'one', b'two', None]):
            params = self.generated[i]
            out = self.out / str(i) if i else self.first
            proof = load(out / 'smoke.json')
            self.assertEqual(proof['cacheHits'], [CACHE_OBJECT])
            self.assertEqual(proof['slot'], 1)
            self.assertEqual(proof['residentIndex'], i)
            self.assertEqual(proof['promptSha256'], digest(params['prompt'].encode()))
            self.assertEqual(proof['referenceSha256'], digest(ref) if ref else None)
            self.assertEqual(proof['sampling']['requestId'], params['request_id'])
            self.assertEqual(proof['sampling']['references_sha256'], [digest(ref)] if ref else [])
            self.assertEqual(proof['sampling']['seed'], 21 if i == 2 else 42)
            self.assertIsNone(params['prompt_path'])
            self.assertEqual(params['image_path'], [str(self.inbox / str(i) / 'reference.png')] if ref else None)
            self.assertFalse((out / 'smoke.part').exists())
            self.assertEqual(len((out / 'cache-hits.jsonl').read_text().splitlines()), 1)

    def test_stop_takes_precedence_over_ready_and_the_first_edit_keeps_its_receipt(self):
        self.stage(0, 'first edit', b'base')
        self.stage(1, 'must not run')
        (self.inbox / 'stop').touch()
        self.probe.run_series()
        self.assertEqual(len(self.generated), 1)
        self.assertEqual(load(self.first / 'smoke.json')['referenceSha256'], digest(b'base'))
        self.assertFalse((self.out / '1').exists())

    def test_timeout_requires_no_second_dispatch(self):
        with patch.object(self.probe.time, 'monotonic', side_effect=[1, 301]):
            self.assertIsNone(self.probe.next_resident(1))

    def test_last_receipt_wait_expires_even_if_host_does_not_acknowledge(self):
        with patch.object(self.probe.time, 'monotonic', side_effect=[1, 180, 181]), \
                patch.object(self.probe.time, 'sleep') as wait:
            self.probe.wait_resident_stop()
        wait.assert_called_once()

    def test_bad_inbox_rejected(self):
        self.stage(1, 'new')
        path = self.inbox / '1/request.json'
        valid = load(path)
        for extra in [dict(seed=True), dict(seed=0), dict(prompt=''), dict(output_path='..')]:
            save(path, dict(valid, **extra))
            with self.assertRaises(ValueError):
                self.probe.next_resident(1)
        path.unlink()
        path.symlink_to(self.first / 'sampling.json')
        with self.assertRaises(ValueError):
            self.probe.next_resident(1)

    def test_no_implicit_series_or_reference_upgrade(self):
        with patch.dict(os.environ, H3_ONCE_COUNT='2'):
            with self.assertRaisesRegex(ValueError, 'unsupported resident'):
                self.probe.run_series()
        self.assertFalse(self.generated)

    def check_failure(self, fault):
        self.stage(1, 'edit', b'reference')
        self.bad = fault
        with self.assertRaises((ValueError, RuntimeError, FileNotFoundError)):
            self.probe.run_series()
        self.assertEqual(self.loads, 1)
        self.assertTrue((self.first / 'smoke.json').exists())
        self.assertFalse((self.out / '1/smoke.json').exists())


def failure_case(name):
    def test(self):
        self.check_failure(name)
    return test


for fault in ('prompt', 'image_path', 'request_id', 'reference', 'grid', 'miss', 'nohit', 'proof'):
    setattr(ResidentProbeTests, 'test_rejects_stale_or_invalid_' + fault, failure_case(fault))


if __name__ == '__main__':
    unittest.main()
