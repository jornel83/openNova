"""Exercise the common Spark connection policy without a network or GPU."""
import io
import json
import subprocess
import unittest
from unittest.mock import Mock, patch, call

from tools import spark_transport as transport
from tools.spark_transport import SparkError


class CommunicationTests(unittest.TestCase):
    def setUp(self):
        self.sleep = self.enterContext(patch.object(transport.time, 'sleep'))
        self.ssh = self.enterContext(patch.object(transport.subprocess, 'run'))
        self.enterContext(patch.object(transport, '_DEADLINE', None))
        self.timeout = SparkError('spark_connection_timeout', retryable=True, before_dispatch=True)
        self.absent = dict(id='origin', status='missing', absent=True)

    def test_timeout_then_success_and_no_body_on_probe(self):
        failed = subprocess.CompletedProcess([], 255, b'', b'ssh: connect to host test port 22: Operation timed out\n')
        online = subprocess.CompletedProcess([], 0, b'{}', b'')
        self.ssh.side_effect = [failed, online]
        submit = Mock(return_value={'id':'origin'})
        result = transport.dispatch('test', submit)
        self.assertEqual(result['id'], 'origin')
        submit.assert_called_once_with()
        self.sleep.assert_called_once_with(1)
        for c in self.ssh.call_args_list:
            self.assertIn('ConnectTimeout=30', c.args[0])
            self.assertIn('BatchMode=yes', c.args[0])
            self.assertEqual(c.kwargs['input'], b'')

    def test_four_failed_probes_no_request_sent(self):
        probe, send = Mock(side_effect=self.timeout), Mock()
        with self.assertRaises(SparkError) as caught:
            transport.dispatch('test', send, probe=probe)
        self.assertEqual(probe.call_count, 4)
        send.assert_not_called()
        self.assertEqual(self.sleep.call_args_list, [call(1), call(2), call(4)])
        self.assertTrue(caught.exception.before_dispatch)
        self.assertEqual(caught.exception.code, 'spark_connection_timeout')

    def test_ambiguous_upload_requires_positive_absence_and_same_id(self):
        for receipt in [dict(id='other', status='missing', absent=True), dict(id='origin', status='missing'),
                        dict(id='origin', status='missing', absent='true'), None]:
            send = Mock(side_effect=OSError('lost reply'))
            with self.assertRaisesRegex(SparkError,'spark_submit_unconfirmed') as error:
                transport.dispatch('test', send, probe=Mock(), task_id='origin', lookup=lambda: receipt)
            self.assertFalse(error.exception.before_dispatch)
            send.assert_called_once_with()

    def test_reconcile_by_original_id_before_retry(self):
        send = Mock(side_effect=[OSError('lost reply'),OSError('reset'),{'id':'origin'}])
        lookup = Mock(side_effect=[self.timeout, self.absent, self.absent])
        self.assertEqual(transport.dispatch('test', send, probe=Mock(), task_id='origin', lookup=lookup),
                         {'id':'origin'})
        self.assertEqual(send.call_count,3)
        self.assertEqual(lookup.call_count,3)
        for status in ('submitted','running','failed','completed'):
            send = Mock(side_effect=OSError('lost reply'))
            receipt = dict(id='origin', status=status)
            self.assertIs(transport.dispatch('test', send, probe=Mock(), task_id='origin', lookup=lambda:receipt),receipt)
            send.assert_called_once_with()

    def test_three_retries_after_missing_no_fifth_submission(self):
        send = Mock(side_effect=self.timeout)
        lookup = Mock(return_value=self.absent)
        with self.assertRaises(SparkError) as caught:
            transport.dispatch('test', send, probe=Mock(), task_id='origin', lookup=lookup)
        self.assertTrue(caught.exception.before_dispatch)
        self.assertEqual(lookup.call_count,4)
        self.assertEqual(send.call_count,4)

    def test_later_failure_cannot_disprove_a_delayed_earlier_dispatch(self):
        for probe in (Mock(side_effect=[{}, SparkError('spark_auth_failed')]), Mock()):
            send = Mock(side_effect=[OSError('lost acknowledgement')] + [self.timeout]*3)
            with self.assertRaisesRegex(SparkError, 'spark_submit_unconfirmed') as caught:
                transport.dispatch('test', send, probe=probe, task_id='origin', lookup=lambda:self.absent)
            self.assertFalse(caught.exception.before_dispatch)

    def test_disconnected_lookup_does_not_authorize_a_second_send(self):
        lookup = Mock(side_effect=self.timeout)
        send = Mock(side_effect=OSError('lost reply'))
        with self.assertRaisesRegex(SparkError, 'spark_submit_unconfirmed'):
            transport.dispatch('test', send, probe=Mock(), task_id='origin', lookup=lookup)
        self.assertEqual(lookup.call_count,4)
        send.assert_called_once_with()

    def test_provider_assigned_id_post_is_not_repeated_after_timeout(self):
        self.ssh.side_effect=subprocess.TimeoutExpired('ssh', 105)
        with self.assertRaisesRegex(SparkError,'spark_submit_unconfirmed'):
            transport.dispatch('test',lambda:transport.run_ssh('test','submit',body=b'private'),probe=Mock())
        self.ssh.assert_called_once()
        send=Mock(side_effect=[self.timeout,{'id':'ack'}])
        self.assertEqual(transport.dispatch('test',send,probe=Mock()),{'id':'ack'})

    def test_denied_or_invalid_host_does_not_retry_or_copy_diagnostics(self):
        self.ssh.return_value=subprocess.CompletedProcess([],255,b'',b'private: Permission denied (publickey).')
        with self.assertRaisesRegex(SparkError,'^spark_auth_failed$') as error:
            transport.dispatch('test',Mock())
        self.assertTrue(error.exception.before_dispatch)
        self.ssh.assert_called_once()
        with self.assertRaisesRegex(SparkError,'spark_invalid_host'):
            transport.run_ssh('-invalid','read')
        self.ssh.assert_called_once()
        self.sleep.assert_not_called()

    def test_partial_download_is_rewound(self):
        output=io.BytesIO()
        def transfer():
            if try_read.call_count == 1:
                output.write(b'partial data')
                raise OSError('disconnect')
            output.write(b'whole')
        try_read=Mock(side_effect=transfer)
        transport.read(try_read,output=output)
        self.assertEqual(output.getvalue(),b'whole')

    def test_child_deadline_caps_slow_connections_and_preserves_unknown(self):
        with patch.object(transport,'_DEADLINE',1), patch.object(transport.time,'monotonic',return_value=2):
            with self.assertRaisesRegex(SparkError, 'spark_connection_timeout'):
                transport.dispatch('test',Mock())
            self.ssh.assert_not_called()

    def test_events_are_bounded_and_private(self):
        buf=io.StringIO()
        with patch.object(transport,'_BRIDGE',True), patch('sys.stderr',buf):
            transport.dispatch('test',Mock(return_value={}),probe=Mock(side_effect=[OSError('/private'),None]))
        self.assertNotIn('private',buf.getvalue())
        events=[json.loads(line.removeprefix('OPENNOVA_SPARK ')) for line in buf.getvalue().splitlines()]
        self.assertEqual([event['phase'] for event in events],['connecting','retrying','connecting','submitting'])
        self.assertEqual(events[1]['attempt'],1)
