"""Offline synthetic data for Spark downloads. No codecs or external processes."""
import importlib.util
import io
from pathlib import Path
import struct
import unittest
import zlib

spec = importlib.util.spec_from_file_location(
    "media_check", Path(__file__).resolve().parents[1] / "scripts/media_check.py")
media_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media_check)
verify_media = media_check.verify_media


def chunk(tag, data=b""):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))


def png(size, *, raw=None, extra=b""):
    width, height = size
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    pixels = zlib.compress(bytes(height * (1 + 3 * width)) if raw is None else raw)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + extra +
            chunk(b"IDAT", pixels[:3]) + chunk(b"IDAT", pixels[3:]) + chunk(b"IEND"))


def box(tag, payload):
    return struct.pack(">I4s", 8 + len(payload), tag) + payload


def mp4(size, *, video=True, display=None, version=0, data=b"x" * 100):
    header = bytes((version,)) + bytes(39 + 12 * version)
    header += struct.pack(">9I", 65536, 0, 0, 0, 65536, 0, 0, 0, 1 << 30)
    header += struct.pack(">II", *(n << 16 for n in (display or size)))
    avc = box(b"avc1", bytes(24) + struct.pack(">HH", *size) + bytes(50))
    stsd = box(b"stsd", struct.pack(">II", 0, 1) + avc)

    def track(kind):
        handler = box(b"hdlr", bytes(8) + kind + bytes(12))
        media = box(b"mdia", handler + box(b"minf", box(b"stbl", stsd)))
        return box(b"trak", box(b"tkhd", header) + media)

    movie = box(b"moov", track(b"soun") + (track(b"vide") if video else b""))
    return box(b"ftyp", b"isom\0\0\2\0isomiso2avc1mp41") + box(b"mdat", data) + movie


class MediaTests(unittest.TestCase):
    def test_png(self):
        size = (960, 1280)
        data = png(size)
        stream = io.BytesIO(data)
        stream.seek(0, 2)
        self.assertIsNone(verify_media(stream, "image", size))
        for bad in [data[:-1], data + b"junk", data[:29] + b"?" + data[30:],
                    png(size[::-1]), png(size, raw=b"short"), png(size, extra=chunk(b"acTL"))]:
            with self.assertRaises(ValueError):
                verify_media(io.BytesIO(bad), "image", size)
        for raw in [bytes(200000), b"\x05\0\0\0"]:
            with self.assertRaises(ValueError):
                verify_media(io.BytesIO(png((1, 1), raw=raw)), "image", (1, 1))

    def test_mp4_dimensions_and_codec(self):
        size = (576, 1024)
        data = mp4(size)
        self.assertIsNone(verify_media(io.BytesIO(data), "video", size))
        self.assertIsNone(verify_media(io.BytesIO(mp4(size[::-1], version=1)), "video", size[::-1]))
        for bad in [data[:32], data[:-1], data + b"x", mp4(size, data=b""), mp4(size, video=False),
                    mp4(size[::-1], display=size), mp4(size, display=size[::-1]), data.replace(b"avc1", b"jpeg"),
                    data.replace(b"mdia", b"fake"), data.replace(b"stsd", b"bad!"),
                    data[:4] + b"free" + data[8:], data + struct.pack(">I4sQ", 1, b"free", 4),
                    data.replace(struct.pack(">I", 65536), struct.pack(">I", 1))]:
            with self.assertRaises(ValueError):
                verify_media(io.BytesIO(bad), "video", size)

    def test_mp4_bounded_reads(self):
        class Limited(io.BytesIO):
            def read(self, n=-1):
                if not 0 <= n <= 64:
                    raise AssertionError("oversized read")
                return super().read(n)

        size = (1024, 576)
        data = mp4(size, data=bytes(512000))
        self.assertIsNone(verify_media(Limited(data), "video", size))
        with self.assertRaises(ValueError):
            verify_media(Limited(data + box(b"free", b"") * 5000), "video", size)
