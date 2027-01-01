"""Offline H3 rollout, capability checks and host replacement with temporary state."""
from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import install_host as host
import provision
import store


OFF = dict(version=1, create=[], edit=[], multi=[])
PORTRAIT = dict(version=1, create=['1536x2048'], edit=['1536x2048', '864x1536'], multi=[])
ONE_K = ['1024x1024', '960x1280', '1280x960', '864x1536', '1536x864']
TWO_K = ['2048x2048', '1536x2048', '2048x1536', '1152x2048', '2048x1152']
FULL = dict(version=1, create=ONE_K + TWO_K, edit=ONE_K + TWO_K, multi=ONE_K + TWO_K)
REFERENCE_FULL = dict(version=1, sizes=ONE_K + TWO_K)
REFERENCE_OFF = dict(version=1, sizes=[])
COMPAT = dict(version=1, create=TWO_K, edit=['864x1536'] + TWO_K, multi=['864x1536'] + TWO_K)
NAME = 'test.private.ts.net'
CONFIG = dict(endpoint='https://' + NAME + ':9443', token='a'*64, userId='owner', instanceId='b'*32)


class H3Release(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name).resolve()
        self.current = self.home / 'current'
        self.current.mkdir()
        self.staging = self.home / 'next'
        self.staging.mkdir()
        (self.staging / 'store.py').write_bytes((provision.HERE / 'store.py').read_bytes())

    def stage(self, payload, reference=REFERENCE_OFF):
        with redirect_stdout(io.StringIO()):
            host.stage_h3(self.staging, self.current, payload)
        env = self.staging / 'h3-image.env'
        self.assertEqual(env.stat().st_mode & 0o777, 0o600)
        assignments = shlex.split(env.read_text())
        self.assertEqual(len(assignments), 2)
        settings = dict(line.split('=', 1) for line in assignments)
        self.assertEqual(set(settings), {'OPENNOVA_H3_IMAGE', 'OPENNOVA_H3_IMAGE_REFERENCE'})
        self.assertEqual(json.loads(settings['OPENNOVA_H3_IMAGE_REFERENCE']), reference)
        with patch.dict(os.environ, settings):
            self.assertEqual(store.h3_reference_capabilities(), reference)
            return store.h3_capabilities()

    def test_only_explicit_approval_enables_sizes_and_updates_preserve_selection(self):
        self.assertEqual(self.stage({}), OFF)
        env = self.staging / 'h3-image.env'
        env.unlink()
        self.assertEqual(self.stage({'h3Image': PORTRAIT}), PORTRAIT)
        env.rename(self.current / env.name)
        self.assertEqual(self.stage({}), PORTRAIT)
        env.unlink()
        self.assertEqual(self.stage({'h3Image': OFF}), OFF)
        self.assertIn('1536x2048', (self.current / env.name).read_text())

    def test_single_line_upgrade_and_independent_reference_enable_preserve_revoke(self):
        previous = self.current / 'h3-image.env'
        previous.write_text("OPENNOVA_H3_IMAGE='" + store.encode(PORTRAIT) + "'\n")
        previous.chmod(0o600)
        env = self.staging / previous.name
        self.assertEqual(self.stage({}), PORTRAIT)
        env.unlink()
        self.assertEqual(self.stage({'h3ImageReference': REFERENCE_FULL}, REFERENCE_FULL), PORTRAIT)
        env.replace(previous)
        self.assertEqual(self.stage({'h3Image': OFF}, REFERENCE_FULL), OFF)
        env.replace(previous)
        self.assertEqual(self.stage({}, REFERENCE_FULL), OFF)
        env.replace(previous)
        self.assertEqual(self.stage({'h3ImageReference': REFERENCE_OFF}), OFF)
        self.assertIn('960x1280', previous.read_text())

    def test_reference_configuration_rejects_duplicate_and_untrusted_assignments(self):
        previous = self.current / 'h3-image.env'
        native = "OPENNOVA_H3_IMAGE='" + store.encode(FULL) + "'\n"
        reference = "OPENNOVA_H3_IMAGE_REFERENCE='" + store.encode(REFERENCE_FULL) + "'\n"
        for suffix in (reference * 2, native, reference + "EXTRA='ignored'\n",
                       "OPENNOVA_H3_IMAGE_REFERENCE='{\"version\":1,\"sizes\":[],\"sizes\":[]}'\n"):
            previous.write_text(native + suffix)
            previous.chmod(0o600)
            with self.subTest(suffix=suffix), self.assertRaisesRegex(RuntimeError, 'H3 image configuration'):
                self.stage({'h3Image': OFF})
            self.assertFalse((self.staging / previous.name).exists())

    def test_unsafe_existing_release_is_never_imported(self):
        previous = self.current / 'h3-image.env'
        previous.symlink_to(self.staging / 'store.py')
        with self.assertRaisesRegex(RuntimeError, 'Unsafe H3'):
            self.stage({})
        previous.unlink()
        previous.write_text("OPENNOVA_H3_IMAGE='{}'\nOPENNOVA_SPARK_DATA='/tmp'\n")
        previous.chmod(0o600)
        with self.assertRaisesRegex(RuntimeError, 'Unexpected H3'):
            self.stage({})
        self.assertFalse((self.staging / previous.name).exists())

    def test_only_stage_accepts_complete_allowlist_and_rejects_before_pairing(self):
        with patch.object(provision, 'identity') as identity, redirect_stderr(io.StringIO()):
            for command, policy in (('--check', PORTRAIT), ('--activate', OFF), ('--stage', {'version': 1}),
                                    ('--stage', OFF | {'create': ['888x1184']})):
                with patch.object(sys, 'argv', ['provision.py', command, '--h3-image', json.dumps(policy)]), \
                        self.assertRaises(SystemExit):
                    provision.main()
            identity.assert_not_called()

    def test_reference_switch_requires_stage_and_valid_versioned_sizes(self):
        with patch.object(provision, 'identity') as identity, redirect_stderr(io.StringIO()):
            for command, policy in (('--check', REFERENCE_FULL), ('--funnel-on', REFERENCE_OFF),
                                    ('--stage', OFF), ('--stage', dict(version=True, sizes=[])),
                                    ('--stage', dict(version=1, sizes=['960x1280'] * 2)),
                                    ('--stage', dict(version=1, sizes=['960X1280']))):
                with self.subTest(command=command, policy=policy), self.assertRaises(SystemExit), \
                        patch.object(sys, 'argv', ['provision.py', command, '--h3-image-reference', json.dumps(policy)]):
                    provision.main()
            identity.assert_not_called()

    def test_reference_only_stage_leaves_native_policy_unspecified(self):
        reference = dict(version=1, sizes=['960x1280'])
        with (patch.object(provision, 'remote_action') as send, patch.object(provision, 'probe') as probe,
              patch.object(provision, 'identity', return_value=(CONFIG['endpoint'], 'c'*64)),
              patch.object(provision, 'pairing', return_value=CONFIG), patch.object(os, 'umask'),
              patch.object(sys, 'argv', ['provision.py', '--stage', '--h3-image-reference', json.dumps(reference)])):
            provision.main()
            payload, = send.call_args.args
            self.assertNotIn('h3Image', payload)
            self.assertEqual(self.stage(payload, reference), OFF)
            self.assertIsNone(probe.call_args.kwargs['expected_h3'])
            self.assertEqual(probe.call_args.kwargs['expected_h3_reference'], reference)

    def test_payload_includes_profile_and_shared_listeners_but_no_credentials(self):
        with (patch.object(provision, 'remote_action') as send, patch.object(provision, 'probe') as check,
              patch.object(provision, 'identity', return_value=(CONFIG['endpoint'], 'c'*64)),
              patch.object(provision, 'pairing', return_value=CONFIG), patch.object(os, 'umask'),
              patch.object(sys, 'argv', ['provision.py', '--stage', '--h3-image', json.dumps(FULL),
                                         '--h3-image-reference', json.dumps(REFERENCE_FULL)])):
            provision.main()
            self.assertEqual(check.call_args.kwargs['expected_h3'], FULL)
            self.assertEqual(check.call_args.kwargs['expected_h3_reference'], REFERENCE_FULL)
            self.assertTrue(check.call_args.kwargs['require_h3'])
            payload, = send.call_args.args
            self.assertEqual(payload['h3Image'], FULL)
            self.assertEqual(payload['h3ImageReference'], REFERENCE_FULL)
            self.assertEqual(self.stage(payload, REFERENCE_FULL), FULL)
            (self.staging / 'h3-image.env').rename(self.current / 'h3-image.env')
            self.assertEqual(self.stage({}, REFERENCE_FULL), FULL)
            self.assertNotIn(CONFIG['token'], json.dumps(payload))
            self.assertIn('image/spark_profile/edit_probe.py', payload['files'])
            for service in (host.SERVICES[0], host.SERVICES[2]):
                self.assertIn('EnvironmentFile=%h/opennova-api/current/h3-image.env', payload['files'][service])
            provision.install(CONFIG, 'c'*64)
            self.assertNotIn('h3Image', send.call_args.args[0])
            self.assertNotIn('h3ImageReference', send.call_args.args[0])

    def test_legacy_pairing_allowed_and_stage_verifies_active_list(self):
        info = dict(version=1, instanceId=CONFIG['instanceId'], userId='owner', models=[store.MODEL])

        def probe(**kwargs):
            with patch.object(provision.http.client, 'HTTPSConnection') as conn, redirect_stdout(io.StringIO()):
                conn.return_value.getresponse.side_effect = [
                    Mock(status=401), Mock(status=200, read=lambda _: json.dumps(info)),
                    Mock(status=200, read=lambda _: '{"availableKiB":123}')]
                provision.probe(CONFIG, **kwargs)

        probe()
        with self.assertRaisesRegex(RuntimeError, 'Missing H3'):
            probe(require_h3=True)
        info['h3Image'] = OFF
        with self.assertRaisesRegex(RuntimeError, 'differs'):
            probe(expected_h3=PORTRAIT)
        info['h3Image'] = PORTRAIT
        probe(expected_h3=PORTRAIT)
        with self.assertRaisesRegex(RuntimeError, 'Missing H3 native'):
            probe(require_h3=True)
        info.update(h3Image=COMPAT, h3ImageNative=FULL)
        probe(expected_h3=FULL, require_h3=True)
        with self.assertRaisesRegex(RuntimeError, 'differs'):
            probe(expected_h3=COMPAT)
        probe(expected_h3_reference=REFERENCE_OFF)
        with self.assertRaisesRegex(RuntimeError, 'differs'):
            probe(expected_h3_reference=REFERENCE_FULL)
        info['h3ImageReference'] = REFERENCE_FULL
        probe(expected_h3_reference=REFERENCE_FULL)
        with self.assertRaisesRegex(RuntimeError, 'differs'):
            probe(expected_h3_reference=REFERENCE_OFF)
        info['h3ImageReference'] = REFERENCE_OFF
        with self.assertRaisesRegex(RuntimeError, 'Empty H3'):
            probe()
        for invalid in (None, {}, [], {'version': 2, 'sizes': ['960x1280']}, FULL):
            info['h3ImageReference'] = invalid
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'Invalid H3 reference'):
                probe()

    def test_check_reports_full_mixed_allowlist_without_deployment(self):
        mixed = dict(version=1, create=['864x1536', '2048x2048'], edit=['960x1280', '864x1536'], multi=['1280x960'])
        legacy = dict(version=1, create=['2048x2048'], edit=['864x1536'], multi=[])
        info = dict(version=1, instanceId=CONFIG['instanceId'], userId='owner', models=[store.MODEL],
                    h3Image=legacy, h3ImageNative=mixed, h3ImageReference=REFERENCE_FULL)
        with (patch.object(provision, 'remote_action') as send, patch.object(os, 'umask'),
              patch.object(provision, 'identity', return_value=(CONFIG['endpoint'], 'c'*64)),
              patch.object(provision, 'pairing', return_value=CONFIG),
              patch.object(provision.http.client, 'HTTPSConnection') as conn,
              patch.object(sys, 'argv', ['provision.py', '--check']), redirect_stdout(io.StringIO()) as output):
            conn.return_value.getresponse.side_effect = [
                Mock(status=401), Mock(status=200, read=lambda _: json.dumps(info)),
                Mock(status=200, read=lambda _: '{"availableKiB":123}')]
            provision.main()
            send.assert_not_called()
            self.assertIn(json.dumps(mixed), output.getvalue())
            self.assertIn(json.dumps(REFERENCE_FULL), output.getvalue())

    def test_bad_native_field_never_falls_back_and_invalid_legacy_projection_fails(self):
        for invalid in (None, {}, [], FULL | {'version': True}, FULL | {'multi': ['960x1280'] * 2},
                        FULL | {'create': ['888x1184']}):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'Invalid H3'):
                provision.checked_h3(dict(h3Image=COMPAT, h3ImageNative=invalid), False)
        for response in (dict(h3ImageNative=FULL), dict(h3Image=FULL), dict(h3Image=OFF, h3ImageNative=FULL),
                         dict(h3Image=FULL, h3ImageNative=FULL),
                         dict(h3Image=OFF | {'create': ['864x1536']})):
            with self.subTest(response=response), self.assertRaises(RuntimeError):
                provision.checked_h3(response, False)

    def test_failed_service_check_restores_previous_policy_and_pairing(self):
        self.verify_rollback('gateway down')

    def test_unconfirmed_resident_cleanup_keeps_installed_host(self):
        self.verify_rollback('resident session cleanup unconfirmed', outstanding=True)

    def verify_rollback(self, error, outstanding=False):
        data = self.home / 'data'
        units = self.home / 'units'
        units.mkdir()
        store.initialize(data)
        if outstanding:
            (data / 'work').mkdir()
            (data / 'work/.h3-resident').touch()
        auth = provision.auth_record(CONFIG, 'c'*64)
        (data / 'auth.json').write_text(json.dumps(auth))
        (self.home / 'h3-image-deploy/build').mkdir(parents=True)
        for service in host.SERVICES:
            (self.current / service).write_text('previous')
            (units / service).write_text('previous')
        self.stage({'h3Image': PORTRAIT, 'h3ImageReference': REFERENCE_FULL}, REFERENCE_FULL)
        policy = self.current / 'h3-image.env'
        (self.staging / policy.name).rename(policy)
        original = policy.read_bytes()
        status = json.dumps(dict(Self={'DNSName': NAME}, CertDomains=[NAME]))
        serve = json.dumps({'TCP': {'9443': {'HTTPS': True}},
                            'Web': {NAME + ':9443': {'Handlers': {'/': {'Proxy': host.TARGET}}}}})

        def run(*args):
            return {'tailscale': status if args[1] == 'status' else serve,
                    'python3': '', 'ss': '127.0.0.1:18180'}[args[0]]

        with (patch.object(Path, 'home', return_value=self.home),
              patch.multiple(host, ROOT=self.home, UNITS=units, run=run, ctl=Mock(return_value='active'),
                             gateway_check=Mock(side_effect=[RuntimeError('gateway down'), None]),
                             preflight_veda=Mock(), preflight_music=Mock()),
              patch.object(host.time, 'sleep'), redirect_stdout(io.StringIO()),
              self.assertRaisesRegex(RuntimeError, error)):
            host.deploy(dict(endpoint=CONFIG['endpoint'], auth=auth, files=provision.bundle(), h3Image=OFF,
                             h3ImageReference=REFERENCE_OFF))
        self.assertEqual(policy.read_bytes(), original)
        self.assertEqual(json.loads((data / 'auth.json').read_text()), auth)
        self.assertTrue(all((units / service).read_text() == 'previous' for service in host.SERVICES))


if __name__ == '__main__':
    unittest.main()
