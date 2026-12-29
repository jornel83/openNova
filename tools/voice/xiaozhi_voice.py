"""One private stdio worker per authenticated Xiaozhi WebSocket."""
import asyncio
import base64
from contextlib import closing, ExitStack
import json
import os
from pathlib import Path
import re
import shutil
import sys
import time

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from services.tts import doubao
from tools.asr import doubao_asr, vad
from tools.voice import xiaozhi_opus as opus
from tools.voice.xiaozhi_codex import Codex


def voice_control(text):
    # Only a complete instruction can change the session. There is no spoken unlock.
    phrase = re.sub(r'[\s，。！、,.!]', '', text.strip())
    match = re.fullmatch(
        r'(?:(?:你好)?小智)?(?:请)?(?:帮我)?'
        r'(闭麦|关闭麦克风|关掉麦克风|麦克风静音|结束对话|结束本次对话|结束聊天|回到待机|再见|先这样)'
        r'(?:吧|了)?', phrase)
    if match:
        return 'mute' if match[1] in ('闭麦', '关闭麦克风', '关掉麦克风', '麦克风静音') else 'end'


async def recognize(pcm):
    queue = asyncio.Queue()
    queue.put_nowait((pcm, True))
    result = await doubao_asr.recognize(
        None, doubao_asr.load_key(), 'volc.seedasr.sauc.duration',
        audio_source=vad.packet_stream(queue), audio_seconds_limit=22,
        hotwords=('小智', '闭麦', '关闭麦克风', '结束对话'))
    return result['text'].strip()[:500]


def synthesize(text):
    with doubao.stream_pcm(text) as chunks:
        pcm = b''.join(chunks)
    if not any(pcm) or len(pcm) % 2 or len(pcm) > 48000 * 45:
        raise ValueError('无效语音')
    return pcm


def echo_pcm(pcm):
    import numpy as np
    data = np.frombuffer(pcm, dtype='<i2')
    return np.interp(np.arange(len(data) * 3 // 2) * (2/3), np.arange(len(data)), data).astype('<i2').tobytes()


async def run_stage(operation, seconds):
    # Python 3.11 wait_for can return a finished child's result despite a concurrent
    # cancellation. Keep the deadline on this turn and await the child directly.
    async with asyncio.timeout(seconds) as deadline:
        result = await asyncio.create_task(operation)
    # A service may itself catch cancellation and return a stale value.
    if asyncio.current_task().cancelling():
        raise asyncio.CancelledError
    if deadline.expired():
        raise TimeoutError
    return result


class Session:
    def __init__(self, frame_ms, mode, detector, emit, agent):
        self.frame_ms, self.mode, self.detector = frame_ms, mode, detector
        self.emit, self.agent = emit, agent
        self.history = []
        self.decoder = ExitStack()
        self.listening = False
        self.ended = False
        self.current = None
        self.pcm, self.partial = bytearray(), bytearray()

    def listen(self):
        if self.ended or self.listening or self.current is not None:
            return
        self.detector.reset()
        self.gate = vad.SpeechGate(silence_ms=704, max_speech_seconds=21)
        self.decode = self.decoder.enter_context(opus.decoder(self.frame_ms))
        self.listening = True
        self.emit('listening')

    def audio(self, packet):
        if not self.listening:
            return
        self.partial.extend(self.decode(packet))
        while len(self.partial) >= vad.FRAME_BYTES:
            frame = bytes(self.partial[:vad.FRAME_BYTES])
            del self.partial[:vad.FRAME_BYTES]
            for kind, data, _ in self.gate.push(frame, self.detector(frame)):
                if kind == 'start':
                    self.emit('speech')
                self.pcm.extend(data)
                if kind == 'end' or len(self.pcm) >= 20 * 32000:
                    self.finish()
                    return

    def reset_input(self):
        self.listening = False
        self.decoder.close()
        self.partial.clear()
        self.pcm.clear()

    def finish(self):
        if not self.listening:
            return
        pcm = bytes(self.pcm + self.partial) if self.pcm else b''
        self.reset_input()
        if not pcm:
            self.emit('empty')
            return
        self.emit('input-ms', len(pcm) // 32)
        self.emit('start')
        self.current = asyncio.create_task(self.respond(pcm))

    async def respond(self, pcm):
        stage = 'echo'
        try:
            if self.mode == 'codex':
                stage = 'asr'
                self.emit('status', '正在识别')
                start = time.monotonic()
                question = await run_stage(recognize(pcm), 12)
                if not question:
                    raise ValueError('没有识别到有效语音')
                self.emit('asr-ms', round(1000 * (time.monotonic() - start)))
                action = voice_control(question)
                if action:
                    self.ended = True
                    self.history.clear()
                    self.emit('voice-' + action)
                    self.emit('control', action)
                    return
                stage = 'codex'
                self.emit('status', 'Codex 思考中')
                start = time.monotonic()
                answer = await run_stage(self.agent.ask(self.history, question), 45)
                self.emit('codex-ms', round(1000 * (time.monotonic() - start)))
                stage = 'tts'
                start = time.monotonic()
                output = await run_stage(asyncio.to_thread(synthesize, answer), 22)
                self.emit('tts-ms', round(1000 * (time.monotonic() - start)))
                self.emit('status', 'Codex 正在回答')
            else:
                output = echo_pcm(pcm)
                self.emit('status', '回声测试')
            stage = 'play'
            await self.play(output)
            if self.mode == 'codex':
                self.history = (self.history + [{'user': question, 'assistant': answer}])[-4:]
                self.emit('answered', len(self.history))
            else:
                if self.mode == 'echo-first':
                    self.mode = 'codex'
                self.emit('echoed')
        except Exception:
            self.emit(stage + '-failed')
            self.emit('status', {'asr': '没有听清，请再说一次', 'codex': 'Codex 暂时无法回答',
                                 'tts': '语音合成失败'}.get(stage, '播放失败，请重试'))
            await asyncio.sleep(0.6)
        finally:
            self.emit('stop')
            self.current = None

    async def play(self, pcm):
        await asyncio.sleep(0.12)
        count = 0
        with closing(opus.encode(pcm, self.frame_ms)) as packets:
            for packet in packets:
                self.emit('packet', base64.b64encode(packet).decode('ascii'))
                count += 1
                await asyncio.sleep(self.frame_ms / 1000)
        await asyncio.sleep(0.16)
        self.emit('sent-frames', count)

    async def abort(self):
        self.reset_input()
        # A concurrent abort may have suppressed an in-flight control message
        # in the bridge. Only the bridge can keep this connection alive.
        self.ended = False
        if self.current is not None:
            task = self.current
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            if self.current is task:  # Cancelled before the coroutine started.
                self.current = None
                self.emit('stop')
        self.emit('aborted')


async def run(frame_ms, mode, detector, emit):
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=8192)
    transport, _ = await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
    session = Session(frame_ms, mode, detector, emit, Codex())
    try:
        async for line in reader:
            if line == b'start\n':
                session.listen()
            elif line == b'stop\n':
                session.finish()
            elif line == b'abort\n':
                await session.abort()
            elif line.startswith(b'+'):
                session.audio(base64.b64decode(line[1:-1], validate=True))
            else:
                raise ValueError('无效消息')
    finally:
        transport.close()
        await session.abort()
        await session.agent.close()


def main():
    # Existing ASR helpers print transcripts. Only the explicit IPC channel may escape.
    channel, sys.stdout = sys.stdout, open(os.devnull, 'w')

    def emit(event, value=None):
        print(json.dumps([event, value]), file=channel, flush=True)

    frame, mode = sys.argv[1:]
    if frame not in ('check', '10', '20', '40', '60') or mode not in ('echo', 'echo-first', 'codex'):
        raise ValueError('无效参数')
    opus.library()
    detector = vad.SileroOnnx()
    if mode != 'echo':
        doubao_asr.load_key()
        doubao.load_tts_key()
        if not shutil.which('codex'):
            raise ValueError('缺少 Codex')
    if frame != 'check':
        asyncio.run(run(int(frame), mode, detector, emit))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print('worker failure', type(exc).__name__, file=sys.stderr)
        sys.exit(1)
