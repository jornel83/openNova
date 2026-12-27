"""Exercise single-dispatch Spark edit series with temporary journals and a fake worker."""
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
from tools import spark_transport
from tools.image.operations import MAX_INPUT_BYTES
from tools.image.providers import spark_provider as spark
from tools.image.schema import ContractError
from tools.image.tool import invoke


def digest(data):
    return hashlib.sha256(data).hexdigest()


class SparkSeriesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.png = []
        for color in ('red', 'blue', 'green', 'white'):
            image = Image.new('RGB', spark.NATIVE_SIZES[spark.SQUARE], color)
            image.paste('black', (0, 0, image.width // 2, image.height))
            data = BytesIO()
            image.save(data, 'PNG')
            cls.png.append(data.getvalue())
        cls.outputs = [dict(index=i, seed=42+i, bytes=len(data), sha256=digest(data))
                       for i, data in enumerate(cls.png)]

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.work = self.root / 'project'
        self.work.mkdir()
        self.state = self.root / 'state'
        self.ref = self.work / 'ref.png'
        Image.new('RGB', (400, 300), 'gray').save(self.ref)
        self.expected = {str(self.ref): digest(self.ref.read_bytes())}
        self.series = dict(taskId='h3-image-' + '7'*32, count=4, leaderOperationId='edit-0')
        self.binding = dict(projectId='project', requestId='request')
        self.args = dict(provider='spark', mode='edit', size=spark.SQUARE, references=[str(self.ref)],
                         width=400, height=300, prompt='Keep the composition.')
        self.enterContext(patch.dict(os.environ, OPENNOVA_SPARK_SSH_HOST='fake-gpu'))
        self.enterContext(patch.object(spark_transport, 'run_ssh', side_effect=AssertionError('live SSH')))
        self.submit = self.enterContext(patch.object(spark, 'submit', side_effect=self.start))
        self.status = self.enterContext(patch.object(spark, 'status', side_effect=self.poll))
        self.download = self.enterContext(patch.object(spark, 'download', side_effect=self.fetch))

    def call(self, index=0, *, operation=None, arguments=None, series=None, **extra):
        args = dict(self.args, outputPath=f'out-{index}.jpg')
        args.update(arguments or {})
        context = dict(base_dir=self.work, state_dir=self.state, operation_id=operation or f'edit-{index}',
                       binding=self.binding, expected_reference_hashes=self.expected, spark_edit_frame=True,
                       spark_series={**self.series, 'index': index, **(series or {})})
        context.update(extra)
        return invoke('image_generate', args, **context)

    def start(self, host, task, mode, prompt, ref, *, count):
        self.assertEqual((host, task, mode, count), ('fake-gpu', self.series['taskId'], 'edit', self.series['count']))
        self.remote = dict(id=task, mode=mode, count=count, status='queued',
                           promptSha256=digest(prompt.encode()), referenceSha256=digest(ref))
        return self.remote

    def poll(self, host, task):
        self.assertEqual((host, task), ('fake-gpu', self.series['taskId']))
        return self.remote

    def fetch(self, host, task, target, size, *, index):
        self.assertEqual((host, task, size), ('fake-gpu', self.series['taskId'], len(self.png[index])))
        target.write_bytes(self.png[index])

    def check_completed(self, result, index):
        self.assertEqual(result['status'], 'completed', result.get('error'))
        gen = result['generation']
        self.assertEqual((gen['taskId'], gen['seriesIndex'], gen['seriesCount'], gen['seed'], gen['remoteCalls']),
                         (self.series['taskId'], index, self.series['count'], 42+index, int(index == 0)))
        self.assertEqual(gen['sourceArtifact']['sha256'], self.outputs[index]['sha256'])
        self.assertEqual(result['artifact']['path'], str(self.work / f'out-{index}.jpg'))
        self.assertEqual((result['artifact']['width'], result['artifact']['height']), (400, 300))

    def test_progressive_follow_survives_restart_changed_host_and_removed_source(self):
        self.assertEqual(self.call()['status'], 'pending')
        self.ref.unlink()
        with patch.dict(os.environ, OPENNOVA_SPARK_SSH_HOST='other-gpu'):
            for i in range(4):
                self.remote.update(status='running', outputs=self.outputs[:i])
                self.assertEqual(self.call(i, recover_only=True)['status'], 'pending')
                self.remote.update(status='succeeded' if i == 3 else 'running', outputs=self.outputs[:i+1])
                done = self.call(i, recover_only=True)
                self.check_completed(done, i)
                self.assertEqual(self.call(i), done)
        self.assertEqual([c.kwargs['index'] for c in self.download.call_args_list], list(range(4)))
        self.submit.assert_called_once()

    def test_failed_series_keeps_published_prefix_and_never_submits_followers(self):
        self.call()
        self.remote.update(status='failed', reason='spark_image_memory_pressure', outputs=self.outputs[:2])
        self.check_completed(self.call(recover_only=True), 0)
        self.check_completed(self.call(1, recover_only=False), 1)
        for index in (2, 3):
            result = self.call(index, recover_only=True)
            self.assertEqual((result['status'], result['error']['code']), ('failed', 'spark_image_memory_pressure'))
            self.assertEqual(result['generation']['remoteCalls'], 0)
        self.submit.assert_called_once()
        self.assertEqual(self.download.call_count, 2)

    def test_lost_submission_and_download_do_not_repeat_submission(self):
        self.series['count'] = 2

        def lost(*args, **kwargs):
            self.start(*args, **kwargs)
            raise OSError('lost acceptance')

        self.submit.side_effect = lost
        first = self.call()
        self.assertEqual(first['error']['code'], 'spark_image_submit_unconfirmed')
        self.remote.update(status='succeeded', outputs=self.outputs[:2])
        self.download.side_effect = OSError('lost download')
        self.assertEqual(self.call()['status'], 'pending')
        self.download.side_effect = self.fetch
        for i in range(2):
            self.check_completed(self.call(i, recover_only=True), i)
        self.submit.assert_called_once()

    def test_crash_after_reservation_never_dispatches_on_replay(self):
        def interrupt(stage):
            if stage == 'after_reserve':
                raise KeyboardInterrupt

        with self.assertRaises(KeyboardInterrupt):
            self.call(hook=interrupt)
        self.remote = dict(id=self.series['taskId'], status='missing', absent=True)
        for index in (0, 1):
            self.assertEqual(self.call(index, recover_only=True)['status'], 'unknown')
        self.assertEqual(self.call()['status'], 'unknown')
        self.submit.assert_not_called()
        self.assertEqual(self.status.call_count, 2)

    def test_follow_interrupted_after_download_uses_local_file_only(self):
        self.series['count'] = 3
        self.call()
        self.remote.update(status='succeeded', outputs=self.outputs[:3])

        def interrupt(stage):
            if stage == 'after_response':
                raise KeyboardInterrupt

        with self.assertRaises(KeyboardInterrupt):
            self.call(2, recover_only=True, hook=interrupt)
        self.check_completed(self.call(2, recover_only=True), 2)
        self.submit.assert_called_once()
        self.status.assert_called_once()
        self.download.assert_called_once()

    def test_download_must_match_selected_slot_and_can_be_recovered(self):
        self.call()
        self.remote.update(status='succeeded', outputs=self.outputs)
        self.download.side_effect = lambda host, task, path, size, *, index: path.write_bytes(self.png[0])
        result = self.call(1, recover_only=True)
        self.assertEqual(result['error']['code'], 'spark_image_output_mismatch')
        self.assertEqual(result['generation']['status'], 'succeeded')
        self.assertFalse((self.work / 'out-1.jpg').exists())
        self.download.side_effect = self.fetch
        self.check_completed(self.call(1, recover_only=True), 1)
        self.submit.assert_called_once()

    def test_recovery_and_orphan_followers_never_start_a_series(self):
        with self.assertRaisesRegex(ContractError, 'image_operation_state_missing'):
            self.call(recover_only=True)
        with self.assertRaisesRegex(ContractError, 'image_operation_state_missing'):
            self.call(1)
        self.submit.assert_not_called()
        self.status.assert_not_called()
        self.call()
        self.remote.update(status='running', outputs=self.outputs[:2])
        self.check_completed(self.call(1, recover_only=True), 1)
        self.submit.assert_called_once()

    def test_before_dispatch_failure_keeps_zero_submissions(self):
        self.submit.side_effect = spark_transport.SparkError('spark_connection_timeout', before_dispatch=True)
        first = self.call()
        self.assertEqual(first['status'], 'failed')
        self.assertEqual((first['generation']['status'], first['generation']['remoteCalls']), ('not_submitted', 0))
        with self.assertRaisesRegex(ContractError, 'image_recovery_not_submitted'):
            self.call(1, recover_only=True)
        self.status.assert_not_called()

    def test_rejects_untrusted_or_malformed_series_context(self):
        for extra in ({'spark_edit_frame': False}, {'binding': {}}, {'series': {'taskId': 'bad'}},
                      {'series': {'index': True}}, {'series': {'index': 4}}, {'series': {'index': -1}},
                      {'series': {'index': 1}}, {'series': {'leaderOperationId': '../other'}},
                      {'series': {'count': 4.0}}, {'series': {'count': 1}}, {'series': {'count': 5}},
                      {'series': {'seed': 7}}, {'spark_series': []}):
            with self.subTest(extra=extra), self.assertRaisesRegex(ContractError, 'invalid_host_context'):
                self.call(**extra)
        with self.assertRaises(ContractError):
            self.call(arguments={'sparkSeries': self.series})
        self.submit.assert_not_called()

    def test_seed_is_valid_only_in_private_framed_edits(self):
        for seed in (True, False, None, 0, -1, 1.0, '1', 2_147_483_645):
            with self.subTest(seed=seed), self.assertRaisesRegex(ContractError, 'invalid_host_context'):
                self.call(spark_seed=seed)
        with self.assertRaisesRegex(ContractError, 'invalid_host_context'):
            self.call(spark_seed=5, spark_series=None, spark_edit_frame=False)
        for key in ('seed', 'sparkSeed'):
            with self.assertRaises(ContractError):
                self.call(arguments={key: 5})
        self.submit.assert_not_called()

    def test_seeded_followers_cannot_attach_to_a_legacy_leader_with_the_same_first_seed(self):
        self.call()
        for i in (0, 1):
            with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
                self.call(i, spark_seed=42, recover_only=True)
        self.remote['seed'] = 42
        self.assertEqual(self.call(recover_only=True)['error']['code'], 'spark_image_receipt_mismatch')
        self.submit.assert_called_once()
        self.status.assert_called_once()

    def test_seed_mismatch_in_leader_or_saved_generation_prevents_recovery(self):
        self.submit.side_effect = lambda *args, count, seed: dict(self.start(*args, count=count), seed=seed)
        self.assertEqual(self.call(spark_seed=1)['status'], 'pending')
        for i, kwargs in enumerate(({}, {'spark_seed': 2}), 1):
            with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
                self.call(i, recover_only=True, **kwargs)
        path = self.state / 'edit-0/operation.json'
        saved = json.loads(path.read_text())
        for bad in ({**saved, 'sparkSeed': True}, {**saved, 'generation': dict(saved['generation'], seed=1.0)}):
            path.write_text(json.dumps(bad))
            for index in (0, 3):
                with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
                    self.call(index, spark_seed=1, recover_only=True)
        self.submit.assert_called_once()
        self.status.assert_not_called()

    def test_followers_are_bound_to_the_leader_project_request_prompt_and_count(self):
        self.call()
        for n, extra in enumerate(({'binding': {**self.binding, 'projectId': 'other'}},
                                   {'binding': {**self.binding, 'requestId': 'other'}},
                                   {'arguments': {'prompt': 'different'}}, {'series': {'count': 2}},
                                   {'series': {'taskId': 'h3-image-'+'0'*32}},
                                   {'expected_reference_hashes': {str(self.ref): '1'*64}})):
            with self.subTest(extra=extra), self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
                self.call(1, operation=f'invalid-{n}', recover_only=True, **extra)
        self.submit.assert_called_once()
        self.status.assert_not_called()

    def test_series_identity_is_immutable_on_replay(self):
        self.call()
        self.call(1, recover_only=True)
        for extra in ({'series': {'index': 2}}, {'series': {'count': 2}}, {'spark_series': None},
                      {'series': {'taskId': 'h3-image-'+'0'*32}}, {'series': {'leaderOperationId': 'unrelated'}}):
            with self.subTest(extra=extra), self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
                self.call(1, recover_only=True, **extra)
        self.submit.assert_called_once()
        self.status.assert_called_once()

    def test_malformed_prefix_never_downloads_even_if_requested_index_looks_valid(self):
        self.call()
        first, second = self.outputs[:2]
        valid = self.remote.copy()
        bad_prefixes = [[first, {**second, **change}] for change in (
            {'seed': 42}, {'index': 0}, {'index': True}, {'sha256': 'not-a-hash'}, {'extra': True},
            {'bytes': True}, {'bytes': 0}, {'bytes': MAX_INPUT_BYTES + 1})]
        for invalid in ([{'status': 'succeeded', 'outputs': [first]}, {'status': 'queued', 'outputs': [first]},
                         {'count': 4.0}, {'count': 2},
                         {'id': 'h3-image-'+'0'*32}, {'promptSha256': '0'*64}, {'referenceSha256': '0'*64}]
                        + [{'outputs': value} for value in [None, {}, self.outputs+[first], *bad_prefixes]]):
            with self.subTest(invalid=invalid):
                self.remote = {**valid, 'status': 'running', **invalid}
                result = self.call(recover_only=True)
                self.assertEqual(result['status'], 'unknown')
                self.assertEqual(result['error']['code'], 'spark_image_receipt_mismatch')
        self.download.assert_not_called()
        self.submit.assert_called_once()

    def test_legacy_edit_has_unchanged_fingerprint_and_call_arguments(self):
        self.submit.side_effect = None
        self.submit.return_value = None
        result = self.call(spark_series=None)
        self.assertEqual(result['status'], 'unknown')
        self.assertNotIn('seriesIndex', result['generation'])
        self.assertNotIn('seed', result['generation'])
        self.assertEqual(self.submit.call_args.kwargs, {})
        record = json.loads((self.state / 'edit-0/operation.json').read_text())
        signature = [record['request'], str(self.work), self.binding, {'sparkEditFrame': True}]
        self.assertEqual(record['fingerprint'], digest(json.dumps(signature, sort_keys=True).encode()))
        with self.assertRaisesRegex(ContractError, 'operation_id_conflict'):
            self.call(recover_only=True)
        self.submit.assert_called_once()

    def test_cli_accepts_private_series_context_for_cached_followers_only(self):
        self.call()
        self.remote.update(status='succeeded', outputs=self.outputs)
        done = self.call(1, recover_only=True)
        context = dict(workspace=str(self.work), stateDir=str(self.state), operationId='edit-1',
                       binding=self.binding, expectedReferenceHashes=self.expected,
                       sparkEditFrame=True, sparkSeries={**self.series, 'index': 1})
        envelope = dict(tool='image_generate', arguments=dict(self.args, outputPath='out-1.jpg'), context=context)
        cmd = [sys.executable, '-I', '-B', Path(__file__).resolve().parents[1] / 'tool.py',
               '--request', '-', '--recover-only']
        with patch.dict(os.environ, PATH=str(self.root)):
            reply = subprocess.check_output(cmd, input=json.dumps(envelope), text=True, timeout=10)
            self.assertEqual(json.loads(reply)['result'], done)
            for seed, reason in ((42, 'operation_id_conflict'), (None, 'invalid_host_context'),
                                 (True, 'invalid_host_context')):
                context['sparkSeed'] = seed
                error = subprocess.run(cmd, input=json.dumps(envelope), text=True, capture_output=True, timeout=10)
                self.assertEqual(json.loads(error.stdout)['error']['code'], reason)
            del context['sparkSeed']
            context['sparkSeries'] = None
            invalid = subprocess.run(cmd, input=json.dumps(envelope), text=True, capture_output=True, timeout=10)
            self.assertEqual(json.loads(invalid.stdout)['error']['code'], 'invalid_host_context')
