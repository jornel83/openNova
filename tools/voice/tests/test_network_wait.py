import asyncio
from contextlib import aclosing
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from bot_agent import BotAgent
from continuous import Conversation
from test_continuous import Audio
from test_reply_stream import LiveFixture

WAIT = {'status':'waiting_network','networkWait':{'step':2,'reason':'offline','attempt':1},
        'diagnostic':{'code':'model_network_unavailable','stage':'conversation','modelStep':2},
        'partialText':'旧草稿。','tool':'web_search','research':{'phase':'searching'}}
PROJECT = {'projectId':'a','revision':1}
MODES = ('settled-answer','hybrid-stream')


class NetworkWaitTests(unittest.IsolatedAsyncioTestCase):
    async def start_turn(self,mode,result=WAIT,*,tts_offline=False):
        self.host=LiveFixture()
        self.host.result=result
        self.spoken=[];self.logs=[]
        self.notice=asyncio.Event();self.first=asyncio.Event()
        async def synth(text,*args,**kwargs):
            self.spoken.append(text)
            if '已保留' in text:
                self.notice.set()
                if tts_offline: raise ConnectionError('TTS offline')
            if text=='第一句。': self.first.set()
            yield b'\1\0'*10
        started=asyncio.Event()
        self.updated=asyncio.Event()
        async def api(path,body):
            if path=='/ask': started.set()
            if path=='/result' and self.notice.is_set(): self.updated.set()
            return await self.host.api(path,body)
        self.agent=BotAgent(api=api,events=self.host.events)
        self.agent.output_mode=mode
        self.controller=Conversation(self.agent,Audio(),'unused',log=self.logs.append,synthesize=synth)
        self.addAsyncCleanup(self.controller.close)
        await self.controller.ask('读一下',expected_project=PROJECT)
        await asyncio.wait_for(started.wait(),1)

    def assert_requests(self,cancelled=False):
        self.assertEqual([body for path,body in self.host.calls if path=='/ask'],
                         [{'id':self.host.ident,'source':'voice','text':'读一下','expectedProject':PROJECT}])
        self.assertEqual([body for path,body in self.host.calls if path=='/voice/cancel-request'],
                         [{'id':self.host.ident}] if cancelled else [])
        self.assertIsNone(self.agent.current)
        self.assertIsNone(self.controller.voice_state()['problem'])

    async def test_poll_and_snapshot_keep_one_request_and_announce_once_across_probes(self):
        for mode in MODES:
            with self.subTest(mode=mode):
                await self.start_turn(mode)
                await asyncio.wait_for(self.notice.wait(),.5)
                state=self.controller.voice_state()
                self.assertEqual(state['requestId'],self.host.ident)
                self.assertEqual(state['capture'],'listening')
                self.assertIsNone(state['problem'])
                self.host.result={**WAIT,'networkWait':{**WAIT['networkWait'],'attempt':2}}
                self.host.push('request.updated',self.host.result)
                await asyncio.wait_for(self.updated.wait(),2)
                self.host.complete('恢复完成。','恢复完成。')
                await asyncio.wait_for(self.controller.wait_idle(),2)
                self.assertEqual(len(self.spoken),2)
                self.assertIn('已保留',self.spoken[0])
                self.assertEqual(self.spoken[1],'恢复完成。')
                self.assertEqual(sum('已保留' in line and '/stop' in line for line in self.logs),1)
                record=self.controller.records[-1]
                self.assertEqual(record['status'],'complete')
                self.assertEqual(record['speech_text'],'恢复完成。')
                self.assertEqual([s['kind'] for s in record['segments']],['status','answer'])
                self.assert_requests()

    async def test_user_stop_while_waiting_cancels_only_original_request_once(self):
        for mode in MODES:
            with self.subTest(mode=mode):
                await self.start_turn(mode)
                await asyncio.wait_for(self.notice.wait(),.5)
                await self.controller.control('/stop')
                await asyncio.wait_for(self.controller.wait_idle(),.5)
                self.assertEqual(self.controller.records[-1]['interruption'],'stop')
                self.assert_requests(cancelled=True)
                if mode=='hybrid-stream': self.assertTrue(self.host.closed)

    async def test_sse_interrupted_preview_then_park_and_new_attempt_speaks_only_suffix(self):
        await self.start_turn('hybrid-stream',{'status':'running'})
        self.host.draft('第一句。未确认','第一句。')
        await asyncio.wait_for(self.first.wait(),.5)
        # The host publishes the abandoned draft before committing the checkpoint.
        self.host.push('reply.stream',{**self.host.current,'revision':2,'status':'abandoned','reason':'response_interrupted'})
        self.host.result=WAIT
        self.host.push('request.updated',WAIT)
        await asyncio.wait_for(self.notice.wait(),.5)
        self.host.result={'status':'running','networkResumeCount':1}
        self.host.push('request.updated',self.host.result)
        self.host.draft('','','new')
        self.host.draft('第一句。第二句。','第一句。第二句。','new')
        await asyncio.wait_for(self.updated.wait(),2)
        self.host.complete('第一句。第二句。','第一句。第二句。')
        await asyncio.wait_for(self.controller.wait_idle(),2)
        self.assertEqual(self.controller.records[-1]['status'],'complete')
        self.assertEqual(self.spoken[::2],['第一句。','第二句。'])
        self.assertEqual(len(self.spoken),3)
        self.assert_requests()

    async def test_disconnected_notice_tts_does_not_cancel_parked_request(self):
        await self.start_turn('hybrid-stream',tts_offline=True)
        await asyncio.wait_for(self.notice.wait(),.5)
        self.host.complete('恢复完成。','恢复完成。')
        await asyncio.wait_for(self.controller.wait_idle(),2)
        self.assertEqual(self.controller.records[-1]['status'],'complete')
        self.assertEqual(self.spoken[-1],'恢复完成。')
        self.assert_requests()

    async def test_host_cancel_while_waiting_does_not_retry_cancel_or_speak_failure(self):
        for mode in MODES:
            with self.subTest(mode=mode):
                await self.start_turn(mode)
                await asyncio.wait_for(self.notice.wait(),.5)
                self.host.result={'status':'cancelled'}
                self.host.push('request.updated',self.host.result)
                await asyncio.wait_for(self.controller.wait_idle(),2)
                self.assertEqual(self.controller.records[-1]['interruption'],'cancelled')
                self.assertEqual(len(self.spoken),1)
                self.assert_requests()

    async def test_changed_speech_after_reconnect_is_never_replayed_or_cancelled_on_host(self):
        await self.start_turn('hybrid-stream',{'status':'running'})
        self.host.draft('第一句。','第一句。')
        await asyncio.wait_for(self.first.wait(),.5)
        self.host.result=WAIT
        self.host.queue.put_nowait(ConnectionError('reset'))
        await asyncio.wait_for(self.notice.wait(),1)
        self.host.complete('全新的答案。','全新的答案。')
        await asyncio.wait_for(self.controller.wait_idle(),2)
        self.assertTrue(any('不一致' in line for line in self.logs))
        self.assertEqual(len(self.spoken),2)
        self.assert_requests()

    async def test_parked_polling_time_excluded_from_active_poll_limit(self):
        count=0
        async def api(path,body):
            nonlocal count
            if path=='/result':
                count+=1
                return WAIT if count<=2200 else {'status':'completed','text':'完成','speechText':'完成'}
            return {}
        with patch('bot_agent.asyncio.sleep'):
            events=[e async for e in BotAgent(api=api).stream('读一下')]
        self.assertEqual([e['type'] for e in events],['request','status','reply'])

    async def test_live_deadline_pauses_only_during_park(self):
        host=LiveFixture()
        host.result=WAIT
        agent=BotAgent(api=host.api,events=host.events)
        agent.output_mode='hybrid-stream'
        deadline=asyncio.timeout(650)
        async with asyncio.timeout(2), aclosing(agent.stream('读一下')) as stream:
            with patch('bot_agent.asyncio.timeout',return_value=deadline):
                self.assertEqual((await anext(stream))['type'],'request')
                self.assertEqual((await anext(stream))['phase'],'waiting_network')
                self.assertIsNone(deadline.when())
                host.result={'status':'running','networkResumeCount':1}
                host.push('request.updated',host.result)
                self.assertEqual((await anext(stream))['phase'],'network_resumed')
                self.assertIsNotNone(deadline.when())
                host.complete('完成。','完成。')
                self.assertEqual((await anext(stream))['type'],'reply')
