#!/usr/bin/env -S python3.11 -I -B
"""Standalone, one-shot Spark guest commands. Prompts arrive on stdin, invitations only via a TTY."""
import argparse
import hashlib
import http.client
import json
import os
import re
import secrets
import ssl
import sys
import termios
import time
import uuid
from pathlib import Path

# -I excludes the script's directory. Load only the shipped helpers beside this file.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from media_check import verify_media
from vault import Keychain, VaultError, exclusive

LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
HOST = rf"{LABEL}\.{LABEL}\.ts\.net"
ID = r"[0-9a-f]{32}"
SHA = r"[0-9a-f]{64}"
INVITE = rf"ON6\.({HOST})\.({ID})\.({SHA})"
JOB = rf"(?:h3-image-|veda_){ID}"
IMAGE, VIDEO = "minimax-h3-image", "minimax-h3-veda"
TWO_K = ("2048x2048", "1536x2048", "2048x1536", "1152x2048", "2048x1152")
SIZES = ("1024x1024", "960x1280", "1280x960", "864x1536", "1536x864") + TWO_K
RATIOS = {"9:16": (576, 1024), "16:9": (1024, 576)}
FORMATS = {IMAGE: ("image/png", ".png", 20 << 20), VIDEO: ("video/mp4", ".mp4", 512 << 20)}
ACTIVE = ("uncertain", "queued", "running")
PROFILE = "guest-v1"
ERRORS = {401: "unauthorized", 403: "forbidden", 404: "missing", 409: "conflict", 410: "expired",
          422: "unsupported", 429: "limited", 507: "storage_full"}


class Failure(Exception):
    """Only fixed local codes may reach the caller."""


def check(ok, code="invalid_response"):
    if not ok:
        raise Failure(code)


def match(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def decode(data):
    def unique(pairs):
        result = dict(pairs)
        check(len(result) == len(pairs))
        return result

    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=unique,
                           parse_constant=lambda _: check(False))
    except (ValueError, RecursionError):
        raise Failure("invalid_response") from None
    check(isinstance(value, dict))
    return value


def exchange(profile, path, *, body=None, output=None):
    """One direct TLS request. No automatic redirects, proxy, error-body forwarding or retries."""
    activating = path == "/v1/activate"
    check(match(HOST, profile["host"]) and match(SHA, profile["token"]), "invalid_profile")
    headers = {"Accept": "application/json", "Connection": "close"}
    if not activating:
        headers["Authorization"] = "Bearer " + profile["token"]
    if output:
        headers["Accept"] = FORMATS[output[0]["model"]][0]
    if body is not None:
        headers["Content-Type"] = "application/json"
    method = "POST" if activating else "PUT" if body is not None else "GET"
    connection = http.client.HTTPSConnection(profile["host"], 8443, timeout=120 if output else 25,
                                              context=ssl.create_default_context())
    try:
        connection.request(method, path, None if body is None else encode(body), headers)
        with connection.getresponse() as response:
            if response.status != (202 if method == "PUT" else 200):
                # Only discard pending credentials on an explicit rejection from
                # the activation protocol. A proxy error page proves nothing.
                if (activating and response.status in (400, 401)) or ("pending" in profile and response.status == 401):
                    check(response.headers.get_all("Content-Type") == ["application/json"] and
                          response.headers.get_all("Content-Encoding") is None and
                          response.headers.get_all("Transfer-Encoding") is None and
                          match(r"[1-9][0-9]{0,2}", response.getheader("Content-Length")))
                    rejection = "unauthorized" if response.status == 401 else "invalid_request"
                    if decode(response.read()) == {"error": rejection}:
                        raise Failure("invalid_invite" if activating else "unauthorized")
                    raise Failure("invalid_response")
                raise Failure(ERRORS.get(response.status, "unexpected_http"))
            for key in ("Content-Encoding", "Transfer-Encoding", "Content-Range"):
                check(response.headers.get_all(key) is None)
            check(response.headers.get_all("Content-Type") == [headers["Accept"]])
            length = response.getheader("Content-Length")
            check(match(r"[1-9][0-9]{0,9}", length))
            if output:
                job, stream = output
                check(length == str(job["bytes"]) and
                      response.headers.get_all("X-Content-Sha256") == [job["sha256"]], "output_mismatch")
                receive(response, job, stream)
                return
            check(int(length) <= 65536)
            return decode(response.read())
    except ssl.SSLCertVerificationError:
        raise Failure("certificate") from None
    except (OSError, http.client.HTTPException):
        raise Failure("network") from None
    finally:
        connection.close()


def capabilities(profile):
    data = exchange(profile, "/v1/capabilities")
    user = data.get("userId")
    check(data.get("role") == "guest" and data.get("instanceId") == profile["instance"] and
          match("guest_" + ID, user) and user == profile.get("user", user), "identity_changed")
    check(type(data.get("version")) is int and data["version"] == 1)
    models = data.get("models")
    check(isinstance(models, list) and models and all(m in (IMAGE, VIDEO, "ace-music-v1-flash") for m in models)
          and len(models) == len(set(models)))
    # Only emit fields understood by this tool. No server text, account IDs or credentials.
    result = {"models": [m for m in (IMAGE, VIDEO) if m in models], "imageSizes": [], "videoRatios": []}
    if IMAGE in models:
        native = "h3ImageNative" in data
        policy = data.get("h3ImageNative" if native else "h3Image")
        if policy is not None or native or "h3Image" in data:
            check(isinstance(policy, dict) and set(policy) == {"version", "create", "edit", "multi"}
                  and type(policy["version"]) is int and policy["version"] == 1, "invalid_capabilities")
            for mode in ("create", "edit", "multi"):
                sizes = policy[mode]
                allowed = SIZES if native else TWO_K if mode == "create" else TWO_K + ("864x1536",)
                check(isinstance(sizes, list) and all(s in allowed for s in sizes)
                      and len(set(sizes)) == len(sizes), "invalid_capabilities")
            result["imageSizes"] = policy["create"]
    if VIDEO in models:
        ratios = data.get("vedaRatios", [])
        check(isinstance(ratios, list) and all(isinstance(r, str) and r in RATIOS for r in ratios)
              and len(set(ratios)) == len(ratios), "invalid_capabilities")
        if type(data.get("vedaMemoryGiB")) is int and data["vedaMemoryGiB"] == 64:
            result.update(videoRatios=ratios, videoSeconds=4)
    return user, result


def terminal_invite():
    check(sys.stdin.isatty() and sys.stderr.isatty(), "manual_terminal_required")
    with open("/dev/tty", encoding="utf-8") as tty, open("/dev/tty", "w", encoding="utf-8", buffering=1) as screen:
        fd = tty.fileno()
        check(os.tcgetpgrp(fd) == os.getpgrp(), "manual_terminal_required")
        attrs = termios.tcgetattr(fd)
        hidden = attrs.copy()
        hidden[3] &= ~(termios.ECHO | termios.ECHONL)
        try:
            termios.tcsetattr(fd, termios.TCSAFLUSH, hidden)
            print("请粘贴一次性邀请码（不回显），然后回车。", file=screen)
            text = tty.readline(258)
        finally:
            termios.tcsetattr(fd, termios.TCSAFLUSH, attrs)
        check(text.endswith("\n") and len(text.strip()) <= 256, "invalid_invite")
        invite = text.strip()
        match_code = re.fullmatch(INVITE, invite)
        check(match_code, "invalid_invite")
        host, instance, _ = match_code.groups()
        print(f"请与邀请人核对 https://{host}:8443 和实例 {instance}。", file=screen)
        print("提示词和结果由邀请人的 Spark 处理。确认绑定本机并同意发送时请输入 YES。", file=screen)
        check(tty.readline(8).strip() == "YES", "cancelled")
        return invite


def profile_from(vault):
    data = vault.read(PROFILE)
    if data is None:
        return None
    profile = decode(data)
    if profile.get("disabled") is True and len(profile) == 1:
        return None
    check(match(HOST, profile.get("host")) and match(ID, profile.get("instance"))
          and match(SHA, profile.get("token")), "invalid_profile")
    if "pending" in profile:
        check(set(profile) <= {"host", "instance", "token", "pending", "user"}
              and match(SHA, profile["pending"]) and ("user" not in profile or match("guest_" + ID, profile["user"])),
              "invalid_profile")
    else:
        check(set(profile) <= {"host", "instance", "user", "token", "last"} and
              match("guest_" + ID, profile.get("user")), "invalid_profile")
    return profile


def activate(vault, profile):
    check(not profile or "pending" in profile, "already_active")
    recovering = profile is not None
    invite = terminal_invite()
    host, instance, code = re.fullmatch(INVITE, invite).groups()
    if profile:
        check(profile["pending"] == digest(invite) and profile["host"] == host and
              profile["instance"] == instance, "different_invite")
        # A lost activation response may have already consumed the invite.
        try:
            user, info = capabilities(profile)
        except Failure as exc:
            if str(exc) != "unauthorized" or "user" in profile:
                raise
        else:
            return finish_activation(vault, profile, user, info)
    else:
        profile = dict(host=host, instance=instance, token=secrets.token_hex(32), pending=digest(invite))
        vault.write(PROFILE, encode(profile))
    try:
        result = exchange(profile, "/v1/activate", body=dict(code=code, instanceId=instance,
                                                             tokenSha256=digest(profile["token"])))
    except Failure as exc:
        if str(exc) == "invalid_invite":
            if recovering:
                # The earlier POST may have committed between the first GET
                # and this rejection of an already consumed one-time code.
                try:
                    user, info = capabilities(profile)
                except Failure as probe:
                    if str(probe) != "unauthorized":
                        raise
                else:
                    return finish_activation(vault, profile, user, info)
            vault.write(PROFILE, encode({"disabled": True}))
        raise
    check(result.get("instanceId") == instance and match("guest_" + ID, result.get("userId")),
          "identity_changed")
    profile["user"] = result["userId"]
    vault.write(PROFILE, encode(profile))
    user, info = capabilities(profile)
    return finish_activation(vault, profile, user, info)


def finish_activation(vault, profile, user, info):
    current = dict(profile, user=user)
    del current["pending"]
    vault.write(PROFILE, encode(current))
    return {"activated": True, **info}


def binding(profile):
    return digest("|".join(profile[k] for k in ("host", "instance", "user", "token")))


def receipt(job, data):
    image = job["model"] == IMAGE
    check(data.get("id") == job["id"] and data.get("promptSha256") == job["promptSha256"], "wrong_job")
    # Spark v1 image receipts use the ID prefix and mode, and omit model.
    if image:
        check(data.get("model", IMAGE) == IMAGE and data.get("mode") == "create"
              and data.get("size") == job["size"] and "referenceSha256" in data
              and data["referenceSha256"] is None and not {"seed", "count", "outputs",
                                                            "additionalReferenceSha256"} & data.keys(), "wrong_job")
        if "samplingSize" in data or data.get("status") == "succeeded":
            check(data.get("samplingSize") == job["size"], "wrong_canvas")
    else:
        check(data.get("model") == VIDEO and data.get("ratio") == job["ratio"] and
              data.get("first_frame_sha256") is None and all(
                  type(data.get(k)) is int and data[k] == v
                  for k, v in (("seed", 1101), ("seconds", 4), ("memory_limit_gib", 64))), "wrong_job")
    status = data.get("status")
    if not image:
        status = {"in_progress": "running", "completed": "succeeded"}.get(status, status)
    check(status in ("queued", "running", "succeeded", "failed", "cancelled"))
    if job["status"] in ("succeeded", "failed", "cancelled"):
        check(status == job["status"], "wrong_job")
    if status == "succeeded":
        size, sha = data.get("bytes"), data.get("sha256")
        check(type(size) is int and 12 <= size <= FORMATS[job["model"]][2] and match(SHA, sha))
        check("sha256" not in job or (size == job["bytes"] and sha == job["sha256"]), "output_mismatch")
        job.update(bytes=size, sha256=sha)
    job["status"] = status


def receive(response, job, stream):
    deadline = time.monotonic() + 900
    hasher = hashlib.sha256()
    remaining = job["bytes"]
    while remaining:
        chunk = response.read1(min(remaining, 128 * 1024))
        check(chunk and len(chunk) <= remaining, "truncated")
        check(time.monotonic() <= deadline, "timeout")
        hasher.update(chunk)
        stream.write(chunk)
        remaining -= len(chunk)
    check(hasher.hexdigest() == job["sha256"], "output_mismatch")
    image = job["model"] == IMAGE
    size = tuple(map(int, job["size"].split("x"))) if image else RATIOS[job["ratio"]]
    try:
        verify_media(stream, "image" if image else "video", size)
    except ValueError:
        raise Failure("invalid_media") from None


def download(profile, job, output):
    check(job["status"] == "succeeded", "not_ready")
    path = Path(output).expanduser()
    check(path.suffix.lower() == FORMATS[job["model"]][1], "wrong_extension")
    temp = ".spark-" + secrets.token_hex(16) + ".part"
    parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise Failure("destination_exists")
        fd = os.open(temp, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, "w+b") as stream:
                exchange(profile, "/v1/jobs/" + job["id"] + "/outputs/0", output=(job, stream))
                os.fsync(stream.fileno())
            # Atomic publish with no clobber, even if a target appeared mid-download.
            os.link(temp, path.name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        finally:
            os.unlink(temp, dir_fd=parent)
    finally:
        os.close(parent)


def view(job):
    safe = {k: job[k] for k in ("id", "model", "status", "size", "ratio", "bytes", "sha256") if k in job}
    if job["model"] == VIDEO:
        safe["seconds"] = 4
    return safe


def archive_key(profile, job_id):
    return digest(binding(profile) + job_id)


def submit(vault, profile, args, info):
    last = profile.get("last")
    if last:
        check(last["status"] not in ACTIVE, "check_previous_job")
    raw = sys.stdin.buffer.read(8001)
    check(len(raw) <= 8000, "invalid_prompt")
    prompt = raw.decode("utf-8").strip()
    check(0 < len(prompt) <= 2000 and "\0" not in prompt and "ON6." not in prompt, "invalid_prompt")
    if args.command == "image":
        check(args.size in info["imageSizes"], "image_size_unavailable")
        model, prefix = IMAGE, "h3-image-"
        params = dict(mode="create", size=args.size)
    else:
        check(args.ratio in info["videoRatios"], "video_ratio_unavailable")
        model, prefix = VIDEO, "veda_"
        params = dict(ratio=args.ratio, seconds=4, seed=1101)
    job = dict(id=prefix + uuid.uuid4().hex, model=model, binding=binding(profile),
               promptSha256=digest(prompt), status="uncertain")
    if model == IMAGE:
        job["size"] = args.size
    else:
        job["ratio"] = args.ratio
    if last:
        vault.write(archive_key(profile, last["id"]), encode(last))
    profile["last"] = job
    # Write and verify the recovery record before the only PUT. No prompt is retained.
    vault.write(PROFILE, encode(profile))
    try:
        reply = exchange(profile, "/v1/jobs/" + job["id"],
                         body=dict(model=model, prompt=prompt, references=[], **params))
        receipt(job, reply)
    except Failure as exc:
        if str(exc) in ("limited", "storage_full", "unsupported", "unauthorized", "forbidden"):
            job["status"] = "rejected"
            vault.write(PROFILE, encode(profile))
        raise
    vault.write(PROFILE, encode(profile))
    return view(job)


def recover(vault, profile, args, info):
    job = profile.get("last")
    check(job, "no_job")
    archived = args.job_id is not None and args.job_id != job["id"]
    if archived:
        check(match(JOB, args.job_id), "invalid_job")
        key = archive_key(profile, args.job_id)
        data = vault.read(key)
        check(data, "unknown_job")
        job = decode(data)
        check(job.get("id") == args.job_id, "wrong_job")
    check(match(JOB, job["id"]) and job["binding"] == binding(profile) and match(SHA, job["promptSha256"]),
          "wrong_job")
    check((job["id"].startswith("h3-image-") and job["model"] == IMAGE and job["size"] in SIZES) or
          (job["id"].startswith("veda_") and job["model"] == VIDEO and job["ratio"] in RATIOS), "wrong_job")
    if job["model"] not in info["models"]:
        # This fresh grant was checked against the same user and instance.
        # Keep the original job ID but don't block a different permitted model.
        check(args.command == "status", "forbidden")
        job["status"] = "restricted"
    else:
        try:
            receipt(job, exchange(profile, "/v1/jobs/" + job["id"]))
        except Failure as exc:
            if str(exc) == "expired" or (str(exc) == "missing" and job["status"] in ("uncertain", "missing", "rejected")):
                job["status"] = str(exc)
            else:
                raise
    if archived:
        vault.write(key, encode(job))
    else:
        vault.write(PROFILE, encode(profile))
    result = view(job)
    if args.command == "download":
        download(profile, job, args.output)
        result["saved"] = True
    return result


def run(args, vault):
    profile = profile_from(vault)
    if args.command == "activate":
        return activate(vault, profile)
    check(profile and "pending" not in profile, "activation_required")
    _, info = capabilities(profile)
    if args.command == "capabilities":
        return info
    if args.command in ("image", "video"):
        check(args.submit, "explicit_submit_required")
        return submit(vault, profile, args, info)
    return recover(vault, profile, args, info)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse would echo unknown arguments (possibly a pasted invitation).
        raise Failure("invalid_arguments")


def parse(argv):
    parser = Parser(prog="spark.py", allow_abbrev=False, description="Spark 访客工具。邀请码仅在终端输入。")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("activate", help="本人在 Mac 终端激活一次性邀请码")
    commands.add_parser("capabilities", help="查询文生图和文生视频权限")
    for name in ("image", "video"):
        p = commands.add_parser(name, allow_abbrev=False, help="从标准输入读取提示词，提交一单")
        p.add_argument("--submit", action="store_true", required=True, help="明确提交，断线后只用 status 查原单")
        if name == "image":
            p.add_argument("--size", choices=SIZES, default="1024x1024", help="原生尺寸，默认 1024x1024")
        else:
            p.add_argument("--ratio", choices=tuple(RATIOS), default="9:16", help="4 秒视频，默认 9:16")
    for name in ("status", "download"):
        p = commands.add_parser(name, allow_abbrev=False, help="查询或下载已提交的任务")
        p.add_argument("job_id", nargs="?", help="省略时使用最近一单")
        if name == "download":
            p.add_argument("--output", required=True, help="保存至指定新文件，不覆盖现有文件")
    return parser.parse_args(argv)


def main(argv):
    os.umask(0o077)
    for name in ("SSLKEYLOGFILE", "SSL_CERT_FILE", "SSL_CERT_DIR"):
        os.environ.pop(name, None)
    try:
        args = parse(argv)
        check(sys.platform == "darwin", "macos_required")
        if args.command == "activate":
            check(sys.stdin.isatty() and sys.stderr.isatty(), "manual_terminal_required")
        with exclusive():
            result = run(args, Keychain())
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except Failure as exc:
        error = str(exc)
    except VaultError:
        error = "keychain_unavailable"
    except BlockingIOError:
        error = "busy"
    except FileExistsError:
        error = "destination_exists"
    except KeyboardInterrupt:
        error = "interrupted"
    except Exception:
        error = "local_error"
    # Never print exceptions, response bodies, URLs, credentials or prompt text.
    print(json.dumps({"error": error}), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
