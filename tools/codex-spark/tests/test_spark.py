"""Offline protocol tests. Every HTTP exchange and credential store is in memory."""
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from email.message import Message
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import ssl
import tempfile
import unittest
from unittest.mock import patch

from test_media_check import png, mp4

spec = importlib.util.spec_from_file_location("spark", Path(__file__).resolve().parents[1] / "scripts/spark.py")
spark = importlib.util.module_from_spec(spec)
spec.loader.exec_module(spark)
HOST, INSTANCE, USER = "gpu.test.ts.net", "1" * 32, "guest_" + "2" * 32
CODE, TOKEN = "3" * 64, "4" * 64
INVITE = f"ON6.{HOST}.{INSTANCE}.{CODE}"
PROMPT = "日出时湖面的涟漪"
PNG, MP4 = png((1024, 1024)), mp4((1024, 576))
sha = lambda b: hashlib.sha256(b).hexdigest()


class MemoryStore(dict):
    def read(self, key):
        return self.get(key)

    def write(self, key, value):
        self[key] = value

    def profile(self):
        return json.loads(self[spark.PROFILE])


class Response(io.BytesIO):
    def __init__(self, status, body, mime="application/json", **headers):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        super().__init__(body)
        self.headers = Message()
        self.status = status
        self.headers["Content-Type"] = mime
        self.headers["Content-Length"] = str(len(body))
        for key, value in headers.items():
            self.headers[key] = value

    def getheader(self, key):
        return ", ".join(self.headers.get_all(key, []))


class Offline(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.calls, self.vault, self.jobs, self.files = [], MemoryStore(), {}, {}
        self.token = None
        self.failures = {}
        self.user = dict(userId=USER, instanceId=INSTANCE)
        self.info = dict(**self.user, role="guest", version=1, models=[spark.IMAGE, spark.VIDEO, "ace-music-v1-flash"],
                         h3ImageNative=dict(version=1, create=["1024x1024", "2048x2048"], edit=[], multi=[]),
                         vedaMemoryGiB=64, vedaRatios=["9:16", "16:9"], private=TOKEN)
        self.override = None

        def start(mock):
            self.addCleanup(mock.stop)
            return mock.start()

        start(patch.object(spark.http.client, "HTTPSConnection", self.connect))
        start(patch.object(spark, "terminal_invite", return_value=INVITE))
        start(patch.object(spark.secrets, "token_hex", return_value=TOKEN))
        start(patch.object(spark, "Keychain", return_value=self.vault))
        start(patch.object(spark, "exclusive", nullcontext))

    def connect(self, host, port, *, timeout, context):
        self.assertEqual((host, port), (HOST, 8443))
        self.assertEqual((context.check_hostname, context.verify_mode), (True, ssl.CERT_REQUIRED))
        self.assertIsNone(context.keylog_filename)
        return self

    def close(self):
        pass

    def request(self, method, path, body, headers):
        self.calls.append((method, path))
        self.request_data = [method, path, json.loads(body) if body else None]
        self.assertNotIn("Cookie", headers)
        if method == "POST":
            self.assertEqual(path, "/v1/activate")
            self.assertNotIn("Authorization", headers)
            self.assertEqual(json.loads(body), dict(code=CODE, instanceId=INSTANCE, tokenSha256=sha(TOKEN.encode())))
            staged = self.vault.profile()
            self.assertEqual(staged["token"], TOKEN)
            self.assertEqual(staged["pending"], sha(INVITE.encode()))
            self.assertNotIn(CODE, str(staged))
        else:
            self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
            if method == "PUT":
                last = self.vault.profile()["last"]
                self.assertEqual(path, "/v1/jobs/" + last["id"])
                self.assertEqual(last["status"], "uncertain")
                self.assertNotIn(PROMPT, self.vault[spark.PROFILE].decode())
                self.assertEqual(last["promptSha256"], sha(PROMPT.encode()))
            else:
                self.assertEqual((method, body), ("GET", None))

    def getresponse(self):
        method, path, body = self.request_data
        if failure := self.failures.get(path, self.failures.get(method)):
            if isinstance(failure, Exception):
                raise failure
            return Response(failure, dict(error=TOKEN))
        if method == "POST":
            self.token = TOKEN
            if self.override == "lost_post":
                raise TimeoutError(TOKEN)
            return Response(200, self.user)
        if path == "/v1/capabilities":
            return Response(200, self.info) if self.token else Response(401, dict(error="unauthorized"))
        self.assertTrue(path.startswith("/v1/jobs/"))
        job_id = path.split("/")[3]
        if method == "PUT":
            self.assertEqual(body["references"], [])
            self.assertEqual(body["prompt"], PROMPT)
            self.assertNotIn(job_id, self.jobs)
            job = dict(status="queued", id=job_id, promptSha256=sha(body["prompt"].encode()))
            if body["model"] == spark.IMAGE:
                self.assertEqual(body, dict(model=spark.IMAGE, mode="create", size="1024x1024", prompt=PROMPT, references=[]))
                job.update(mode="create", size=body["size"], referenceSha256=None)
                self.files[job_id] = PNG
            else:
                self.assertEqual(body, dict(model=spark.VIDEO, seconds=4, ratio="16:9",
                                            seed=1101, prompt=PROMPT, references=[]))
                job.update(model=spark.VIDEO, seconds=4, seed=1101, ratio="16:9", memory_limit_gib=64)
                self.files[job_id] = MP4
            self.jobs[job_id] = job
            if self.override == "lost_put":
                raise ConnectionResetError(TOKEN)
            return Response(202, job)
        if path.endswith("/outputs/0"):
            if callable(self.override):
                return self.override()
            file = self.files[job_id]
            return Response(200, file, "image/png" if file == PNG else "video/mp4", **{"X-Content-Sha256": sha(file)})
        return Response(200, self.jobs[job_id])

    def invoke(self, *args, prompt=PROMPT):
        with patch.object(spark.sys, "stdin", io.TextIOWrapper(io.BytesIO(prompt.encode()))):
            return spark.run(spark.parse(args), self.vault)

    def error(self, code, *args, **kwargs):
        with self.assertRaisesRegex(spark.Failure, "^" + code + "$"):
            self.invoke(*args, **kwargs)

    def start_job(self, video=False):
        if not self.vault:
            self.invoke("activate")
        args = ["video", "--ratio", "16:9"] if video else ["image"]
        return self.invoke(*args, "--submit")["id"]

    def complete(self, job_id):
        job, file = self.jobs[job_id], self.files[job_id]
        job.update(bytes=len(file), sha256=sha(file))
        if job_id.startswith("veda_"):
            job.update(status="completed")
        else:
            job.update(status="succeeded", samplingSize=job["size"])
        return job

    def test_guest_image_video_and_history(self):
        self.error("activation_required", "capabilities")
        self.assertEqual(self.invoke("activate")["models"], [spark.IMAGE, spark.VIDEO])
        self.error("already_active", "activate")
        self.assertNotIn(TOKEN, str(self.invoke("capabilities")))
        image = self.start_job()
        self.assertEqual(self.invoke("status")["status"], "queued")
        self.complete(image)
        self.assertEqual(self.invoke("status", image)["status"], "succeeded")
        video = self.start_job(True)
        self.jobs[video]["status"] = "in_progress"
        self.assertEqual(self.invoke("status")["status"], "running")
        self.complete(video)
        for job_id, name, file in [(video, "sample.mp4", MP4), (image, "sample.png", PNG)]:
            destination = self.root / name
            result = self.invoke("download", job_id, "--output", str(destination))
            self.assertEqual((result["saved"], result["sha256"]), (True, sha(file)))
            self.assertEqual(destination.read_bytes(), file)
            self.assertEqual(destination.stat().st_mode & 0o077, 0)
            self.error("destination_exists", "download", job_id, "--output", str(destination))
        self.assertEqual(self.invoke("status")["id"], video)
        self.assertEqual([m for m, _ in self.calls].count("PUT"), 2)
        self.error("unknown_job", "status", "veda_" + "b"*32)
        self.error("invalid_job", "status", "../access")

    def test_lost_activation_and_failed_verification(self):
        self.override = "lost_post"
        self.error("network", "activate")
        self.error("activation_required", "capabilities")
        with patch.object(spark, "terminal_invite", return_value=INVITE[:-1] + "5"):
            self.error("different_invite", "activate")
        self.assertTrue(self.invoke("activate")["activated"])
        self.assertEqual([m for m, _ in self.calls].count("POST"), 1)
        self.vault.clear()
        self.override = None
        self.info["userId"] = "guest_" + "f"*32
        self.error("identity_changed", "activate")
        self.error("identity_changed", "activate")
        self.assertIn("pending", self.vault.profile())

    def test_rejection_allows_corrected_invitation_but_timeout_keeps_key(self):
        self.failures["POST"] = 401
        self.error("invalid_response", "activate")
        self.assertIn("pending", self.vault.profile())
        self.failures.clear()
        self.token = None
        with patch.object(self, "getresponse", side_effect=[
                Response(401, dict(error="unauthorized")) for _ in range(3)]):
            self.error("invalid_invite", "activate")
        self.assertIsNone(spark.profile_from(self.vault))
        self.failures["POST"] = TimeoutError(TOKEN)
        self.error("network", "activate")
        pending = self.vault.profile()
        self.failures.clear()
        self.assertTrue(self.invoke("activate")["activated"])
        self.assertEqual(pending["token"], self.vault.profile()["token"])

    def test_original_activation_commits_during_reconciliation(self):
        self.failures["POST"] = TimeoutError(TOKEN)
        self.error("network", "activate")
        denied = lambda: Response(401, dict(error="unauthorized"))
        with patch.object(self, "getresponse", side_effect=[denied(), denied(), TimeoutError()]):
            self.error("network", "activate")
        self.assertIn("pending", self.vault.profile())
        with patch.object(self, "getresponse", side_effect=[denied(), denied(), Response(200, self.info)]):
            self.assertTrue(self.invoke("activate")["activated"])
        self.assertNotIn("pending", self.vault.profile())
        self.assertEqual(self.vault.profile()["token"], TOKEN)

    def test_admission_and_guest_identity(self):
        self.invoke("activate")
        for field, value in [("role", "owner"), ("userId", "guest_"+"f"*32), ("instanceId", "0"*32)]:
            with patch.dict(self.info, {field:value}):
                self.error("identity_changed", "image", "--submit")
        with patch.dict(self.info, models=[spark.VIDEO]):
            self.error("image_size_unavailable", "image", "--submit")
        legacy = dict(version=1, create=["2048x2048"], edit=[], multi=[])
        with patch.dict(self.info, h3Image=legacy, h3ImageNative=None):
            self.error("invalid_capabilities", "image", "--submit", "--size", "2048x2048")
        with patch.dict(self.info, h3Image=legacy):
            del self.info["h3ImageNative"]
            self.error("image_size_unavailable", "image", "--submit")
        with patch.dict(self.info, vedaMemoryGiB=96):
            self.error("video_ratio_unavailable", "video", "--submit")
        self.error("invalid_prompt", "image", "--submit", prompt=INVITE)
        for args in [("image",), ("video", "--sub"), ("image", "--submit", "--size", "1x1")]:
            self.error("invalid_arguments", *args)
        self.assertNotIn("PUT", [m for m, _ in self.calls])

    def test_lost_put_and_lookup_only(self):
        self.override = "lost_put"
        self.invoke("activate")
        self.error("network", "image", "--submit")
        job_id = self.vault.profile()["last"]["id"]
        self.error("check_previous_job", "image", "--submit")
        self.assertEqual(self.invoke("status")["id"], job_id)
        self.error("not_ready", "download", "--output", str(self.root / "out.png"))
        self.complete(job_id)
        self.invoke("download", "--output", str(self.root / "out.png"))
        self.assertEqual([m for m, _ in self.calls].count("PUT"), 1)
        self.assertTrue(all(job_id in p or p == "/v1/capabilities" for m, p in self.calls if m == "GET"))

    def test_missing_never_replays(self):
        self.invoke("activate")
        self.failures["PUT"] = TimeoutError(TOKEN)
        self.error("network", "image", "--submit")
        self.failures["/v1/jobs/" + self.vault.profile()["last"]["id"]] = 404
        for _ in range(2):
            self.assertEqual(self.invoke("status")["status"], "missing")
        self.assertEqual([m for m, _ in self.calls].count("PUT"), 1)

    def test_revoked_model_does_not_lock_the_remaining_grant(self):
        first = self.start_job()
        with patch.dict(self.info, models=["unknown"]):
            self.error("invalid_response", "status")
        with patch.dict(self.info, models=[spark.VIDEO]):
            self.error("check_previous_job", "video", "--ratio", "16:9", "--submit")
            self.error("forbidden", "download", "--output", str(self.root / "blocked.png"))
            self.assertEqual(self.invoke("status")["status"], "restricted")
            second = self.start_job(True)
        self.complete(first)
        self.assertEqual(self.invoke("status", first)["status"], "succeeded")
        self.assertEqual(self.invoke("status")["id"], second)
        self.assertEqual([m for m, _ in self.calls].count("PUT"), 2)

    def test_wrong_receipts_block_download(self):
        job_id = self.start_job()
        job = self.complete(job_id)
        target = str(self.root / "out.png")
        self.invoke("status")
        for change in [dict(size="960x1280"), dict(mode="edit"), dict(model=spark.VIDEO),
                       dict(id="veda_" + "0"*32), dict(promptSha256="a"*64), dict(referenceSha256=TOKEN),
                       dict(samplingSize=None), dict(outputs=[]), dict(sha256="e"*64), dict(bytes=True)]:
            with patch.dict(job, change), self.assertRaises(spark.Failure):
                self.invoke("download", "--output", target)
        video = self.start_job(True)
        job = self.complete(video)
        for change in [dict(memory_limit_gib=96), dict(seed=0), dict(seconds=5), dict(ratio="9:16"),
                       dict(first_frame_sha256=TOKEN), dict(model=spark.IMAGE)]:
            with patch.dict(job, change):
                self.error("wrong_job", "status")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_corrupt_or_partial_output_never_published(self):
        job_id = self.start_job()
        self.complete(job_id)
        dest = self.root / "result.png"
        for key, value in [("Content-Type", "video/mp4"), ("Content-Length", "1"),
                           ("Content-Encoding", "gzip"), ("X-Content-Sha256", TOKEN),
                           ("Transfer-Encoding", "chunked"), ("Content-Range", "bytes 1-4/4")]:
            def fake():
                response = Response(200, PNG, "image/png", **{"X-Content-Sha256":sha(PNG)})
                response.headers[key] = value
                return response
            self.override = fake
            with self.assertRaises(spark.Failure):
                self.invoke("download", "--output", str(dest))
        for bad in [PNG[:-1], PNG[:-1] + b"x"]:
            def fake():
                response = Response(200, bad, "image/png", **{"X-Content-Sha256":sha(PNG)})
                response.headers.replace_header("Content-Length", str(len(PNG)))
                return response
            self.override = fake
            with self.assertRaises(spark.Failure):
                self.invoke("download", "--output", str(dest))
        self.assertEqual(list(self.root.iterdir()), [])
        def race():
            dest.write_bytes(b"keep")
            return Response(200, PNG, "image/png", **{"X-Content-Sha256":sha(PNG)})
        self.override = race
        with self.assertRaises(FileExistsError):
            self.invoke("download", "--output", str(dest))
        self.assertEqual(dest.read_bytes(), b"keep")

    def test_no_secret_in_cli_errors_and_no_redirects(self):
        self.invoke("activate")
        for code in [302, 503, ssl.SSLCertVerificationError(TOKEN)]:
            self.failures["GET"] = code
            with patch.object(spark.sys, "platform", "darwin"), redirect_stderr(io.StringIO()) as err, \
                    redirect_stdout(io.StringIO()) as out:
                self.assertEqual(spark.main(["activate", INVITE]), 1)
                self.assertEqual(spark.main(["capabilities"]), 1)
                self.assertEqual(out.getvalue(), "")
                self.assertNotIn(TOKEN, err.getvalue())
                self.assertNotIn(INVITE, err.getvalue())
        self.assertEqual([m for m, _ in self.calls].count("GET"), 4)

    def test_readback_failure_stops_before_mutation(self):
        with patch.object(self.vault, "write", side_effect=spark.VaultError), self.assertRaises(spark.VaultError):
            self.invoke("activate")
        self.assertFalse(self.calls)
        self.invoke("activate")
        with patch.object(self.vault, "write", side_effect=spark.VaultError), self.assertRaises(spark.VaultError):
            self.start_job()
        self.assertNotIn("PUT", [m for m, _ in self.calls])

    def test_quota_denial_and_wrong_stored_identity(self):
        self.invoke("activate")
        self.failures["PUT"] = 429
        self.error("limited", "image", "--submit")
        profile = self.vault.profile()
        self.assertEqual(profile["last"]["status"], "rejected")
        profile["last"]["binding"] = "f"*64
        self.vault[spark.PROFILE] = spark.encode(profile)
        self.error("wrong_job", "status")
