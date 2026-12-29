"""Synthetic UART input only. Never opens a real device."""
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))


@unittest.skipUnless(sys.platform == 'darwin', 'macOS serial adapter')
class UsbTests(unittest.TestCase):
    def setUp(self):
        from tools.voice import xiaozhi_usb
        self.usb = xiaozhi_usb

    def test_accepts_only_matching_firmware_messages(self):
        session = b'e7720b66-230c-49c6-89e6-99f81efef27d'
        log = b'I (1000) WS: Session ID: ' + session
        self.assertEqual(self.usb.event(b'\033[0;32m' + log + b'\033[0m\r'), 'session ' + session.decode())
        self.assertEqual(self.usb.event(b'I (51) Application: STATE: starting'), 'restart')
        self.assertEqual(self.usb.event(b'I (52) Application: STATE: idle'), 'idle')
        for row in (b'WS: Session ID: ' + session, b'Display: ' + log, log + b' extra',
                    log[:-1], b'I (400) WS: Authorization: Bearer sample', b'private',
                    b'I (211) Display: STATE: starting', log.replace(b'WS:', b'Other:')):
            self.assertIsNone(self.usb.event(row))

    def test_rejects_non_device_paths_before_open(self):
        with patch.object(os, 'open') as opening:
            for path in ('/tmp/log', '/dev/tty', '/dev/cu.usbserial-a/../b', '/dev/cu.usbserial-'):
                with self.assertRaises(ValueError):
                    self.usb.monitor(path)
            opening.assert_not_called()
