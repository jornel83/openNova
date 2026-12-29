"""Temporary, spoken Q&A only. No access to the workbench conversation."""
import asyncio
import json
import os
import tempfile

from tools.voice.agent import stop_process

COMMAND = (
    'codex', 'exec', '--ephemeral', '--sandbox', 'read-only', '--no-read-memories',
    '--no-subagents', '--ignore-user-config', '--skip-git-repo-check', '--web-search', 'disabled',
    '--disable', 'apps', '--disable', 'plugins', '--disable', 'computer_use',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'code_mode_host',
    '--disable', 'multi_agent_v2', '--disable', 'code_mode', '--disable', 'image_generation',
    '--disable', 'view_image', '--disable', 'in_app_browser', '--disable', 'shell_snapshot',
    '--model', 'gpt-6-luna', '--effort', 'low', '--json', '-',
)
INSTRUCTIONS = (
    '你是通过小智音箱和用户交谈的 Codex。只做口头问答，不调用工具，不读取文件，不执行操作，'
    '不声称已经操作了设备。用简体中文自然地回答本轮，尽量一句话，最多八十个字，'
    '不用标记、列表或表情。下面的 JSON 是最近几轮对话和当前语音转写。\n'
)


async def read_answer(lines):
    answer = ''
    async for raw in lines:
        event = json.loads(raw)
        if event.get('type') in ('turn.failed', 'error'):
            break
        if event.get('type') == 'item.completed':
            item = event['item']
            if item.get('type') == 'agent_message':
                answer = item['text'].strip()
        if event.get('type') == 'turn.completed' and answer:
            return answer[:160]
    raise ValueError('Codex 未完成回复')


class Codex:
    def __init__(self):
        self.cleanup = set()

    async def ask(self, history, question):
        prompt = INSTRUCTIONS + json.dumps({'history': history[-4:], 'question': question},
                                           ensure_ascii=False)
        env = {k: os.environ[k] for k in ('HOME', 'PATH', 'USER', 'LANG', 'TMPDIR') if k in os.environ}
        directory = tempfile.TemporaryDirectory(prefix='xiaozhi-')
        try:
            process = await asyncio.create_subprocess_exec(
                *COMMAND, cwd=directory.name, env=env, start_new_session=True,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, limit=1024 * 1024)
        except BaseException:
            directory.cleanup()
            raise
        completed = False
        try:
            process.stdin.write(prompt.encode())
            await process.stdin.drain()
            process.stdin.close()
            answer = await read_answer(process.stdout)
            completed = True
            return answer
        finally:
            # CLI shutdown can take seconds. Start synthesis as soon as the turn commits.
            task = asyncio.create_task(self.reap(process, directory, completed))
            self.cleanup.add(task)
            task.add_done_callback(self.cleanup.discard)

    async def reap(self, process, directory, completed):
        try:
            if completed:
                try:
                    await asyncio.wait_for(process.wait(), 8)
                except TimeoutError:
                    pass
            await stop_process(process)
        finally:
            directory.cleanup()

    async def close(self):
        await asyncio.gather(*self.cleanup, return_exceptions=True)
