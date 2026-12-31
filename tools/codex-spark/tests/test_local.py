"""Local-only tests. Intercept all SecItem bindings before constructing the vault."""
import ctypes as C
from contextlib import contextmanager
import importlib.util
import os
from pathlib import Path
import select
import sys
import tempfile
import termios
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

scripts = Path(__file__).resolve().parents[1] / "scripts"
spec = importlib.util.spec_from_file_location("spark_local", scripts / "spark.py")
spark = importlib.util.module_from_spec(spec)
with patch.object(sys, "path", sys.path.copy()):
    spec.loader.exec_module(spark)
vault = sys.modules["vault"]


@unittest.skipUnless(sys.platform == "darwin", "CoreFoundation checks require macOS")
class KeychainTests(unittest.TestCase):
    def setUp(self):
        self.items = {}
        self.fakes = {"SecItemCopyMatching": Mock(side_effect=self.lookup),
                      "SecItemUpdate": Mock(side_effect=self.update),
                      "SecItemAdd": Mock(side_effect=self.add)}
        bind = vault.bind

        def simulated(lib, name, *args):
            if name.startswith("CF"):
                return bind(lib, name, *args)
            return self.fakes[name]

        with patch.object(vault, "bind", simulated):
            self.store = vault.Keychain()
        ptr = C.c_void_p
        self.field = bind(self.store.cf, "CFDictionaryGetValue", ptr, ptr, ptr)
        self.string = bind(self.store.cf, "CFStringGetCString", C.c_bool, ptr, ptr, C.c_long, C.c_uint32)

    def attr(self, query, key):
        return self.field(query, C.c_void_p.in_dll(self.store.sec, "kSec" + key))

    def account(self, query):
        def text(key):
            buf = C.create_string_buffer(256)
            value = self.attr(query, key)
            self.assertTrue(value)
            self.assertTrue(self.string(value, buf, len(buf), 0x08000100))
            return buf.value
        self.assertEqual(self.attr(query, "Class"),
                         C.c_void_p.in_dll(self.store.sec, "kSecClassGenericPassword").value)
        self.assertFalse(self.attr(query, "AttrSynchronizable"))
        self.assertEqual(text("AttrService"), b"local.opennova.codex-spark.v1")
        return text("AttrAccount")

    def lookup(self, query, result):
        name = self.account(query)
        self.assertTrue(self.attr(query, "ReturnData"))
        if name not in self.items:
            return -25300
        data = self.items[name]
        C.cast(result, C.POINTER(C.c_void_p))[0] = self.store.data(None, data, len(data))
        return 0

    def save(self, name, attrs):
        data = self.attr(attrs, "ValueData")
        self.assertTrue(data)
        self.items[name] = C.string_at(self.store.bytes(data), self.store.length(data))
        return 0

    def update(self, query, attrs):
        name = self.account(query)
        return self.save(name, attrs) if name in self.items else -25300

    def add(self, query, result):
        name = self.account(query)
        self.assertNotIn(name, self.items)
        return self.save(name, query)

    def test_add_update_readback_and_separate_accounts(self):
        self.assertIsNone(self.store.read("guest-v1"))
        self.store.write("guest-v1", b"pending\x00data")
        self.store.write("job-1", b"queued")
        self.assertEqual(self.store.read("guest-v1"), b"pending\x00data")
        self.store.write("guest-v1", b"active")
        self.assertEqual(self.items, {b"guest-v1": b"active", b"job-1": b"queued"})
        self.assertEqual(self.fakes["SecItemAdd"].call_count, 2)

    def test_denied_and_corrupt_writes_fail_closed(self):
        for value in (b"", b"x" * 4097, "text"):
            with self.assertRaises(vault.VaultError):
                self.store.write("key", value)
        update = self.fakes["SecItemUpdate"]
        update.assert_not_called()
        for code in (-25308, 0):  # Locked, or simulated success without persistence.
            update.side_effect = None
            update.return_value = code
            with self.assertRaises(vault.VaultError):
                self.store.write("key", b"pending")
        self.fakes["SecItemAdd"].assert_not_called()
        self.items[b"key"] = b"x" * 4097
        with self.assertRaises(vault.VaultError):
            self.store.read("key")


class LocalTests(unittest.TestCase):
    def test_lock_is_exclusive_and_empty(self):
        with tempfile.TemporaryDirectory() as home, patch.object(
                vault.pwd, "getpwuid", return_value=SimpleNamespace(pw_dir=home)):
            base = Path(home) / "Library/Application Support"
            base.mkdir(parents=True)
            with vault.exclusive():
                with self.assertRaises((BlockingIOError, vault.VaultError)), vault.exclusive():
                    self.fail("concurrent lock acquired")
            with vault.exclusive():
                folder = next(base.iterdir())
                self.assertEqual(list(folder.iterdir()), [])
            folder.chmod(0o755)
            with self.assertRaises(vault.VaultError), vault.exclusive():
                self.fail("unsafe permissions accepted")

    def test_noninteractive_activation_forbidden(self):
        with patch.object(sys, "stdin", Mock(isatty=lambda: False)), \
                patch.object(spark, "open", create=True, side_effect=AssertionError), \
                self.assertRaisesRegex(spark.Failure, "manual_terminal_required"):
            spark.terminal_invite()

    def test_manual_activation_hides_code_and_restores_echo(self):
        instance, secret = "1" * 32, "a" * 64
        invite = f"ON6.test.guest.ts.net.{instance}.{secret}"
        for reply in ("YES", "NO", None):
            with self.subTest(reply=reply):
                master, slave = os.openpty()
                try:
                    initial = termios.tcgetattr(slave)
                    self.assertTrue(initial[3] & termios.ECHO)
                    inputs = iter((invite, reply))
                    output = bytearray()

                    def drain_screen():
                        # TCSAFLUSH waits for pending terminal output on macOS.
                        while select.select([master], [], [], 0.01)[0]:
                            output.extend(os.read(master, 8192))

                    @contextmanager
                    def simulated(path, mode="r", **kwargs):
                        self.assertEqual(path, "/dev/tty")
                        with open(os.dup(slave), mode, **kwargs) as tty:
                            if mode == "r":
                                def line(limit):
                                    drain_screen()
                                    text = next(inputs)
                                    echo = termios.tcgetattr(slave)[3] & termios.ECHO
                                    self.assertEqual(bool(echo), text != invite)
                                    if text == invite and reply is None:
                                        raise KeyboardInterrupt
                                    os.write(master, (text + "\n").encode())
                                    self.assertTrue(select.select([slave], [], [], 1)[0])
                                    return tty.readline(limit)
                                yield SimpleNamespace(fileno=tty.fileno, readline=line)
                            else:
                                yield tty

                    with patch.object(spark, "open", simulated, create=True), \
                            patch.object(sys, "stdin", Mock(isatty=lambda: True)), \
                            patch.object(sys, "stderr", Mock(isatty=lambda: True)), \
                            patch.object(os, "tcgetpgrp", return_value=os.getpgrp()):
                        if reply == "YES":
                            self.assertEqual(spark.terminal_invite(), invite)
                        elif reply == "NO":
                            with self.assertRaisesRegex(spark.Failure, "cancelled"):
                                spark.terminal_invite()
                        else:
                            with self.assertRaises(KeyboardInterrupt):
                                spark.terminal_invite()
                    self.assertEqual(termios.tcgetattr(slave), initial)
                    drain_screen()
                    self.assertNotIn(secret.encode(), output)
                    if reply:
                        self.assertIn(b"https://test.guest.ts.net:8443", output)
                        self.assertIn(instance.encode(), output)
                finally:
                    os.close(slave)
                    os.close(master)
