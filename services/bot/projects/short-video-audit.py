"""Bounded PCM helper. Use the bundled VAD offline, never the development key or a microphone."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools/asr"))


def probabilities(pcm):
    if not os.environ.get("OPENNOVA_VAD_MODEL"):
        return []
    from vad import SileroOnnx, FRAME_BYTES
    detector = SileroOnnx()
    return [round(detector(pcm[i:i+FRAME_BYTES].ljust(FRAME_BYTES, b"\0")), 4)
            for i in range(0, len(pcm), FRAME_BYTES)]


def transcript(pcm):
    # The launcher sets both paths, outside the app. Prevent the helper's dev fallback.
    if os.environ.get("OPENNOVA_PACKAGED") != "1":
        return None
    data = Path(os.environ["OPENNOVA_APP_DATA"])
    path = Path(os.environ["OPENNOVA_SECRETS_FILE"])
    if not data.is_absolute() or path != data / "config/secrets.local.json" or path.is_symlink() or not path.is_file():
        return None
    if path.resolve() != data.resolve() / "config/secrets.local.json":
        return None
    from doubao_asr import load_key, recognize
    key = load_key(path, environ={})
    # Suppress the normal interactive transcript, including partial phrases.
    with contextlib.redirect_stdout(None):
        result = asyncio.run(recognize(pcm, key, "volc.seedasr.sauc.duration"))
    return result.get("text") if result.get("success") else None


if __name__ == "__main__":
    try:
        audio = sys.stdin.buffer.read(640001)
        if not audio or len(audio) > 640000 or len(audio) % 2:
            raise ValueError()
        operation = {"vad": probabilities, "asr": transcript}[sys.argv[1]]
        print(json.dumps(operation(audio), ensure_ascii=True, allow_nan=False))
    except Exception:
        # No credential, transcript, source path or provider error in logs.
        print("null")
