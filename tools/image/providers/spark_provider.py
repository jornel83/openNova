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


def prepare_reference(snapshot, requested_size, *, frame=False):
    """Resolve an exact base ratio. The legacy small 9:16 edit remains the default for that ratio."""
    # Old workbench calls include frame=True. It still requires an explicit
    # size but never authorizes padding, cropping, or a change of aspect.
    infer_one_k = not frame and requested_size == "1K"
    if not infer_one_k and (frame or requested_size is not None) and (
            not isinstance(requested_size, str) or requested_size not in EDIT_INPUT_SIZES):
        raise OperationError("unsupported_spark_image_size")
    with Image.open(snapshot) as source:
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
        if upright.size == input_size and source.format == "PNG" and source.mode == "RGB" and not source.info:
            return Path(snapshot).read_bytes(), native
        image = upright.convert("RGB").resize(input_size, Image.Resampling.LANCZOS)
        image.info.clear()
        buffer = io.BytesIO()
        image.save(buffer, "PNG")
        return buffer.getvalue(), native


def prepare_additional_reference(snapshot, native=SQUARE):
    """Preserve orientation and framing without sending full-resolution originals."""
    if not isinstance(native, str) or native not in NATIVE_SIZES:
        raise OperationError("unsupported_spark_image_size")
    with Image.open(snapshot) as source:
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
