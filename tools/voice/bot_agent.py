"""Opt-in client for the independently running Bot; owns no host process."""
import asyncio
import json
import os
import re
from pathlib import Path
import uuid
import urllib.request
import urllib.error
from contextlib import aclosing
from agent import failure_message
from bot_events import read_events

PROJECT_ERRORS = {
    'project_state_changed': '说话期间当前项目已变化，这段语音没有提交。请确认项目后重新说话。',
    'project_changed': '项目内容已变化，这段语音没有提交。请确认项目后重新说话。',
    'project_archived': '这个项目已归档，这段语音没有提交。请恢复项目或选择其他项目后重新说话。',
    'unknown_project': '当前项目已不可用，这段语音没有提交。请重新选择项目。',
}

class BotRequestFailure(ValueError):
    """A settled host request failure, distinct from audio and transport errors."""
    def __init__(self, message, diagnostic=None):
        super().__init__(message)
        self.user_message = message
        diagnostic = diagnostic if isinstance(diagnostic, dict) else {}
        code = diagnostic.get('code')
        self.code = code if isinstance(code, str) and re.fullmatch(r'[a-z][a-z0-9_]{0,80}', code) else 'bot_request_failed'
        self.stage = 'routing' if diagnostic.get('stage') == 'routing' else 'conversation'


class BotRequestCancelled(ValueError):
    """The host acknowledged cancellation; it is not a model/device failure."""


class BotAgent:
    def __init__(self, *, api=None, events=None):
        self.api = api or self._api
        self.events = events or self._events
        self.output_mode = 'settled-answer'
        self.process = None
        self.error = None
        self.current = None
        self.closed = False
        self.last_request = None

    async def _api(self, path, body, *, timeout=20):
        def send():
            home = Path(os.environ.get('OPENNOVA_BOT_HOME', str(Path.home()/'.local/share/opennova/bot-spike'))).expanduser()
            token = (home/'client.token').read_text().strip()
            port = int(os.environ.get('OPENNOVA_BOT_PORT','18560'))
            req = urllib.request.Request(f'http://127.0.0.1:{port}'+path,
                data=json.dumps(body).encode(), headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'})
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                with opener.open(req,timeout=timeout) as response: return json.load(response)
            except urllib.error.HTTPError as error:
                try: message=json.load(error).get('error','bot_request_failed')
                except Exception: message='bot_request_failed'
                raise ValueError(message) from None
            except (OSError,urllib.error.URLError):
                raise ConnectionError('无法连接 Bot 宿主，请先运行 tools/bot/run.command。') from None
        return await asyncio.to_thread(send)

    async def start(self):
        info = await self.api('/health',{})
        capabilities=info.get('replyStreaming') or {}
        self.output_mode='hybrid-stream' if (info.get('outputMode')=='hybrid-stream'
            and capabilities.get('enabled') and capabilities.get('version')==1) else 'settled-answer'
        return {**info,'outputMode':self.output_mode}

    async def project_context(self):
        """Capture ownership when speech begins, before delayed ASR finishes."""
        value = await self.api('/projects',{})
        state = value.get('state') or {}
        project_id, revision = state.get('projectId'), state.get('revision')
        if (not isinstance(project_id,str) or not project_id
                or type(revision) is not int or revision < 0):
            raise ValueError('当前项目状态尚未就绪，请稍后重新说话。')
        return {'projectId':project_id,'revision':revision}

    async def _events(self,cursor):
        home=Path(os.environ.get('OPENNOVA_BOT_HOME',str(Path.home()/'.local/share/opennova/bot-spike'))).expanduser()
        token=(home/'client.token').read_text().strip()
        port=int(os.environ.get('OPENNOVA_BOT_PORT','18560'))
        async with aclosing(read_events(port,token,cursor)) as events:
            async for event in events: yield event

    @staticmethod
    def _failure(result):
        if result.get('status') == 'cancelled':
            return BotRequestCancelled('本轮请求已取消。')
        error=result.get('error') or result.get('status') or 'bot_request_failed'
        diagnostic=result.get('diagnostic')
        if not isinstance(diagnostic,dict): diagnostic={'code':error,'stage':'conversation'}
        diagnostic={**diagnostic,
                    'code':diagnostic.get('code') if isinstance(diagnostic.get('code'),str) else 'bot_request_failed',
                    'stage':diagnostic.get('stage') if isinstance(diagnostic.get('stage'),str) else 'conversation'}
        message=result.get('userMessage')
        if not isinstance(message,str) or not message.strip() or len(message)>1000 or any(ord(char)<32 and char not in '\n\t' for char in message):
            message=failure_message(diagnostic)
        return BotRequestFailure(message.strip(),diagnostic)

    @staticmethod
    def _progress(result, ident, state):
        if result.get('status')=='waiting_network':
            if state.get('waiting'): return []
            state['waiting']=True
            return [{'type':'status','id':ident,'phase':'waiting_network'}]
        if state.pop('waiting',False):
            return [{'type':'status','id':ident,'phase':'network_resumed'}]
        retry=result.get('modelRetry') or {}
        if retry.get('status') in ('waiting','requesting'):
            key=(retry.get('retryId'),retry.get('retry'))
            if key!=state.get('retry'):
                state['retry']=key
                return [{'type':'status','id':ident,'phase':'retrying','retry':retry.get('retry'),'maxRetries':retry.get('maxRetries')}]
            return []
        research=result.get('research') or {}
        key=(result.get('tool'),research.get('phase'),research.get('callId'))
        if result.get('tool') and key!=state.get('tool'):
            state['tool']=key
            phase={'searching':'searching','reading':'reading','summarizing':'answering','requesting':'requesting','processing':'processing','verifying':'verifying'}.get(research.get('phase'),'working')
            if result.get('tool') not in ('web_search','web_fetch','research_sources','web_request','research_exec','research_derive'): phase='working'
            return [{'type':'status','id':ident,'phase':phase,'tool':result['tool'],'callId':research.get('callId')}]
        return []

    async def _live(self,ident):
        """Snapshots are recovery; only append an unseen, canonical speech prefix."""
        attempt=None;revision=None;text='';speech='';state={};failures=0;epoch=None
        settle_only=False;resume_count=0

        def projection(snapshot):
            nonlocal attempt,revision,text,speech
            if not snapshot or state.get('waiting') or settle_only: return []
            if snapshot.get('requestId')!=ident: raise ValueError('reply_stream_request_mismatch')
            events=[]
            current=snapshot.get('attemptId');current_revision=snapshot.get('revision')
            if type(current_revision) is not int: raise ValueError('invalid_reply_revision')
            if revision is not None and current_revision<=revision: return []
            if snapshot.get('status')=='abandoned':
                # Interruption can precede the durable waiting_network update.
                # Keep the spoken prefix until the host decides the outcome.
                if speech and snapshot.get('reason') in ('request_failed','response_interrupted'):
                    revision=current_revision
                    return []
                if speech: raise ValueError('模型重新生成了本轮回复，已停止旧播报，请重新说话。')
                text='';attempt=current;revision=current_revision
                return [{'type':'draft','id':ident,'text':'','attemptId':current}]
            if snapshot.get('speechEligible') is not True: return []
            raw=snapshot.get('text','');safe=snapshot.get('speechText','')
            if not isinstance(raw,str) or not isinstance(safe,str) or len(raw)>16000 or len(safe)>6000:
                raise ValueError('invalid_reply_stream')
            if attempt is not None and attempt!=current:
                if speech: raise ValueError('模型重新生成了本轮回复，已停止旧播报，请重新说话。')
                text=''
            if not safe.startswith(speech): raise ValueError('模型播报内容发生变化，已停止旧播报。')
            if text and not raw.startswith(text): raise ValueError('模型流式回复发生变化，已停止本轮。')
            attempt,revision=current,current_revision
            if raw!=text:
                text=raw
                events.append({'type':'draft','id':ident,'text':raw,'attemptId':current,'timings':snapshot.get('timings',{})})
            if len(safe)>len(speech):
                delta=safe[len(speech):];speech=safe
                events.append({'type':'speech-delta','id':ident,'text':delta,'attemptId':current})
            return events

        def update(result,draft=None):
            nonlocal settle_only,text,resume_count
            status=result.get('status')
            if status not in ('queued','running','waiting_network','completed'):
                raise self._failure(result)
            # A resumed model can start a fresh attempt, with different markup
            # or a shorter draft. Only its settled speech can extend prior audio.
            resumed=result.get('networkResumeCount',resume_count)
            if status=='waiting_network' or resumed!=resume_count:
                resume_count=resumed
                if speech: settle_only=True
                if text:
                    text=''
                    yield {'type':'draft','id':ident,'text':'','attemptId':attempt}
            if status!='completed':
                yield from self._progress(result,ident,state)
            yield from projection(draft)
            if status=='completed':
                yield {**result,'type':'reply','id':ident,'streamedSpeech':speech}

        while True:
            try:
                snapshot=await self.api('/stream-snapshot',{'id':ident})
            except (OSError,asyncio.TimeoutError):
                failures+=1
                if failures>3: raise ValueError('回答事件连接中断，请重连后查看本轮结果。') from None
                await asyncio.sleep(.1*failures)
                continue
            cursor=snapshot['cursor']
            if epoch is not None and epoch!=cursor['hostEpoch'] and speech:
                raise ValueError('Bot 已重启，已停止本轮播报；请核对结果。')
            epoch=cursor['hostEpoch']
            result=snapshot['result']
            for item in update(result,snapshot.get('stream')): yield item
            if result['status']=='completed': return
            try:
                async with aclosing(self.events(cursor)) as events:
                    async for event in events:
                        if (event.get('hostEpoch')!=cursor['hostEpoch'] or type(event.get('seq')) is not int
                                or event['seq']>cursor['seq']+1):
                            raise ConnectionError('cursor_reset')
                        if event['seq']<=cursor['seq']: continue
                        cursor={'hostEpoch':event['hostEpoch'],'seq':event['seq']};failures=0
                        if event.get('requestId')!=ident: continue
                        if event['type']=='reply.stream':
                            for item in projection(event.get('payload')): yield item
                        elif event['type']=='request.updated':
                            result=await self.api('/result',{'id':ident})
                            for item in update(result): yield item
                            if result['status']=='completed': return
                raise ConnectionError('event_stream_closed')
            except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError):
                failures+=1
                if failures>3: raise ValueError('回答事件连接中断，请重连后查看本轮结果。') from None
                await asyncio.sleep(.1*failures)

    async def stream(self,text,*,expected_project=None):
        if self.current: raise ValueError('上一轮 Bot 请求尚未结束。')
        ident=str(uuid.uuid4());self.current=self.last_request=ident
        terminal=False
        try:
            yield {'type':'request','id':ident}
            body = {'id':ident,'text':text,'source':'voice'}
            if expected_project is not None: body['expectedProject'] = dict(expected_project)
            try:
                await self.api('/ask',body)
            except ValueError as error:
                if str(error) in PROJECT_ERRORS:
                    # Admission rejected the old binding: there is no request to cancel.
                    terminal = True
                    raise ValueError(PROJECT_ERRORS[str(error)]) from None
                raise
            if self.output_mode=='hybrid-stream':
                # The host's active execution budget excludes parked time.
                loop=asyncio.get_running_loop()
                async with asyncio.timeout(650) as deadline:
                    async with aclosing(self._live(ident)) as stream:
                        async for event in stream:
                            if event['type']=='reply':
                                terminal=True
                                final=event.get('speechText','')
                                if not isinstance(final,str) or not final.startswith(event['streamedSpeech']):
                                    raise ValueError('流式播报与最终结果不一致，已停止剩余播报。')
                            elif event.get('phase')=='waiting_network':
                                remaining=deadline.when()-loop.time()
                                deadline.reschedule(None)
                            elif event.get('phase')=='network_resumed':
                                deadline.reschedule(loop.time()+remaining)
                            yield event
                return
            state={};remaining=2100
            while remaining:
                result=await self.api('/result',{'id':ident})
                status=result['status']
                if status=='completed':
                    terminal=True
                    yield {**result,'type':'reply','id':ident}
                    return
                if status not in ('queued','running','waiting_network'):
                    raise self._failure(result)
                for event in self._progress(result,ident,state): yield event
                if status=='waiting_network':
                    await asyncio.sleep(1)
                else:
                    remaining-=1
                    await asyncio.sleep(.3)
            raise ValueError('Bot 等待超时；可用 /result 查询已提交请求。')
        except (BotRequestFailure,BotRequestCancelled):
            # Both polling and SSE observed a terminal host result. Cancelling
            # it again can replace the useful error with a cleanup HTTP failure.
            terminal=True
            raise
        finally:
            # Cancel only this foreground reply. Independent tasks have different IDs.
            try:
                if not terminal: await self.cancel()
            finally:
                if self.current==ident:self.current=None

    async def cancel(self):
        if self.current: await self.api('/voice/cancel-request',{'id':self.current})

    async def control(self,command):
        parts=command.split(maxsplit=1);name=parts[0];ident=parts[1].strip() if len(parts)>1 else None
        routes={'/operations':'/operations','/pending':'/approvals','/approve':'/approve','/reject':'/reject','/tasks':'/tasks','/cancel-task':'/cancel-task','/memory':'/memory','/result':'/result'}
        if name not in routes:return None
        if name=='/result':ident=ident or self.last_request
        if name in ('/approve','/reject','/cancel-task','/result') and not ident:raise ValueError('请提供对应编号。')
        return await self.api(routes[name],{'id':ident} if ident else {})

    async def close(self):
        self.closed=True
