import asyncio
import base64
from contextlib import nullcontext
import json
import os
from pathlib import Path
import sys
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from tools.voice import xiaozhi_voice as voice
from tools.voice import xiaozhi_codex as codex


class VoiceTests(IsolatedAsyncioTestCase):
    def setUp(self):
        self.events = []
        self.agent = AsyncMock()
        self.agent.ask.return_value = '测试回复'
        self.detector = Mock(return_value=0.95)
        self.session = voice.Session(60, 'echo-first', self.detector,
                                     lambda *event: self.events.append(event), self.agent)
        self.enterContext(patch.object(voice.opus, 'decoder', return_value=nullcontext(lambda p: p)))
        self.recognize = self.enterContext(patch.object(voice, 'recognize', return_value='临时问题'))
        self.enterContext(patch.object(voice, 'synthesize', return_value=b'pcm'))
        self.enterContext(patch.object(voice, 'echo_pcm', return_value=b'echo'))
        self.play = self.enterContext(patch.object(self.session, 'play'))

    async def asyncTearDown(self):
        await self.session.abort()

    def start_speech(self):
        self.session.listen()
        self.detector.return_value = 0.95
        for _ in range(4):
            self.session.audio(b'x' * 1920)

    async def test_echo_first_then_two_codex_turns_without_logging_content(self):
        self.start_speech()
        self.detector.return_value = 0
        for _ in range(14):
            self.session.audio(bytes(1920))
        await self.session.current
        self.play.assert_awaited_once_with(b'echo')
        self.recognize.assert_not_awaited()
        self.agent.ask.assert_not_awaited()
        self.assertEqual(self.session.mode, 'codex')
        for i in range(2):
            self.start_speech()
            self.session.finish()
            self.session.finish()
            await self.session.current
            self.assertEqual(len(self.agent.ask.await_args.args[0]), i)
        self.assertEqual(self.events.count(('start',)), 3)
        self.assertEqual(self.events.count(('stop',)), 3)
        self.assertNotIn('临时问题', repr(self.events))
        self.assertNotIn('测试回复', repr(self.events))

    async def test_silence_does_not_start_external_requests(self):
        self.detector.return_value = 0
        self.session.listen()
        self.session.audio(bytes(48000))
        self.session.finish()
        self.assertIn(('empty',), self.events)
        self.assertIsNone(self.session.current)
        self.recognize.assert_not_awaited()

    def test_only_standalone_control_phrases(self):
        for phrase in ('闭麦。', '小智，请帮我关闭麦克风！', '麦克风静音', '关掉麦克风吧'):
            self.assertEqual(voice.voice_control(phrase), 'mute')
        for phrase in ('结束对话', '请结束本次对话。', '你好，小智，再见！', '先这样吧', '回到待机'):
            self.assertEqual(voice.voice_control(phrase), 'end')
        for phrase in ('不要闭麦', '怎么闭麦', '闭麦吗', '闭麦？', '请解释结束对话', '再见是什么意思',
                       '解除闭麦', '开麦', '你好小智', '请说再见', '结束对话后再唤醒', '请关闭音量'):
            self.assertIsNone(voice.voice_control(phrase))

    async def check_control(self, text, action):
        self.session.mode = 'codex'
        self.session.history = [{'user': '提问', 'assistant': '回复'}]
        self.recognize.return_value = text
        self.start_speech()
        self.session.finish()
        await self.session.current
        self.assertEqual(self.events[-3:], [('voice-' + action,), ('control', action), ('stop',)])
        self.assertEqual(self.session.history, [])
        self.agent.ask.assert_not_awaited()
        voice.synthesize.assert_not_called()
        self.play.assert_not_awaited()
        self.assertNotIn(text, repr(self.events))
        self.start_speech()
        self.assertFalse(self.session.listening)
        self.assertFalse(self.session.pcm)

    async def test_mute_skips_model_speech_and_history(self):
        await self.check_control('请闭麦。', 'mute')

    async def test_end_skips_model_speech_and_history(self):
        await self.check_control('小智，结束对话。', 'end')

    async def test_question_about_muting_still_gets_answer(self):
        self.session.mode = 'codex'
        self.recognize.return_value = '有没有办法闭麦？'
        self.start_speech()
        self.session.finish()
        await self.session.current
        self.play.assert_awaited_once()
        self.assertEqual(self.events[-2:], [('answered', 1), ('stop',)])

    async def test_interrupt_during_playback_discards_unplayed_answer(self):
        entered = asyncio.Event()

        async def blocked(pcm):
            entered.set()
            await asyncio.Future()

        self.play.side_effect = blocked
        self.session.mode = 'codex'
        self.start_speech()
        self.session.finish()
        await asyncio.wait_for(entered.wait(), 2)
        self.session.listen()
        self.session.audio(bytes(1920))
        self.assertFalse(self.session.listening)
        await self.session.abort()
        self.assertEqual(self.events[-2:], [('stop',), ('aborted',)])
        self.assertEqual(self.session.history, [])
        self.session.listen()
        self.assertTrue(self.session.listening)

    async def test_abort_before_first_await_and_asr_failure_can_retry(self):
        self.session.mode = 'codex'
        self.start_speech()
        self.session.finish()
        await self.session.abort()
        self.assertIn(('stop',), self.events)
        self.start_speech()
        self.recognize.side_effect = ValueError('sensitive')
        self.session.finish()
        await self.session.current
        self.assertIn(('asr-failed',), self.events)
        self.assertNotIn('sensitive', repr(self.events))
        self.assertEqual(self.events[-1], ('stop',))
        self.agent.ask.assert_not_called()

    async def test_codex_must_complete_turn_before_speaking(self):
        async def fixture(final):
            for event in [{'type': 'item.completed', 'item': {'type': 'agent_message', 'text': '回答'}},
                          {'type': final}]:
                yield json.dumps(event)

        with self.assertRaises(ValueError):
            await codex.read_answer(fixture('turn.failed'))
        self.assertEqual(await codex.read_answer(fixture('turn.completed')), '回答')

    async def test_codex_process_uses_isolated_directory_piped_input_and_no_voice_secrets(self):
        fixture = """
import sys, os, json
assert not os.listdir()
assert 'OPENNOVA_SECRETS_FILE' not in os.environ and 'DOUBAO_ASR_API_KEY' not in os.environ
prompt = json.loads(sys.stdin.read().split('\\n', 1)[1])
assert prompt == {'history': [1, 2, 3, 4], 'question': '语音问题'}
print(json.dumps({'type': 'item.completed', 'item': {'type': 'agent_message', 'text': os.getcwd()}}))
print(json.dumps({'type': 'turn.completed'}))
"""
        agent = codex.Codex()
        with patch.dict(os.environ, OPENNOVA_SECRETS_FILE='private', DOUBAO_ASR_API_KEY='private'), \
             patch.object(codex, 'COMMAND', (sys.executable, '-I', '-B', '-c', fixture)):
            try:
                directory = await agent.ask([0, 1, 2, 3, 4], '语音问题')
            finally:
                await agent.close()
        self.assertIn('xiaozhi-', directory)
        self.assertFalse(Path(directory).exists())

    async def test_abort_during_model_request_does_not_submit_tts_or_add_history(self):
        entered = asyncio.Event()

        async def blocked(*_):
            entered.set()
            await asyncio.Future()

        self.session.mode = 'codex'
        self.agent.ask.side_effect = blocked
        self.start_speech()
        self.session.finish()
        await asyncio.wait_for(entered.wait(), 2)
        await self.session.abort()
        voice.synthesize.assert_not_called()
        self.assertEqual(self.session.history, [])
        self.assertEqual(self.events.count(('stop',)), 1)

    def interrupt_at_completion(self, stage, interrupt):
        def complete(name, value):
            if stage == name:
                interrupt()  # Queue the interruption before the parent consumes the result.
            return value

        async def tts(func, text):
            return complete('tts', func(text))

        self.recognize.side_effect = lambda _: complete('asr', '临时问题')
        self.agent.ask.side_effect = lambda *_: complete('codex', '测试回复')
        return patch.object(asyncio, 'to_thread', tts)

    async def check_boundary_abort(self, stage):
        done = asyncio.Event()
        self.session.mode = 'codex'
        prior = [{'user': '上一句', 'assistant': '上个回答'}]
        self.session.history = prior.copy()
        with self.interrupt_at_completion(stage, done.set):
            self.start_speech()
            self.session.finish()
            task = self.session.current
            async with asyncio.timeout(2):
                await done.wait()
                boundary = len(self.events)
                await self.session.abort()
        self.assertEqual(self.events[boundary:], [('stop',), ('aborted',)])
        self.assertTrue(task.cancelled())
        self.assertEqual(self.agent.ask.await_count, int(stage != 'asr'))
        self.assertEqual(voice.synthesize.call_count, int(stage == 'tts'))
        self.play.assert_not_awaited()
        self.assertEqual(self.session.history, prior)
        self.start_speech()
        self.session.finish()
        await self.session.current
        self.play.assert_awaited_once_with(b'pcm')
        self.assertEqual(self.session.history, prior + [{'user': '临时问题', 'assistant': '测试回复'}])

    async def test_abort_at_asr_completion(self):
        await self.check_boundary_abort('asr')

    async def test_abort_at_codex_completion(self):
        await self.check_boundary_abort('codex')

    async def test_abort_at_tts_completion(self):
        await self.check_boundary_abort('tts')

    async def test_service_catching_cancellation_cannot_reinstate_a_turn(self):
        entered = asyncio.Event()

        async def late_answer(*_):
            entered.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                return '迟到的答复'

        self.session.mode = 'codex'
        self.agent.ask.side_effect = late_answer
        self.start_speech()
        self.session.finish()
        async with asyncio.timeout(2):
            await entered.wait()
            await self.session.abort()
        self.assertEqual(self.events[-2:], [('stop',), ('aborted',)])
        voice.synthesize.assert_not_called()
        self.assertFalse(self.session.history)

    async def test_stage_deadline_still_times_out_and_next_turn_works(self):
        async def blocked(_):
            await asyncio.Future()

        self.session.mode = 'codex'
        self.recognize.side_effect = blocked
        run_stage = voice.run_stage
        with patch.object(voice, 'run_stage', lambda op, seconds: run_stage(op, 0)):
            self.start_speech()
            self.session.finish()
            async with asyncio.timeout(2):
                await self.session.current
        self.assertIn(('asr-failed',), self.events)
        self.assertEqual(self.events[-1], ('stop',))
        self.agent.ask.assert_not_awaited()
        self.assertFalse(self.session.history)
        self.recognize.side_effect = None
        self.start_speech()
        self.session.finish()
        await self.session.current
        self.assertEqual(self.events[-2:], [('answered', 1), ('stop',)])

    async def test_late_result_after_expired_deadline_is_not_success(self):
        async def delayed():
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                return '迟到'

        with self.assertRaises(TimeoutError):
            await voice.run_stage(delayed(), 0.01)

    async def check_worker_eof(self, stage):
        loop = asyncio.get_running_loop()
        transport = Mock()
        packet = b'+' + base64.b64encode(b'x' * 1920) + b'\n'

        async def connect(factory, _):
            protocol = factory()
            protocol.data_received(b'start\n' + packet * 4 + b'stop\n')
            self.disconnect = protocol.eof_received
            return transport, protocol

        with (patch.object(loop, 'connect_read_pipe', connect), patch.object(sys, 'stdin'),
              patch.object(voice, 'Codex', return_value=self.agent),
              self.interrupt_at_completion(stage, lambda: self.disconnect()),
              patch.object(voice.Session, 'play') as play):
            async with asyncio.timeout(2):
                await voice.run(60, 'codex', self.detector, lambda *event: self.events.append(event))
        self.assertEqual(self.agent.ask.await_count, int(stage != 'asr'))
        self.assertEqual(voice.synthesize.call_count, int(stage == 'tts'))
        play.assert_not_awaited()
        self.assertEqual(self.events[-2:], [('stop',), ('aborted',)])
        self.assertNotIn(('answered', 1), self.events)
        transport.close.assert_called_once()
        self.agent.close.assert_awaited_once()

    async def test_worker_eof_at_asr_completion(self):
        await self.check_worker_eof('asr')

    async def test_worker_eof_at_codex_completion(self):
        await self.check_worker_eof('codex')

    async def test_worker_eof_at_tts_completion(self):
        await self.check_worker_eof('tts')


class CodecTests(TestCase):
    def test_mono_opus_roundtrip_when_local_library_is_available(self):
        try:
            voice.opus.library()
        except RuntimeError:
            # libopus is optional on machines that only run the offline workspace suite.
            return
        for frame_ms in (10, 20, 40, 60):
            with voice.opus.decoder(frame_ms) as decode:
                packet, = voice.opus.encode(bytes(frame_ms * 32), frame_ms, 16000)
                self.assertEqual(len(decode(packet)), frame_ms * 32)
                with self.assertRaises(ValueError):
                    decode(b'')
