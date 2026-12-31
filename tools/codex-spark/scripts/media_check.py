"""Bounded checks for static Spark PNG and Veda H.264 MP4 downloads."""
import struct
import zlib


def _check(ok):
    if not ok:
        raise ValueError("invalid_media")


def _read(stream, n):
    data = stream.read(n)
    _check(len(data) == n)
    return data


def _png(stream, size):
    _check(_read(stream, 8) == b"\x89PNG\r\n\x1a\n")
    decoder = zlib.decompressobj()
    total = 0
    pixels = ended = palette = False
    for index in range(8192):
        length, tag = struct.unpack(">I4s", _read(stream, 8))
        crc = zlib.crc32(tag)
        if index == 0:
            _check(tag == b"IHDR" and length == 13)
            header = _read(stream, length)
            crc, length = zlib.crc32(header, crc), 0
            w, h, bits, color, comp, filtering, interlace = struct.unpack(">IIBBBBB", header)
            _check((w, h) == size and 0 < min(size) <= max(size) <= 2048)
            channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
            _check(color in channels and bits in (1, 2, 4, 8, 16) and not (comp or filtering or interlace))
            _check((bits >= 8 or color in (0, 3)) and not (color == 3 and bits == 16))
            stride = 1 + (w * bits * channels[color] + 7) // 8
        elif tag == b"IEND":
            _check(length == 0 and decoder.eof and total == stride * h)
            _check(_read(stream, 4) == struct.pack(">I", crc) and not stream.read(1))
            return
        elif tag == b"IDAT":
            _check(not ended and (color != 3 or palette))
            pixels = True
        elif tag == b"PLTE":
            _check(not palette and not pixels and color not in (0, 4) and
                   0 < length <= 768 and length % 3 == 0)
            palette = True
        else:
            _check(tag.isalpha() and tag[0] & 32 and tag not in (b"acTL", b"fcTL", b"fdAT"))
            ended |= pixels
        while length:
            data = _read(stream, min(length, 65536))
            length -= len(data)
            crc = zlib.crc32(data, crc)
            if tag == b"IDAT":
                while data:
                    rows = decoder.decompress(data, 65536)
                    _check(not decoder.unused_data and total + len(rows) <= h * stride)
                    _check(all(f <= 4 for f in rows[-total % stride::stride]))
                    total += len(rows)
                    data = decoder.unconsumed_tail
        _check(_read(stream, 4) == struct.pack(">I", crc))
    raise ValueError("invalid_media")


def _mp4(stream, size):
    # Inspect only the container metadata. Skip the potentially large mdat.
    _check(size in ((576, 1024), (1024, 576)))
    budget = 4096

    def boxes(start, end):
        nonlocal budget
        while start < end:
            budget -= 1
            _check(budget >= 0 and end - start >= 8)
            stream.seek(start)
            length, tag = struct.unpack(">I4s", _read(stream, 8))
            if length == 1:
                _check(end - start >= 16)
                length = int.from_bytes(_read(stream, 8))
                _check(length >= 16)
            stop = start + length if length else end
            _check(stream.tell() <= stop <= end)
            yield tag, (stream.tell(), stop)
            start = stop

    def one(parent, tag):
        matches = [span for kind, span in boxes(*parent) if kind == tag]
        _check(len(matches) == 1)
        return matches[0]

    def field(span, offset, count):
        _check(span[0] + offset + count <= span[1])
        stream.seek(span[0] + offset)
        return _read(stream, count)

    top = list(boxes(0, stream.seek(0, 2)))
    _check(top and top[0][0] == b"ftyp" and field(top[0][1], 0, 8)[:4] in
           (b"isom", b"iso2", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1"))
    _check(any(tag == b"mdat" and stop > start for tag, (start, stop) in top))
    movies = [span for tag, span in top if tag == b"moov"]
    _check(len(movies) == 1)
    videos = 0
    for tag, track in boxes(*movies[0]):
        if tag != b"trak":
            continue
        media = one(track, b"mdia")
        if field(one(media, b"hdlr"), 8, 4) != b"vide":
            continue
        videos += 1
        header = one(track, b"tkhd")
        version = field(header, 0, 1)[0]
        _check(version in (0, 1))
        offset = 76 + 12 * version
        _check(field(header, offset - 36, 36) == struct.pack(">9I", 65536, 0, 0, 0, 65536, 0, 0, 0, 1 << 30))
        _check(field(header, offset, 8) == struct.pack(">II", size[0] << 16, size[1] << 16))
        table = one(one(media, b"minf"), b"stbl")
        stsd = one(table, b"stsd")
        _check(field(stsd, 4, 4) == b"\0\0\0\1")
        entries = list(boxes(stsd[0] + 8, stsd[1]))
        _check(len(entries) == 1 and entries[0][0] in (b"avc1", b"avc3"))
        sample = entries[0][1]
        _check(sample[1] - sample[0] >= 78 and struct.unpack(">HH", field(sample, 24, 4)) == size)
    _check(videos == 1)


def verify_media(stream, kind, size):
    """Verify the expected dimensions and container in a seekable binary file."""
    stream.seek(0)
    if kind == "image":
        try:
            _png(stream, size)
        except zlib.error:
            raise ValueError("invalid_media") from None
    elif kind == "video":
        _mp4(stream, size)
    else:
        raise ValueError("invalid_media")
