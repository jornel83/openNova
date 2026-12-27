"""Exercise the packaged Spark series worker using temporary inputs and a simulated profile."""
from contextlib import chdir
import hashlib
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch

from PIL import Image
from tools.image.operations import MAX_INPUT_BYTES, OperationError
from tools.image.providers import spark_provider as spark, spark_worker as worker


def digest(data):
    return hashlib.sha256(data).hexdigest()


class SparkSeriesWorkerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.task = "h3-image-" + "4" * 32
        self.root = Path(tmp.name).resolve() / self.task
        self.root.mkdir()
        self.prompt = "换背景 '$(test)'"
        data = BytesIO()
        Image.new("RGB", (32, 32), "navy").save(data, "PNG")
        self.ref = data.getvalue()

    def package(self, **kwargs):
        with patch.object(spark, "_ssh") as ssh:
            spark.submit("fixture", self.task, "edit", self.prompt, self.ref, **kwargs)
        self.assertEqual(ssh.call_count, 2)  # connection probe and one dispatch
        _, command, body = ssh.call_args.args
        self.assertNotIn(self.prompt, command)
        with tarfile.open(fileobj=BytesIO(body)) as archive:
            for member in archive:
                path = self.root / member.name
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(archive.extractfile(member).read())
        job = json.loads((self.root / "job.json").read_text())
        self.assertEqual(job, dict(id=self.task, mode="edit", promptSha256=digest(self.prompt.encode()),
                                   referenceSha256=digest(self.ref), **kwargs))
        return job

    def invoke(self, command):
        result = subprocess.run([sys.executable, "-B", "worker.py", command], cwd=self.root,
                                timeout=5, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        return json.loads(result.stdout)

    def wait_for(self, ready):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            state = self.invoke("status")
            if ready(state):
                return state
            time.sleep(.02)
        self.fail((self.root / "worker.log").read_text())

    def receipt(self, index):
        image = (self.root / f"output-{index}.png").read_bytes()
        return dict(index=index, seed=42 + index, sha256=digest(image), bytes=len(image))

    def test_four_images_are_retrievable_in_order_while_one_profile_is_running(self):
        job = self.package(count=4)
        for i in range(4):
            Image.new("RGB", (32, 32), (i, 100, 200)).save(self.root / f"slot-{i}.png")
        (self.root / "profile/generate.py").write_text(
            "from pathlib import Path\nimport time\n"
            "def run(task, prompt, reference, on_running, *, count, on_image):\n"
            "    on_running()\n"
            "    Path('once').touch(exist_ok=False)\n"
            "    for i in range(count):\n"
            "        on_image(i, Path(f'slot-{i}.png'))\n"
            "        if i == 0:\n"
            "            for _ in range(150):\n"
            "                if Path('release').exists(): break\n"
            "                time.sleep(.05)\n")
        self.assertEqual(self.invoke("start"), dict(job, status="queued"))
        try:
            first = self.wait_for(lambda s: s.get("outputs") or s["status"] == "failed")
            self.assertEqual(first, dict(job, status="running", outputs=[self.receipt(0)]))
            self.assertFalse((self.root / "output-1.png").exists())
        finally:
            (self.root / "release").touch()
        final = self.wait_for(lambda s: s["status"] in ("failed", "succeeded"))
        self.assertEqual(final, dict(job, status="succeeded", outputs=[self.receipt(i) for i in range(4)]))
        for i in range(4):
            self.assertEqual((self.root / f"slot-{i}.png").read_bytes(), (self.root / f"output-{i}.png").read_bytes())
        self.assertFalse((self.root / "output.png").exists())
        self.assertEqual(self.invoke("status"), final)

    def test_process_exit_between_candidates_keeps_retrievable_output(self):
        job = self.package(count=2)
        (self.root / "profile/generate.py").write_text(
            "import os\n"
            "def run(task, prompt, reference, on_running, *, count, on_image):\n"
            "    on_running()\n"
            "    on_image(0, reference)\n"
            "    os._exit(3)\n")
        self.invoke("start")
        failed = self.wait_for(lambda s: s["status"] == "failed")
        self.assertEqual(failed, dict(job, status="failed", reason="spark_image_worker_interrupted",
                                      outputs=[self.receipt(0)]))
        self.assertEqual(self.invoke("status"), failed)

    def test_bad_index_missing_output_and_profile_failure_keep_only_completed_prefix(self):
        job = self.package(count=3)
        for action in ("on_image(0, ref)", "on_image(2, ref)", "on_image(True, ref)", "return",
                       "raise RuntimeError('PSI stopped request')"):
            with self.subTest(action=action):
                (self.root / "output-0.png").unlink(missing_ok=True)
                (self.root / "profile/generate.py").write_text(
                    "def run(task, prompt, ref, on_running, *, count, on_image):\n"
                    "    on_running()\n    on_image(0, ref)\n    " + action + "\n")
                result = self.invoke("run")
                reason = "spark_image_memory_pressure" if "PSI" in action else "spark_image_generation_failed"
                self.assertEqual(result, dict(job, status="failed", reason=reason, outputs=[self.receipt(0)]))
                self.assertFalse((self.root / "output-1.png").exists())
                self.assertFalse((self.root / "output-2.png").exists())

    def test_existing_file_is_not_replaced_or_mistaken_for_a_new_result(self):
        job = self.package(count=2)
        (self.root / "output-1.png").write_bytes(b"keep")
        (self.root / "profile/generate.py").write_text(
            "def run(task, prompt, ref, on_running, *, count, on_image):\n"
            "    on_running()\n    on_image(0, ref)\n    on_image(1, ref)\n")
        self.assertEqual(self.invoke("run"), dict(job, status="failed", reason="spark_image_output_publish_failed",
                                                   outputs=[self.receipt(0)]))
        self.assertEqual((self.root / "output-1.png").read_bytes(), b"keep")

    def test_tampered_reference_does_not_reach_inference(self):
        job = self.package(count=2)
        (self.root / "profile/generate.py").write_text(
            "from pathlib import Path\ndef run(*args, **kwargs):\n    Path('started').touch()\n")
        (self.root / "reference.png").write_bytes(b"other input")
        self.assertEqual(self.invoke("run"), dict(job, status="failed", reason="spark_image_generation_failed",
                                                   outputs=[]))
        self.assertFalse((self.root / "started").exists())

    def test_single_image_uses_original_profile_receipt_and_download_path(self):
        job = self.package()
        (self.root / "profile/generate.py").write_text(
            "def run(task, prompt, reference, on_running):\n    on_running()\n    return reference\n")
        self.assertEqual(self.invoke("run"), dict(job, status="succeeded", sha256=digest(self.ref), bytes=len(self.ref)))
        self.assertEqual((self.root / "output.png").read_bytes(), self.ref)
        for args, name in [({}, "output.png"), ({"index": 0}, "output-0.png"), ({"index": 3}, "output-3.png")]:
            with patch.object(spark, "_ssh") as ssh:
                spark.download("fixture", self.task, self.root / "download", 12, **args)
            cmd = ssh.call_args.args[1]
            self.assertIn(f"wc -c < {name}", cmd)
            self.assertIn(f"head -c 12 {name}", cmd)

    def test_invalid_count_mode_and_download_index_stop_before_ssh(self):
        with patch.object(spark, "_ssh") as ssh:
            for seed in (None, True, 0, 1.0, "1", 2_147_483_645):
                with self.assertRaises(OperationError):
                    spark.submit("fixture", self.task, "edit", self.prompt, self.ref, seed=seed)
            with self.assertRaises(OperationError):
                spark.submit("fixture", self.task, "create", self.prompt, None, seed=1)
            for count in (True, 1, 2.0, 5, "2"):
                with self.assertRaises(OperationError):
                    spark.submit("fixture", self.task, "edit", self.prompt, self.ref, count=count)
            with self.assertRaises(OperationError):
                spark.submit("fixture", self.task, "create", self.prompt, None, count=2)
            for index in (-1, False, 2.0, 4, "1; echo"):
                with self.assertRaises(OperationError):
                    spark.download("fixture", self.task, self.root / "download", 12, index=index)
            ssh.assert_not_called()
        self.assertFalse((self.root / "download").exists())

    def test_seeded_job_and_remote_receipt_must_agree(self):
        job = self.package(count=2, seed=1)
        output = dict(index=0, seed=1, bytes=len(self.ref), sha256=digest(self.ref))
        with chdir(self.root):
            self.assertEqual(worker.read_job(), job)
            for seed in (None, True, 0, 1.0, "1", 2_147_483_645):
                Path("job.json").write_text(json.dumps(dict(job, seed=seed)))
                with self.assertRaises(ValueError):
                    worker.read_job()
            state = dict(job, status="running", outputs=[output])
            Path("state.json").write_text(json.dumps(state))
            self.assertEqual(worker.read_state(job), state)
            legacy = job.copy()
            del legacy["seed"]
            with self.assertRaises(ValueError):
                worker.read_state(legacy)
            del state["seed"]
            for change in ({}, {"seed": True}, {"seed": 2}, {"seed": 1.0},
                           {"seed": 1, "outputs": [dict(output, seed=42)]}):
                Path("state.json").write_text(json.dumps({**state, **change}))
                with self.assertRaises(ValueError):
                    worker.read_state(job)

    def test_invalid_jobs_and_damaged_receipts_are_rejected_before_interruption_recovery(self):
        job = self.package(count=2)
        item = dict(index=0, seed=42, bytes=len(self.ref), sha256=digest(self.ref))
        with chdir(self.root):
            for change in (dict(count=1), dict(count=3.0), dict(count=True), dict(count=5),
                           dict(id="invalid"), dict(promptSha256="g"*64), dict(referenceSha256=None),
                           dict(mode="create", referenceSha256=None)):
                Path("job.json").write_text(json.dumps(dict(job, **change)))
                with self.assertRaises(ValueError):
                    worker.read_job()
            Path("supervisor.lock").touch()
            bad = [dict(index=1), dict(index=False), dict(seed=42.0), dict(seed=43),
                   dict(bytes=True), dict(bytes=0), dict(bytes=MAX_INPUT_BYTES + 1), dict(sha256="bad")]
            damaged = [dict(outputs=[dict(item, **fields)]) for fields in bad]
            damaged.extend([dict(count=2.0), dict(count=3), dict(promptSha256="0"*64),
                            dict(outputs=[item, item]), dict(status="succeeded", outputs=[item])])
            for fields in damaged:
                state = {**job, "status": "running", **fields}
                Path("state.json").write_text(json.dumps(state))
                with self.assertRaises(ValueError):
                    worker.status(job)
                self.assertEqual(json.loads(Path("state.json").read_text()), state)
