"""Local generic passwords via Security.framework. No subprocess, secret files or fallback."""
import ctypes as C
import fcntl
import os
import pwd
import sys
from contextlib import contextmanager, ExitStack
from pathlib import Path

SERVICE = b"local.opennova.codex-spark.v1"
PTR = C.c_void_p


class VaultError(Exception):
    pass


@contextmanager
def exclusive():
    # A stable lock across copied Skills and processes. This directory holds no data.
    folder = Path(pwd.getpwuid(os.getuid()).pw_dir) / "Library/Application Support/Codex Spark"
    try:
        folder.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        raise VaultError from None
    try:
        meta = os.fstat(fd)
        if meta.st_uid != os.getuid() or meta.st_mode & 0o077:
            raise VaultError
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def bind(library, name, result, *args):
    function = getattr(library, name)
    function.restype, function.argtypes = result, args
    return function


class Keychain:
    def __init__(self):
        if sys.platform != "darwin":
            raise VaultError
        frameworks = "/System/Library/Frameworks/"
        self.cf = cf = C.CDLL(frameworks + "CoreFoundation.framework/CoreFoundation")
        self.sec = sec = C.CDLL(frameworks + "Security.framework/Security")
        self.release = bind(cf, "CFRelease", None, PTR)
        self.string = bind(cf, "CFStringCreateWithCString", PTR, PTR, C.c_char_p, C.c_uint32)
        self.data = bind(cf, "CFDataCreate", PTR, PTR, C.c_char_p, C.c_long)
        self.length = bind(cf, "CFDataGetLength", C.c_long, PTR)
        self.bytes = bind(cf, "CFDataGetBytePtr", PTR, PTR)
        self.dictionary = bind(cf, "CFDictionaryCreate", PTR, PTR, PTR, PTR, C.c_long, PTR, PTR)
        self.lookup = bind(sec, "SecItemCopyMatching", C.c_int32, PTR, C.POINTER(PTR))
        self.add = bind(sec, "SecItemAdd", C.c_int32, PTR, PTR)
        self.update = bind(sec, "SecItemUpdate", C.c_int32, PTR, PTR)

    def read(self, name):
        return self._item(name, None)

    def write(self, name, value):
        if not isinstance(value, bytes) or not 0 < len(value) <= 4096:
            raise VaultError
        self._item(name, value)
        if self.read(name) != value:
            raise VaultError

    def _item(self, name, value):
        with ExitStack() as refs:
            def own(ref):
                if not ref:
                    raise VaultError
                refs.callback(self.release, ref)
                return ref

            def sec(key):
                return PTR.in_dll(self.sec, "kSec" + key).value

            def dictionary(**pairs):
                array = PTR * len(pairs)
                return own(self.dictionary(
                    None, array(*(sec(k) for k in pairs)), array(*pairs.values()), len(pairs),
                    C.byref(C.c_byte.in_dll(self.cf, "kCFTypeDictionaryKeyCallBacks")),
                    C.byref(C.c_byte.in_dll(self.cf, "kCFTypeDictionaryValueCallBacks"))))

            query = dict(Class=sec("ClassGenericPassword"),
                         AttrService=own(self.string(None, SERVICE, 0x08000100)),
                         AttrAccount=own(self.string(None, name.encode("ascii"), 0x08000100)))
            # Omit Synchronizable so this registration stays on this Mac.
            if value is None:
                result = PTR()
                code = self.lookup(dictionary(**query, ReturnData=PTR.in_dll(self.cf, "kCFBooleanTrue").value),
                                   C.byref(result))
                if code == -25300:  # errSecItemNotFound
                    return None
                if code:
                    raise VaultError
                data = own(result.value)
                length = self.length(data)
                if not 0 < length <= 4096:
                    raise VaultError
                return C.string_at(self.bytes(data), length)
            data = own(self.data(None, value, len(value)))
            code = self.update(dictionary(**query), dictionary(ValueData=data))
            if code == -25300:
                code = self.add(dictionary(**query, ValueData=data), None)
            if code:
                raise VaultError
