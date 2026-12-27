"""Private API and legacy SSH support for durable Spark Minimax H3 Image operations."""
import hashlib
import io
import json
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
NATIVE_SIZES = {SQUARE: (2048, 2048), PORTRAIT: (864, 1536)}
EDIT_INPUT_SIZES = {SQUARE: (1024, 1024), PORTRAIT: (720, 1280)}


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


def prepare_reference(snapshot, requested_size, *, frame=False):
    """Select a deployed edit geometry and normalize a single frozen reference to its input size."""
    with Image.open(snapshot) as source:
        upright = ImageOps.exif_transpose(source)
        width, height = upright.size
        tolerance = max(1, 0.005 * width)
        if frame:
            if requested_size not in EDIT_INPUT_SIZES:
                raise OperationError("unsupported_spark_image_size")
            native = requested_size
        elif abs(width - height * 9 / 16) <= tolerance:
            native = PORTRAIT
        elif abs(width - height) <= tolerance:
            native = SQUARE
        else:
            raise OperationError("unsupported_spark_reference_aspect_ratio")
        if requested_size not in (None, native):
            raise OperationError("spark_reference_size_mismatch")
        input_size = EDIT_INPUT_SIZES[native]
        if frame:
            # Keep the whole source visible to the model. Only the generated
            # result is cropped to the requested delivery aspect ratio.
            image = ImageOps.pad(upright.convert("RGB"), input_size, method=Image.Resampling.LANCZOS, color="#808080")
            image.info.clear()
        elif upright.size == input_size and source.format == "PNG" and source.getexif().get(274, 1) == 1:
            return Path(snapshot).read_bytes(), native
        else:
            image = upright.convert("RGB").resize(input_size, Image.Resampling.LANCZOS)
        buffer = io.BytesIO()
        image.save(buffer, "PNG")
        return buffer.getvalue(), native


def prepare_additional_reference(snapshot):
    """Preserve orientation and framing without sending full-resolution originals."""
    with Image.open(snapshot) as source:
        image = ImageOps.exif_transpose(source).convert("RGB")
        # Bound each input to the compact encoder's short edge and a 7:3
        # aspect ratio. Pad only outliers instead of stretching or cropping.
        image.thumbnail((1792, 768) if image.width > image.height else (768, 1792),
                        Image.Resampling.LANCZOS)
        w, h = image.size
        padded = max(w, (3*h + 6) // 7), max(h, (3*w + 6) // 7)
        if padded != image.size:
            image = ImageOps.pad(image, padded, color="#808080")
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
