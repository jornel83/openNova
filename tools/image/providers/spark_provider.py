"""Private API and legacy SSH support for durable Spark Minimax H3 Image operations."""
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import tarfile

from PIL import Image, ImageOps
from tools import spark_api
from tools import spark_transport as transport
from tools.image.operations import MAX_INPUT_BYTES, OperationError, sha
from tools.image.schema import SPARK_EDIT_MAX_INPUTS

HERE = Path(__file__).resolve().parent
PROFILE = ("generate.py", "portrait_stage.py", "edit_probe.py", "portrait_pipeline.json")
SQUARE = "2048x2048"
PORTRAIT = "864x1536"
# Keep the original order for edits without an explicit canvas. In particular,
# the existing 9:16 edit still uses a 720x1280 input and an 864x1536 output.
EDIT_INPUT_SIZES = {
    SQUARE: (1024, 1024), PORTRAIT: (720, 1280),
    "1536x2048": (768, 1024), "2048x1536": (1024, 768),
    "1152x2048": (576, 1024), "2048x1152": (1024, 576),
    "1024x1024": (1024, 1024), "960x1280": (768, 1024),
    "1280x960": (1024, 768), "1536x864": (1024, 576),
}
NATIVE_SIZES = {key: tuple(map(int, key.split("x"))) for key in EDIT_INPUT_SIZES}
ONE_K_SIZES = {name: size for name, size in NATIVE_SIZES.items() if max(size) < 2048}
CREATE_SIZES = frozenset(NATIVE_SIZES)
H3_SIZES = {"create": CREATE_SIZES, "edit": NATIVE_SIZES, "multi": NATIVE_SIZES}


def host():
    return _hostname(os.environ.get("OPENNOVA_SPARK_SSH_HOST", "agent-gpu"))


def _hostname(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9@._-]{0,250}", value):
        raise OperationError("invalid_spark_image_host")
    return value


def _directory(task_id):
    if not isinstance(task_id, str) or not re.fullmatch(r"h3-image-[0-9a-f]{32}", task_id):
        raise OperationError("invalid_spark_image_task")
    return "opennova-image/" + task_id


def revision():
    parts = [Path(transport.__file__), Path(spark_api.__file__), HERE / "spark_worker.py",
             *(HERE / "spark_profile" / name for name in PROFILE)]
    return hashlib.sha256("".join(sha(p) for p in (Path(__file__), *parts)).encode()).hexdigest()


def same_ratio(source, target):
    return source[0] * target[1] == source[1] * target[0]


def one_k_size(dimensions):
    for name, size in ONE_K_SIZES.items():
        if same_ratio(dimensions, size):
            return name
    raise OperationError("unsupported_spark_image_size")


def matches_canvas(request, native):
    """A public edit may have deferred selection to the frozen source."""
    if request.get("size") == "1K":
        return isinstance(native, str) and native in ONE_K_SIZES
    return "size" not in request or request["size"] == native


def require_delivery_size(request, native):
    if not isinstance(native, str) or native not in NATIVE_SIZES:
        raise OperationError("unsupported_spark_image_size")
    if "width" in request and not same_ratio(NATIVE_SIZES[native], (request["width"], request["height"])):
        raise OperationError("spark_reference_size_mismatch" if request["mode"] == "edit"
                             else "unsupported_spark_image_size")


def check_reference_transparency(data):
    """Reject keyed PNG samples whose values Pillow may quantize before matching."""
    if (len(data) < 33 or not data.startswith(b"\x89PNG\r\n\x1a\n") or
            data[24] == 8 or data[25] not in (0, 2)):
        return
    # Walk chunks, never search arbitrary compressed or metadata bytes.
    pos = 33
    while pos + 12 <= len(data):
        kind = data[pos+4:pos+8]
        if kind == b"tRNS":
            raise OperationError("unsupported_spark_reference_transparency")
        if kind == b"IEND":
            return
        pos += 12 + int.from_bytes(data[pos:pos+4], "big")


def _checked_reference(snapshot):
    if isinstance(snapshot, bytes):
        data = snapshot
    elif isinstance(snapshot, io.BytesIO):
        data = snapshot.getvalue()
    else:
        with open(snapshot, "rb") as source:
            data = source.read(MAX_INPUT_BYTES+1)
    if len(data) > MAX_INPUT_BYTES:
        raise OperationError("inputs_too_large")
    check_reference_transparency(data)
    return io.BytesIO(data)


def orient_reference(source):
    """Validate source bounds and bake its orientation into the pixels in place."""
    if (source.width * source.height > 36_000_000 or max(source.size) > 16384
            or getattr(source, "n_frames", 1) != 1):
        raise OperationError("invalid_spark_reference")
    orientation = source.getexif().get(274, 1)
    if type(orientation) is not int or not 1 <= orientation <= 8:
        raise OperationError("invalid_spark_reference")
    ImageOps.exif_transpose(source, in_place=True)


def reference_rgba(upright):
    """Convert 16-bit grayscale without clipping all values above 255 to white."""
    if upright.mode.startswith("I;16") or (upright.mode == "I" and upright.format == "PNG"):
        if "transparency" in upright.info:
            raise OperationError("unsupported_spark_reference_transparency")
        # Match the high-byte mapping Pillow uses for 16-bit RGB PNGs.
        upright = upright.convert("I").point(lambda x: x / 256).convert("L")
    return upright if upright.mode == "RGBA" else upright.convert("RGBA")


def white_reference(upright):
    """Composite before filtering, including palette alpha and 8-bit tRNS."""
    rgba = reference_rgba(upright)
    image = Image.new("RGB", upright.size, "white")
    image.paste(rgba, mask=rgba.getchannel("A"))
    return image


def prepare_reference(snapshot, requested_size, *, frame=False, white=False):
    """Resolve an exact base ratio. The legacy small 9:16 edit remains the default for that ratio."""
    # Old workbench calls include frame=True. It still requires an explicit
    # size but never authorizes padding, cropping, or a change of aspect.
    infer_one_k = not frame and requested_size == "1K"
    if not infer_one_k and (frame or requested_size is not None) and (
            not isinstance(requested_size, str) or requested_size not in EDIT_INPUT_SIZES):
        raise OperationError("unsupported_spark_image_size")
    with Image.open(_checked_reference(snapshot) if white else snapshot) as source:
        if white:
            orient_reference(source)
            upright = source
        else:
            upright = ImageOps.exif_transpose(source)
        if infer_one_k:
            requested_size = one_k_size(upright.size)
        native = requested_size or next(
            (name for name, size in NATIVE_SIZES.items() if same_ratio(upright.size, size)), None)
        if native is None:
            raise OperationError("unsupported_spark_reference_aspect_ratio")
        input_size = EDIT_INPUT_SIZES[native]
        if not same_ratio(upright.size, input_size):
            raise OperationError("spark_reference_size_mismatch")
        if not white and upright.size == input_size and source.format == "PNG" and source.mode == "RGB" and not source.info:
            return Path(snapshot).read_bytes(), native
        image = white_reference(upright) if white else upright.convert("RGB")
        image = image.resize(input_size, Image.Resampling.LANCZOS)
        image.info.clear()
        buffer = io.BytesIO()
        image.save(buffer, "PNG")
        return buffer.getvalue(), native


def prepare_additional_reference(snapshot, native=SQUARE, *, white=False):
    """Preserve orientation and framing without sending full-resolution originals."""
    if not isinstance(native, str) or native not in NATIVE_SIZES:
        raise OperationError("unsupported_spark_image_size")
    with Image.open(_checked_reference(snapshot) if white else snapshot) as source:
        if white:
            orient_reference(source)
            image = white_reference(source)
        else:
            image = ImageOps.exif_transpose(source).convert("RGB")
        # A rounded thumbnail can change the ratio, especially when the two
        # dimensions are coprime. Use an integer multiple of the reduced pair.
        short, long = sorted(image.size)
        divisor = math.gcd(short, long)
        grid_limit = 576 if native == PORTRAIT else 768
        scale = min(divisor, 768 // (short // divisor), 1792 // (long // divisor))
        if 3 * long > 7 * short or 32 * (short // divisor) > grid_limit or not scale:
            raise OperationError("unsupported_spark_reference_aspect_ratio")
        if scale != divisor:
            size = tuple(side // divisor * scale for side in image.size)
            image = image.resize(size, Image.Resampling.LANCZOS)
        image.info.clear()
        buffer = io.BytesIO()
        image.save(buffer, "PNG")
        return buffer.getvalue()


def reference_grid(width, height):
    """Largest jointly aligned Qwen/VAE grid covered at one isotropic scale.

    A fractional last row/column is allowed only if its center is inside
    the image. Search in integer units to match the workbench preflight.
    """
    if any(type(n) is not int or not 14 < n <= 16384 for n in (width, height)):
        raise OperationError("invalid_spark_reference")
    a, b = sorted((width, height))
    if a * b > 36_000_000 or 3 * b > 7 * a:
        raise OperationError("unsupported_spark_reference_aspect_ratio")
    for x in range(576, 0, -32):
        for y in range(x, min(1792, 7 * x // 3) + 1, 32):
            delta = x * b - y * a
            if x * y >= 65536 and 2 * abs(delta) < (a if delta < 0 else b):
                return (x, y) if width <= height else (y, x)
    raise OperationError("unsupported_spark_reference_aspect_ratio")


def _coverage(length, numerator, denominator):
    """Integer overlap of each output cell with every contributing source pixel."""
    end = length * numerator
    for start in range(0, end, denominator):
        stop = min(start + denominator, end)
        weights = [(i, min(stop, (i+1)*numerator) - max(start, i*numerator))
                   for i in range(start // numerator, (stop-1) // numerator + 1)]
        yield weights, stop - start


def _sample_reference(image, grid):
    # Keep the same step on both axes. Normalize the terminal fractional
    # cell by its actual coverage, never extending or dropping edge pixels.
    w, h = grid
    numerator, denominator = (w, image.width) if w * image.height <= h * image.width else (h, image.height)
    xs = list(_coverage(image.width, numerator, denominator))
    ys = list(_coverage(image.height, numerator, denominator))
    if (len(xs), len(ys)) != grid:
        raise OperationError("unsupported_spark_reference_aspect_ratio")
    pixels = image.load()
    out = bytearray()
    for rows, dy in ys:
        for columns, dx in xs:
            # Integrate premultiplied channels over white, rounding only
            # once. Fully transparent RGB values must not reach the model.
            r = g = b = 0
            for j, ay in rows:
                for i, ax in columns:
                    red, green, blue, alpha = pixels[i, j]
                    k = ax * ay * alpha
                    r += (255 - red) * k
                    g += (255 - green) * k
                    b += (255 - blue) * k
            area = 255 * dx * dy
            base = 255 * area + area // 2
            out.extend(((base-r) // area, (base-g) // area, (base-b) // area))
    return Image.frombytes("RGB", grid, bytes(out))


def prepare_independent_reference(snapshot):
    """Bake orientation and opacity into a metadata-free RGB PNG for reference mode."""
    with Image.open(_checked_reference(snapshot)) as source:
        orient_reference(source)
        grid = reference_grid(*source.size)
        if source.size == grid and source.mode == "RGB" and "transparency" not in source.info:
            image = source.copy()
            image.info.clear()
        else:
            image = _sample_reference(reference_rgba(source), grid)
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()


def _ssh(hostname, command, body=None, *, output=None):
    return transport.run_ssh(_hostname(hostname), command, body=body, output=output)


def valid_seed(seed):
    # Leave room for the other three slots within the signed 32-bit range.
    return type(seed) is int and 1 <= seed <= 2_147_483_644


def api_payload(record):
    """Only normalized model inputs cross this boundary, never paths or worker code."""
    request = record['request']
    references = []
    if record['sparkReferenceSha256']:
        references = [record['sparkReferenceSha256'], *record.get('sparkAdditionalReferenceSha256', [])]
    payload = dict(model=request['model'], mode=request['mode'], prompt=request['prompt'], references=references)
    if record.get('sparkImageVersion') == 1:
        payload['size'] = record['generation']['size']
    if 'sparkSeries' in record:
        payload['count'] = record['sparkSeries']['count']
    if 'sparkSeed' in record:
        payload['seed'] = record['sparkSeed']
    return payload


def submit(hostname, task_id, mode, prompt, reference, *, count=None, additional_references=(), seed=...):
    directory = _directory(task_id)
    if count is not None and (type(count) is not int or not 2 <= count <= 4 or mode != "edit" or not reference):
        raise OperationError("invalid_spark_image_series")
    if seed is not ... and (mode != "edit" or not reference or not valid_seed(seed)):
        raise OperationError("invalid_spark_image_seed")
    if (not isinstance(additional_references, (tuple, list)) or len(additional_references) >= SPARK_EDIT_MAX_INPUTS
            or (additional_references and (mode != "edit" or not reference))
            or any(not isinstance(data, bytes) or not 0 < len(data) <= MAX_INPUT_BYTES for data in additional_references)):
        raise OperationError("invalid_spark_image_reference_count")
    encoded = prompt.encode("utf-8")
    job = dict(id=task_id, mode=mode, promptSha256=hashlib.sha256(encoded).hexdigest(),
               referenceSha256=hashlib.sha256(reference).hexdigest() if reference is not None else None)
    if count is not None:
        job["count"] = count
    if seed is not ...:
        job["seed"] = seed
    if additional_references:
        job["additionalReferenceSha256"] = [hashlib.sha256(data).hexdigest() for data in additional_references]
    files = {"worker.py": (HERE / "spark_worker.py").read_bytes(), "job.json": json.dumps(job).encode(),
             "prompt.txt": encoded}
    files.update({"profile/" + name: (HERE / "spark_profile" / name).read_bytes() for name in PROFILE})
    if reference is not None:
        files["reference.png"] = reference
    for number, data in enumerate(additional_references, 2):
        files[f"reference-{number:02d}.png"] = data
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as tar:
        for name, data in files.items():
            entry = tarfile.TarInfo(name)
            entry.size, entry.mode = len(data), 0o600
            tar.addfile(entry, io.BytesIO(data))
    # Serialize start and status. Only this host-created task ID enters the command;
    # user data, paths and the prompt are passed as file contents.
    cmd = (f"umask 077 && mkdir -p opennova-image && mkdir {directory} && cd {directory} && "
           "exec 9>dispatch.lock && flock -x 9 && mkdir profile && tar -xf - && python3 -B worker.py start")
    # Reuse the same archive and reserved ID for every safe dispatch attempt.
    # A reconciliation lookup is a single read, not a nested retry loop.
    payload = archive.getvalue()
    return transport.dispatch(_hostname(hostname), lambda: _ssh(hostname, cmd, payload), task_id=task_id,
                              lookup=lambda: _status_once(hostname, task_id),
                              probe=lambda: _ssh(hostname, "printf '{}'"))


def _status_once(hostname, task_id):
    directory = _directory(task_id)
    # A visible directory may still be uploading/downloading the submitted archive.
    queued = json.dumps({"id": task_id, "status": "submitting"})
    missing = json.dumps({"id": task_id, "status": "missing"})
    # An existing directory, even one without a state file, is not proof of
    # non-delivery. Neither is an inaccessible parent or a broken symlink.
    absent = json.dumps({"id": task_id, "status": "missing", "absent": True})
    cmd = ("if [ ! -e opennova-image ] && [ ! -L opennova-image ]; then "
           f"echo '{absent}'; elif [ -x opennova-image ] && [ ! -e {directory} ] && [ ! -L {directory} ]; "
           f"then echo '{absent}'; else cd {directory} && "
           f"if [ -f dispatch.lock ] && ! flock -n dispatch.lock true; then echo '{queued}'; "
           f"elif [ -f state.json ]; then python3 -B worker.py status; else echo '{missing}'; fi; fi")
    return _ssh(hostname, cmd)


def status(hostname, task_id):
    return transport.read(lambda: _status_once(hostname, task_id))


def download(hostname, task_id, destination, expected_bytes, *, index=None):
    directory = _directory(task_id)
    if index is not None and (type(index) is not int or not 0 <= index < 4):
        raise OperationError("invalid_spark_image_series")
    if type(expected_bytes) is not int or not 0 < expected_bytes <= MAX_INPUT_BYTES:
        raise OperationError("invalid_generated_image")
    filename = "output.png" if index is None else f"output-{index}.png"
    cmd = (f"cd {directory} && test $(wc -c < {filename}) -eq {expected_bytes} && "
           f"head -c {expected_bytes} {filename}")
    with destination.open("wb") as output:
        transport.read(lambda: _ssh(hostname, cmd, output=output), output=output)
        output.flush()
        os.fsync(output.fileno())
