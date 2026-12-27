"""Print a Tailscale policy fragment for review. Never edit the tailnet or send an invite."""
import hashlib
import ipaddress
import json
from pathlib import Path
import re
import subprocess
import sys


def fragment(login, addresses):
    # An ACL selector such as "*", "group:..." or a domain wildcard must
    # never be accepted in place of one specific recipient.
    if not isinstance(login, str) or len(login) > 254 or not re.fullmatch(
            r"[a-z0-9_+.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*", login):
        raise ValueError('需要填写受邀者本人完整的 Tailscale 登录名。')
    hosts, ports = [], []
    for item in addresses:
        if not isinstance(item, str) or '%' in item:
            raise ValueError('设备地址异常。')
        addr = ipaddress.ip_address(item)
        network = '100.64.0.0/10' if addr.version == 4 else 'fd7a:115c:a1e0::/48'
        if addr not in ipaddress.ip_network(network):
            raise ValueError('设备地址不在预期的 Tailscale 地址范围内。')
        hosts.append(str(addr))
        ports.append(str(addr) if addr.version == 4 else f'[{addr}]')
    if not hosts or len(hosts) != len(set(hosts)):
        raise ValueError('请核对 Spark 的设备地址。')
    return dict(grants=[dict(src=[login], dst=hosts, ip=['tcp:9443'])],
                tests=[dict(src=login, proto='tcp', accept=[p + ':9443' for p in ports],
                            deny=[f'{p}:{n}' for p in ports for n in (22, 443, 8000, 18180)])])


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import provision
    endpoint, owner = provision.identity()
    profile = provision.pairing(endpoint, False)
    provision.check(profile['userId'] == 'owner', '请核对当前机主配对。')
    status = json.loads(subprocess.check_output(['tailscale', 'status', '--json'], stderr=subprocess.DEVNULL))
    peer, = [p for p in status['Peer'].values()
             if p['UserID'] == status['Self']['UserID'] and p['Online']
             and 'https://' + p['DNSName'].rstrip('.') + ':9443' == endpoint]
    print('受邀者 Tailscale 登录名（只生成草案，不会发送邀请）', file=sys.stderr)
    login = input().strip().lower()
    if owner == hashlib.sha256(login.encode()).hexdigest():
        raise ValueError('受邀者不能是机主本人。')
    plan = fragment(login, peer['TailscaleIPs'])
    print('仅将数组中的条目加入现有策略，保留原管理规则。核查所有宽泛放行规则并通过策略测试后再共享。', file=sys.stderr)
    print(json.dumps(plan, indent=2))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, KeyError, EOFError, OSError, subprocess.SubprocessError):
        sys.exit('未生成草案。请核对机主配对、设备在线状态和受邀登录名。')
