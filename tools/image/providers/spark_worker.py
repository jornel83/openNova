"""Spark-side detached supervisor for one OpenNova Minimax H3 Image job."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import traceback


STATE = Path("state.json")
# This file is shipped to Spark without the host's tools.image modules.
MAX_OUTPUT_BYTES = 20 * 1024 * 1024


class PublicationError(Exception):
    pass


def is_digest(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def read_job():
    job = json.loads(Path("job.json").read_text())
    fields = {"id", "mode", "promptSha256", "referenceSha256"}
    if (not isinstance(job, dict) or set(job) - {"count", "additionalReferenceSha256", "seed"} != fields
            or job["id"] != Path.cwd().name or not re.fullmatch(r"h3-image-[0-9a-f]{32}", job["id"])
            or job["mode"] not in ("edit", "create") or not is_digest(job["promptSha256"])
            or (job["mode"] == "edit" and not is_digest(job["referenceSha256"]))
            or (job["mode"] == "create" and job["referenceSha256"] is not None)):
        raise ValueError("Invalid Spark image job")
    if "count" in job and (job["mode"] != "edit" or type(job["count"]) is not int or not 2 <= job["count"] <= 4):
        raise ValueError("Invalid Spark image series")
    if "seed" in job and (job["mode"] != "edit" or type(job["seed"]) is not int
                          or not 1 <= job["seed"] <= 2_147_483_644):
        raise ValueError("Invalid Spark image seed")
    if "additionalReferenceSha256" in job:
        digests = job["additionalReferenceSha256"]
        if (job["mode"] != "edit" or not isinstance(digests, list) or not 1 <= len(digests) <= 15
                or not all(is_digest(digest) for digest in digests)):
            raise ValueError("Invalid Spark image references")
    return job


def read_state(job):
    state = json.loads(STATE.read_text())
    if (not isinstance(state, dict) or any(k not in state or state[k] != v for k, v in job.items())
            or ("additionalReferenceSha256" in state and "additionalReferenceSha256" not in job)
            or ("seed" in state and ("seed" not in job or type(state["seed"]) is not int))
            or state.get("status") not in ("queued", "running", "succeeded", "failed")
            or ("count" in state and type(state["count"]) is not int)
            or ("count" not in job and ("count" in state or "outputs" in state))):
        raise ValueError("Spark state does not match job")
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
    state = {**job, "status": status, **details}
    tmp = STATE.with_suffix(".next")
    with tmp.open("w") as output:
        json.dump(state, output)
        output.flush()
        os.fsync(output.fileno())
    tmp.replace(STATE)
    parent = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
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
        state = read_state(job)
        if state["status"] in ("queued", "running"):
            # A dead supervisor cannot invalidate already committed candidates.
            receipts = {"outputs": state["outputs"]} if "outputs" in state else {}
            return write_state(job, "failed", reason="spark_image_worker_interrupted", **receipts)
        return state


def publish_image(image, target):
    # Docker can own the verified PNG. Stage a worker-owned copy alongside the target.
    with image.open("rb") as source, tempfile.NamedTemporaryFile(dir=target.parent) as staging:
        shutil.copyfileobj(source, staging)
        size = staging.tell()
        if not 0 < size <= MAX_OUTPUT_BYTES:
            raise OSError("Invalid Spark output size")
        staging.flush()
        os.fsync(staging.fileno())
        staging.seek(0)
        digest = hashlib.file_digest(staging, "sha256").hexdigest()
        # Linking our own staging file publishes it atomically without replacing a prior result.
        os.link(staging.name, target)
    return {"bytes": size, "sha256": digest}


def checked_references(job):
    if job["mode"] != "edit":
        return None
    refs = []
    for number, digest in enumerate([job["referenceSha256"], *job.get("additionalReferenceSha256", [])], 1):
        path = Path("reference.png" if number == 1 else f"reference-{number:02d}.png")
        if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= MAX_OUTPUT_BYTES:
            raise ValueError("Invalid Spark input")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError("Spark input digest mismatch")
        refs.append(path.resolve())
    return refs if len(refs) > 1 else refs[0]


def run(job):
    count = job.get("count")
    receipts = {"outputs": []} if count is not None else {}

    def running():
        write_state(job, "running", **receipts)

    def publish(image, name):
        try:
            return publish_image(image, Path(name))
        except OSError as exc:
            raise PublicationError from exc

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
        options = {"seed": job["seed"]} if "seed" in job else {}
        if count is not None:
            profile.run(*args, count=count, on_image=on_image, **options)
            if len(receipts["outputs"]) != count:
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
