"""Opt-in, per-user macOS login service for the candidate Xiaozhi adapter."""
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from xml.parsers.expat import ExpatError


ROOT = Path(__file__).resolve().parents[2]
SERVICE = ROOT / 'tools/voice/xiaozhi-service.mjs'
LABEL = 'com.opennova.xiaozhi.candidate'
SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
USAGE = '用法：python3.11 -I -B tools/voice/xiaozhi-launchagent.py --candidate install|status|uninstall'


class AgentError(Exception):
    """Only messages written here are safe for the terminal."""


def execute(*args):
    # Neither command receives API keys, NODE_OPTIONS or the interactive shell environment.
    return subprocess.run(args, env={'PATH': SYSTEM_PATH}, stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=15)


def node24(search):
    override = os.environ.get('OPENNOVA_NODE')
    candidates = [override] if override else [
        shutil.which('node', path=search), '/opt/homebrew/opt/node@24/bin/node',
        '/usr/local/opt/node@24/bin/node', '/Applications/ChatGPT.app/Contents/Resources/node']
    for binary in candidates:
        if binary and os.path.isabs(binary) and os.access(binary, os.X_OK) and Path(binary).is_file():
            version = execute(binary, '--version')
            match = re.fullmatch(rb'v24\.(\d+)\.(\d+)', version.stdout.strip())
            if version.returncode == 0 and match and tuple(map(int, match.groups())) >= (22, 3):
                return binary
    raise AgentError('请通过 OPENNOVA_NODE 指定 Node 24.22.3 或更高的 24.x 可执行文件绝对路径。')


def definition(home):
    if not SERVICE.is_file():
        raise AgentError('缺少小智服务入口，请核对当前工程。')
    env = {'HOME': str(home)}
    if 'OPENNOVA_SECRETS_FILE' in os.environ:
        secrets = os.environ['OPENNOVA_SECRETS_FILE']
        if not os.path.isabs(secrets) or not Path(secrets).is_file():
            raise AgentError('OPENNOVA_SECRETS_FILE 必须是已有配置文件的绝对路径。')
        env['OPENNOVA_SECRETS_FILE'] = secrets
    # Discover the actual CLI once. launchd does not run interactive shell startup files.
    search = [p for p in os.get_exec_path() if os.path.isabs(p)]
    search.extend([str(home / '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin',
                   '/Applications/Codex.app/Contents/Resources',
                   '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'])
    path = os.pathsep.join(search)
    node = node24(path)
    codex = shutil.which('codex', path=path)
    if not codex:
        raise AgentError('找不到 Codex CLI，请先确认当前用户可执行 codex。')
    env['PATH'] = os.pathsep.join([os.path.dirname(codex), os.path.dirname(node), SYSTEM_PATH])
    return {
        'Label': LABEL,
        'ProgramArguments': [node, str(SERVICE), '--candidate', 'run'],
        'WorkingDirectory': str(ROOT),
        'RunAtLoad': True,
        'KeepAlive': True,
        'ThrottleInterval': 15,
        'EnvironmentVariables': env,
        'StandardOutPath': '/dev/null',
        'StandardErrorPath': '/dev/null',
    }


def validate(job):
    # Check in the same directory and restricted environment launchd will use.
    command = (*job['ProgramArguments'][:-1], 'validate', '--voice')
    try:
        result = subprocess.run(command, cwd=job['WorkingDirectory'], env=job['EnvironmentVariables'],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=22)
    except (OSError, subprocess.TimeoutExpired):
        result = None
    if result is None or result.returncode:
        raise AgentError('小智服务校验失败，请确认已执行 init，核对配置、控制端口、Node 与语音依赖以及 OPENNOVA_SECRETS_FILE。')


def installed(file):
    if file.is_symlink() or (file.exists() and not file.is_file()):
        raise AgentError('同名启动项路径异常，未改动。')
    if not file.exists():
        return None
    try:
        with file.open('rb') as source:
            job = plistlib.load(source)
    except (ExpatError, ValueError, TypeError, IndexError, plistlib.InvalidFileException):
        raise AgentError('同名启动项格式异常，未改动。') from None
    args = job.get('ProgramArguments') if isinstance(job, dict) else None
    if not (isinstance(args, list) and args[1:] == [str(SERVICE), '--candidate', 'run']
            and job.get('Label') == LABEL and job.get('WorkingDirectory') == str(ROOT)):
        raise AgentError('同名启动项不属于当前工程，未改动。')
    return job


def remove_job(file, expected):
    if installed(file) != expected:
        raise AgentError('启动项在操作期间已变化，未删除。')
    file.unlink()


def manage(action):
    if sys.platform != 'darwin' or os.getuid() == 0:
        raise AgentError('请在 macOS 登录用户会话中运行，勿使用 sudo。')
    home = Path.home()
    if not home.is_absolute():
        raise AgentError('请核对用户主目录。')
    file = home / 'Library/LaunchAgents' / (LABEL + '.plist')
    domain = f'gui/{os.getuid()}'
    target = f'{domain}/{LABEL}'
    job = installed(file)
    query = execute('/bin/launchctl', 'print', target)
    loaded = query.returncode == 0
    # launchctl print returns 113 for a missing service. Other failures are not absence.
    if not loaded and query.returncode != 113:
        raise AgentError('无法查询小智启动项，请核对当前用户的图形登录会话。')
    if loaded:
        fields = [line.strip() for line in query.stdout.splitlines()]
        if not job or b'path = ' + os.fsencode(file) not in fields:
            raise AgentError('检测到来源不明的同名服务，未改动。')
    if action == 'status':
        if loaded:
            return '已安装，正在运行。' if b'state = running' in fields else '已安装，已加载但当前未运行。'
        return '已安装，尚未加载。' if job else '未安装。'
    if action == 'uninstall':
        if loaded and execute('/bin/launchctl', 'bootout', target).returncode:
            raise AgentError('停止小智服务失败，已保留启动项。')
        if job:
            remove_job(file, job)
        return '已卸载。' if job else '未安装。'

    if action != 'install':
        raise AgentError(USAGE)
    desired = definition(home)
    if job and job != desired:
        raise AgentError('启动配置已变化，请先执行 uninstall 再重新安装。')
    if loaded:
        return '已安装并加载。'
    validate(desired)
    if not job:
        file.parent.mkdir(parents=True, exist_ok=True)
        # Publish a complete, user-only plist without replacing any existing file.
        with tempfile.NamedTemporaryFile(dir=file.parent) as temp:
            plistlib.dump(desired, temp)
            temp.flush()
            os.link(temp.name, file)
    try:
        if execute('/bin/launchctl', 'bootstrap', domain, str(file)).returncode:
            raise AgentError('启动小智服务失败，请核对图形登录会话和系统后台项目设置。')
    except subprocess.TimeoutExpired:
        # launchd may have accepted the job before the client timed out.
        raise AgentError('注册超时，已保留启动项。请执行 status 查看状态，或执行 uninstall 卸载。') from None
    except (AgentError, OSError):
        if not job:
            remove_job(file, desired)
        raise
    return '已注册小智服务，登录时自动启动。'


def main(argv):
    if len(argv) != 2 or argv[0] != '--candidate' or argv[1] not in ('install', 'status', 'uninstall'):
        print(USAGE, file=sys.stderr)
        return 2
    try:
        print(manage(argv[1]))
        return 0
    except AgentError as error:
        print(error, file=sys.stderr)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        print('启动项操作失败，请核对文件格式、权限及登录会话。', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
