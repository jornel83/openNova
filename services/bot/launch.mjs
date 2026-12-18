import {spawn} from 'node:child_process';
import {botSettings,ROOT} from './settings.mjs';
import {api} from '../../tools/bot/client.mjs';
import {requireStartupBuild} from '../../scripts/project.mjs';
import {hostCommand} from './host-command.mjs';
import {parseStartArgs} from './start-options.mjs';
import {prepareDesktop} from '../../tools/desktop/start.mjs';
import {assertRestoreLocation} from '../../tools/bot/state-backup.mjs';

process.umask(0o077);
const b=botSettings();
const options=parseStartArgs(process.argv.slice(2));
if(options.help){console.log('OpenNova Bot: pnpm start [-- --no-ui | --check | --stop] (desktop UI opens by default)');process.exit(0);}
async function showUI(health,signal) {
  if(health.workspace!==b.workspace)throw Error('现有 Bot 使用了其他工程，请检查端口与数据目录。');
  if(!options.ui)return;
  if(!health.desktopEnabled)throw Error('现有 Bot 尚未启用桌面交互；请在任务结束后 pnpm start -- --stop，再重新启动。');
  await prepareDesktop({config:b,root:ROOT,health,signal,log:console.log});
}
if(options.check){
  try{console.log(JSON.stringify(await api('/health'),null,2));}catch{console.error('Bot 宿主尚未启动。');process.exitCode=1;}
  process.exit(process.exitCode||0);
}
if(options.stop){
  try{await api('/shutdown');console.log('已请求停止 Bot 宿主，持久状态保留。');}catch{console.error('无法连接 Bot 宿主。');process.exitCode=1;}
  process.exit(process.exitCode||0);
}
assertRestoreLocation(b.home);
async function reuseExisting(){
  let existing;
  try{existing=await api('/health');}catch{}
  if(existing?.ready){await showUI(existing);console.log(`Bot 已在运行：${b.url}；复用现有会话。`);process.exit(0);}
}
await reuseExisting();
const generation=await requireStartupBuild();
// Another launcher may have started the host while we waited for the build.
await reuseExisting();
const {command,args,cwd,env}=hostCommand(process.env,generation);
console.log(`OpenNova 网页聊天：${b.url}/；内部 Harness 宿主端口：${b.webPort}；Ctrl+C 停止宿主。`);
const child=spawn(command,args,{cwd,env,stdio:'inherit'});
const controller=new AbortController();
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{controller.abort(Error('startup_cancelled'));child.kill(sig);});
child.once('error',e=>{console.error(e.message);process.exitCode=1;});
child.once('exit',code=>{process.exitCode=code??1;});

if(options.ui) {
  try {
    const deadline=Date.now()+60000;
    let health;
    while(Date.now()<deadline&&!health?.ready) {
      controller.signal.throwIfAborted();
      if(child.exitCode!==null||child.signalCode!==null)throw Error('bot_startup_failed');
      try{health=await api('/health');}catch{}
      if(!health?.ready)await new Promise(r=>setTimeout(r,300));
    }
    if(!health?.ready)throw Error('bot_startup_timeout');
    await showUI(health,controller.signal);
  }catch(error){console.error(`桌面窗口启动未完成：${error.message}；文字入口 ${b.url}/`);}
}
