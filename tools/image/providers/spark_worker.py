"""Spark-side detached supervisor for one OpenNova Minimax H3 Image job."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import traceback
import zlib


STATE = Path("state.json")
# This file is shipped to Spark without the host's tools.image modules.
MAX_OUTPUT_BYTES = 20 * 1024 * 1024
EDIT_INPUTS = {
    "1536x2048": (768, 1024), "2048x2048": (1024, 1024), "2048x1536": (1024, 768),
    "1152x2048": (576, 1024), "2048x1152": (1024, 576),
    "1024x1024": (1024, 1024), "960x1280": (768, 1024), "1280x960": (1024, 768),
    "864x1536": (720, 1280), "1536x864": (1024, 576),
}


class PublicationError(Exception):
    pass


class CanvasMismatch(ValueError):
    pass


def is_digest(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def read_job(folder=Path(".")):
    job = json.loads((folder / "job.json").read_text())
    fields = {"id", "mode", "promptSha256", "referenceSha256"}
    if (not isinstance(job, dict) or set(job) - {"count", "additionalReferenceSha256", "seed", "size"} != fields
            or job["id"] != folder.absolute().name or not re.fullmatch(r"h3-image-[0-9a-f]{32}", job["id"])
            or job["mode"] not in ("edit", "create", "reference") or not is_digest(job["promptSha256"])
            or (job["mode"] != "create" and not is_digest(job["referenceSha256"]))
            or (job["mode"] == "reference" and "size" not in job)
            or (job["mode"] == "create" and job["referenceSha256"] is not None)):
        raise ValueError("Invalid Spark image job")
    if "size" in job and (not isinstance(job["size"], str) or job["size"] not in EDIT_INPUTS):
        raise ValueError("Invalid Spark image size")
    if "count" in job and (job["mode"] == "create" or type(job["count"]) is not int or not 2 <= job["count"] <= 4):
        raise ValueError("Invalid Spark image series")
    if "seed" in job and (job["mode"] == "create" or type(job["seed"]) is not int
                          or not 1 <= job["seed"] <= 2_147_483_644):
        raise ValueError("Invalid Spark image seed")
    if "additionalReferenceSha256" in job:
        digests = job["additionalReferenceSha256"]
        limit = 3 if job["mode"] == "reference" else 15
        if (job["mode"] == "create" or not isinstance(digests, list) or not 1 <= len(digests) <= limit
                or not all(is_digest(digest) for digest in digests)):
            raise ValueError("Invalid Spark image references")
    return job


def read_state(job):
    state = json.loads(STATE.read_text())
    if (not isinstance(state, dict) or any(k not in state or state[k] != v for k, v in job.items() if k != "size")
            or ("additionalReferenceSha256" in state and "additionalReferenceSha256" not in job)
            or ("seed" in state and ("seed" not in job or type(state["seed"]) is not int))
            or state.get("status") not in ("queued", "running", "succeeded", "failed")
            or ("count" in state and type(state["count"]) is not int)
            or ("count" not in job and ("count" in state or "outputs" in state))):
        raise ValueError("Spark state does not match job")
    if ("size" in state) != ("size" in job) or state.get("size") != job.get("size"):
        raise CanvasMismatch("Spark state does not match the requested image size")
    expected = job.get("size") if state["status"] == "succeeded" or state.get("outputs") else None
    if ("samplingSize" in state) != (expected is not None) or state.get("samplingSize") != expected:
        raise CanvasMismatch("Missing or inconsistent Spark sampling evidence")
    if "count" in job:
        outputs = state.get("outputs", [])
        if (not isinstance(outputs, list) or len(outputs) > job["count"]
                or (state["status"] == "queued" and outputs)
                or (state["status"] == "succeeded" and len(outputs) != job["count"])):
            raise ValueError("Invalid Spark output count")
        for index, item in enumerate(outputs):
            if (not isinstance(item, dict) or set(item) != {"index", "seed", "bytes", "sha256"}
                    or type(item["index"]) is not int or item["index"] != index
                    or type(item["seed"]) is not int or item["seed"] != job.get("seed", 42) + index
                    or type(item["bytes"]) is not int or not 0 < item["bytes"] <= MAX_OUTPUT_BYTES
                    or not is_digest(item["sha256"])):
                raise ValueError("Invalid Spark output receipt")
    return state


def write_state(job, status, **details):
    return write_at(Path("."), job, status, **details)


def write_at(folder, job, status, **details):
    state = {**job, "status": status, **details}
    tmp = (folder / STATE).with_suffix(".next")
    with tmp.open("w") as output:
        json.dump(state, output)
        output.flush()
        os.fsync(output.fileno())
    tmp.replace(folder / STATE)
    parent = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    return state


def start(job):
    with open("supervisor.lock", "x") as lease, open("worker.log", "xb") as log:
        fcntl.flock(lease, fcntl.LOCK_EX)
        queued = write_state(job, "queued")
        try:
            subprocess.Popen([sys.executable, "-B", __file__, "run"], stdin=subprocess.DEVNULL,
                             stdout=log, stderr=log, start_new_session=True, pass_fds=(lease.fileno(),))
        except OSError:
            return write_state(job, "failed", reason="spark_image_worker_start_failed")
        return queued


def status(job):
    with open("supervisor.lock", "r") as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return read_state(job)
        try:
            state = read_state(job)
        except CanvasMismatch:
            # The lease proves the original supervisor has exited. Leave its
            # evidence intact, report failure and never start a replacement.
            return dict(job, status="failed", reason="spark_image_output_publish_failed")
        if state["status"] in ("queued", "running"):
            # A dead supervisor cannot invalidate already committed candidates.
            receipts = {k: state[k] for k in ("outputs", "samplingSize") if k in state}
            return write_state(job, "failed", reason="spark_image_worker_interrupted", **receipts)
        return state


def png_dimensions(stream, *, reference=False):
    # Recheck the exact bytes being hashed and linked. Full decode is done by
    # the profile, and the API validates every PNG chunk before its DB commit.
    header = stream.read(33)
    stream.seek(0)
    if (len(header) != 33 or not header.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
            or zlib.crc32(header[12:29]) != int.from_bytes(header[29:33], "big")):
        raise OSError("Invalid Spark PNG header")
    if reference and (header[24:28] != bytes((8, 2, 0, 0)) or header[28] not in (0, 1)):
        raise ValueError("Expected an RGB8 reference PNG")
    return struct.unpack_from(">II", header, 16)


def publish_image(image, target, canvas=None):
    # Docker can own the verified PNG. Stage a worker-owned copy alongside the target.
    with image.open("rb") as source, tempfile.NamedTemporaryFile(dir=target.parent) as staging:
        shutil.copyfileobj(source, staging)
        size = staging.tell()
        if not 0 < size <= MAX_OUTPUT_BYTES:
            raise OSError("Invalid Spark output size")
        staging.flush()
        os.fsync(staging.fileno())
        staging.seek(0)
        if canvas is not None and png_dimensions(staging) != canvas:
            raise OSError("Unexpected Spark output dimensions")
        digest = hashlib.file_digest(staging, "sha256").hexdigest()
        # Linking our own staging file publishes it atomically without replacing a prior result.
        os.link(staging.name, target)
    return {"bytes": size, "sha256": digest}


def checked_references(job, folder=Path(".")):
    if job["mode"] == "create":
        return None
    independent = job["mode"] == "reference"
    refs = []
    for number, digest in enumerate([job["referenceSha256"], *job.get("additionalReferenceSha256", [])], 1):
        path = folder / ("reference.png" if number == 1 else f"reference-{number:02d}.png")
        if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= MAX_OUTPUT_BYTES:
            raise ValueError("Invalid Spark input")
        with path.open("rb") as stream:
            if "size" in job:
                dims = png_dimensions(stream, reference=independent)
                if independent:
                    short, long = sorted(dims)
                    if (not 32 <= short <= 576 or long > 1792 or 3 * long > 7 * short
                            or short % 32 or long % 32 or short * long < 65536):
                        raise ValueError("Unexpected Spark independent reference grid")
                elif number == 1:
                    if dims != EDIT_INPUTS[job["size"]]:
                        raise ValueError("Unexpected Spark edit input size")
                elif (min(dims) < 1 or max(dims) > 1792 or min(dims) > 768 or 3 * max(dims) > 7 * min(dims)):
                    raise ValueError("Unexpected Spark reference size")
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError("Spark input digest mismatch")
        refs.append(path.resolve())
    return refs if len(refs) > 1 else refs[0]


def run(job):
    count = job.get("count")
    canvas = tuple(map(int, job["size"].split("x"))) if "size" in job else None
    receipts = {"outputs": []} if count is not None else {}
    pending_sampling = None

    def running():
        write_state(job, "running", **receipts)

    def on_sampling(size):
        nonlocal pending_sampling
        if pending_sampling is not None or not isinstance(size, str) or size != job["size"]:
            raise PublicationError("Unexpected Spark sampling evidence")
        pending_sampling = size

    def publish(image, name):
        nonlocal pending_sampling
        # Consume one verified sampling callback per PNG. A series must never
        # reuse the first candidate's evidence for its remaining candidates.
        if canvas is not None and pending_sampling is None:
            raise PublicationError("Missing Spark sampling evidence")
        try:
            receipt = publish_image(image, Path(name), canvas)
        except OSError as exc:
            raise PublicationError from exc
        if pending_sampling is not None:
            top_level = receipts if count is not None else receipt
            top_level["samplingSize"] = pending_sampling
            pending_sampling = None
        return receipt

    def on_image(index, image):
        outputs = receipts["outputs"]
        if type(index) is not int or index != len(outputs) or index >= count:
            raise ValueError("Unexpected Spark output index")
        receipt = publish(image, f"output-{index}.png")
        outputs.append(dict(index=index, seed=job.get("seed", 42) + index, **receipt))
        running()

    try:
        sys.path.insert(0, str(Path("profile").resolve()))
        import generate as profile
        prompt = Path("prompt.txt").read_bytes()
        ref = checked_references(job)
        if hashlib.sha256(prompt).hexdigest() != job["promptSha256"]:
            raise ValueError("Spark input digest mismatch")
        args = (job["id"], prompt.decode("utf-8"), ref, running)
        options = {key: job[key] for key in ("seed", "size") if key in job}
        if job["mode"] == "reference":
            options["reference_mode"] = True
        if canvas is not None:
            options["on_sampling"] = on_sampling
        if count is not None:
            profile.run(*args, count=count, on_image=on_image, **options)
            if len(receipts["outputs"]) != count or pending_sampling is not None:
                raise ValueError("Incomplete Spark series")
            return write_state(job, "succeeded", **receipts)
        receipt = publish(profile.run(*args, **options), "output.png")
        return write_state(job, "succeeded", **receipt)
    except Exception as error:
        traceback.print_exc()
        if isinstance(error, PublicationError):
            reason = "spark_image_output_publish_failed"
        elif isinstance(error, BlockingIOError):
            reason = "spark_image_gpu_reserved"
        elif isinstance(error, FileNotFoundError) or "source revision changed:" in str(error):
            reason = "spark_image_deployment_unavailable"
        elif "PSI" in str(error) or "GiB startup threshold" in str(error):
            reason = "spark_image_memory_pressure"
        else:
            reason = "spark_image_generation_failed"
        return write_state(job, "failed", reason=reason, **receipts)


if __name__ == "__main__":
    job = read_job()
    result = {"start": start, "status": status, "run": run}[sys.argv[1]](job)
    print(json.dumps(result), flush=True)
