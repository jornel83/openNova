"""Offline checks of the proposed access rules, without changing any network."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from guest_policy import fragment


class GuestPolicy(unittest.TestCase):
    def test_single_identity_single_port_and_negative_policy_tests(self):
        who = 'editor+qa@example.test'
        addresses = ['100.66.0.2', 'fd7a:115c:a1e0::10']
        result = fragment(who, addresses)
        self.assertEqual(result['grants'], [dict(src=[who], dst=addresses, ip=['tcp:9443'])])
        test, = result['tests']
        self.assertEqual(test['src'], who)
        self.assertEqual(test['proto'], 'tcp')
        self.assertEqual(test['accept'], ['100.66.0.2:9443', '[fd7a:115c:a1e0::10]:9443'])
        self.assertEqual(test['deny'], [f'{p}:{n}' for p in ('100.66.0.2', '[fd7a:115c:a1e0::10]')
                                        for n in (22, 443, 8000, 18180)])

    def test_no_wildcards_selectors_or_other_targets(self):
        for selector in ('*', '*@example.test', 'group:owners@example.test', 'autogroup:shared', 'a@b,c@d'):
            with self.assertRaises(ValueError):
                fragment(selector, ['100.66.0.2'])
        for target in ([], ['*'], ['127.0.0.1'], ['100.66.0.2/32'], ['::1'], ['192.168.0.2']):
            with self.assertRaises(ValueError):
                fragment('editor@example.test', target)
