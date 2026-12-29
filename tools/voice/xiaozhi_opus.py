"""Xiaozhi v1 raw mono Opus packets. One decoder per listen, one encoder per reply."""
import ctypes as c
from ctypes.util import find_library
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=1)
def library():
    name = find_library('opus') or next((str(p) for prefix in ('/opt/homebrew', '/usr/local')
                                        if (p := Path(prefix, 'lib/libopus.0.dylib')).is_file()), None)
    if not name:
        raise RuntimeError('需要 libopus')
    lib = c.CDLL(name)
    pointer, number = c.c_void_p, c.c_int
    for func, args, result in (
        (lib.opus_decoder_create, [number, number, c.POINTER(number)], pointer),
        (lib.opus_encoder_create, [number, number, number, c.POINTER(number)], pointer),
        (lib.opus_decoder_destroy, [pointer], None),
        (lib.opus_encoder_destroy, [pointer], None),
        (lib.opus_decode, [pointer, pointer, number, pointer, number, number], number),
        (lib.opus_encode, [pointer, pointer, number, pointer, number], number),
    ):
        func.argtypes, func.restype = args, result
    return lib


@contextmanager
def decoder(frame_ms, rate=16000):
    lib, error = library(), c.c_int()
    handle = lib.opus_decoder_create(rate, 1, c.byref(error))
    if not handle:
        raise RuntimeError('Opus 解码器初始化失败')
    samples = rate * frame_ms // 1000
    pcm = c.create_string_buffer(2 * samples)

    def decode(packet):
        if not handle or not 0 < len(packet) <= 4096 or lib.opus_decode(
                handle, packet, len(packet), pcm, samples, 0) != samples:
            raise ValueError('Opus 帧无效或时长不匹配')
        return pcm.raw

    try:
        yield decode
    finally:
        lib.opus_decoder_destroy(handle)
        handle = None


def encode(pcm, frame_ms, rate=24000):
    lib, error = library(), c.c_int()
    handle = lib.opus_encoder_create(rate, 1, 2048, c.byref(error))  # OPUS_APPLICATION_VOIP
    if not handle:
        raise RuntimeError('Opus 编码器初始化失败')
    samples = rate * frame_ms // 1000
    packet = c.create_string_buffer(4000)
    try:
        for offset in range(0, len(pcm), 2 * samples):
            frame = pcm[offset:offset + 2 * samples].ljust(2 * samples, b'\0')
            length = lib.opus_encode(handle, frame, samples, packet, len(packet))
            if length <= 0:
                raise ValueError('Opus 编码失败')
            yield packet.raw[:length]
    finally:
        lib.opus_encoder_destroy(handle)
