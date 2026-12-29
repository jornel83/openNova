#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {accessSync,constants,existsSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {delimiter,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ROOT,checkEngineSources} from '../services/runtime/sources.mjs';

const steps=['setup','build','doctor','audit:sources'];
const usage=`OpenNova · Mac 首次配置
  node scripts/first-run.mjs          离线只读预检
  node scripts/first-run.mjs --setup  预检后安装项目依赖、构建、检查并审计源码
配置时可能联网下载依赖。无需账号，不启动服务，不安装应用或全局工具。`;

// Even a version query may download pnpm via Corepack or trigger an Apple
// developer tools installer. Only inspect files until --setup is explicit.
function executable(name,root,env) {
  const dirs=name.includes('/')?['']:(env.PATH||'').split(delimiter).filter(Boolean);
  for(const dir of dirs){
    const file=resolve(root,dir,name);
    try{
      if(!statSync(file).isFile())continue;
      accessSync(file,constants.X_OK);
      return file;
    }catch{ /* Try the next PATH entry. */ }
  }
}

function sourceCheck(root) {
  const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
  if(pkg.name!=='opennova'||!pkg.packageManager?.startsWith('pnpm@')||!steps.every(step=>pkg.scripts?.[step]))throw Error('package.json');
  checkEngineSources(root);
  for(const file of ['pnpm-lock.yaml','engine/harness/pnpm-lock.yaml','engine/bot/ds-bot/package-lock.json',
    'engine/siwc/package-lock.json','services/bot/desktop/package-lock.json','tools/image/requirements.lock.txt',
    'scripts/project.mjs','scripts/source-audit.mjs','tools/setup/image-runtime.py','tools/setup/bootstrap.py','services/agent/keychain.swift']){
    if(!statSync(join(root,file),{throwIfNoEntry:false})?.isFile())throw Error(file);
  }
  return pkg.packageManager;
}

// A directly installed pnpm may switch versions based on packageManager.
// Corepack and other shims do not reveal their selected version offline.
function pnpmEntry(file) {
  try{
    const entry=realpathSync(file);
    if(!entry.endsWith('/bin/pnpm.cjs'))return;
    const pkg=JSON.parse(readFileSync(resolve(dirname(entry),'../package.json'),'utf8'));
    if(pkg.name==='pnpm'&&pkg.version)return 'pnpm@'+pkg.version;
  }catch{ /* No readable package metadata for this launcher. */ }
}

export function main(args,{root=ROOT,env=process.env,platform=process.platform,nodeVersion=process.versions.node,log=console.log}={}) {
  if(args.length===1&&['-h','--help'].includes(args[0])){log(usage);return 0;}
  const setup=args.length===1&&args[0]==='--setup';
  if(args.length&&!setup){log('参数无效。\n'+usage);return 2;}

  log('OpenNova · Mac 环境预检（只读）');
  let ready=true;
  function check(ok,name,fix) {
    if(!ok)ready=false;
    log(ok?'[通过] '+name:'[待处理] '+name+'。'+fix);
  }
  check(platform==='darwin','macOS','请在 Mac 上执行首次配置。');
  const [major,minor,patch]=nodeVersion.split('.').map(Number);
  check(/^\d+\.\d+\.\d+$/.test(nodeVersion)&&major===24&&(minor>22||(minor===22&&patch>=3)),'Node '+nodeVersion,
    '请切换到 Node >=24.22.3 <25，建议 24.24.0，并检查 PATH。');
  let manager;
  try{
    manager=sourceCheck(root);
    check(true,'内置引擎、配置脚本和依赖锁');
  }catch(error){
    check(false,'源码检查失败（'+error.message+'）','请从同一版本的完整源码恢复缺失或损坏的文件。');
  }
  const find=name=>executable(name,root,env);
  const pnpm=find('pnpm');
  const entry=pnpm&&pnpmEntry(pnpm);
  check(pnpm,'pnpm 命令','请配置 pnpm。有 Corepack 时可手动运行 corepack enable。');
  if(manager){
    if(entry&&entry!==manager)log('[提示] 检测到 '+entry+' 入口，项目要求 '+manager+'。请确认支持自动切换版本。');
    else log('项目指定 '+manager+'。');
    if(!pnpm||(entry&&entry!==manager))log('使用 Corepack 时可手动运行 corepack prepare '+manager+' --activate。');
  }
  check(find('npm'),'npm 命令','请使用包含 npm 的 Node 24 发行版，并检查 PATH。');
  check(find(env.OPENNOVA_PYTHON||'python3.11'),'Python 命令（需 3.11）','请安装 python3.11 或将 OPENNOVA_PYTHON 指向 Python 3.11 可执行文件。');
  check(find('uv'),'uv 命令','请安装 uv 并加入 PATH，例如使用 brew install uv。');
  const cc=find('cc'),swift=find('swiftc');
  check(cc&&swift,'cc 和 swiftc 命令','请运行 xcode-select --install 安装 Xcode Command Line Tools。');
  if(cc==='/usr/bin/cc'||swift==='/usr/bin/swiftc')log('[提示] Mac 系统命令可能是占位入口。请用 xcode-select -p 确认工具链，缺失时运行 xcode-select --install。');
  if(!find('ffmpeg'))log('[可选] 完整回归还需 FFmpeg，可用 brew install ffmpeg 安装。');
  log('仅核实了 Node 的运行版本，其他工具未执行版本查询或试编译。');
  if(!ready){log('预检未通过。请修复以上项目后重新运行预检。');return 1;}
  if(!setup){log('预检通过。确认要下载依赖并构建时，运行 node scripts/first-run.mjs --setup');return 0;}

  const childEnv={...env,PATH:[dirname(process.execPath),env.PATH].filter(Boolean).join(delimiter)};
  for(const step of steps){
    const command='pnpm run '+step;
    log('正在执行 '+command);
    const {error,signal,status}=spawnSync(pnpm,['run',step],{cwd:root,env:childEnv,stdio:'inherit'});
    if(error||signal||status!==0){
      log(command+' 失败（'+(error?.message||signal||'退出码 '+status)+'），已停止。请按上方输出排查。');
      return status||1;
    }
  }
  log('首次配置完成。未启动 OpenNova。');
  return 0;
}

if(process.argv[1]&&existsSync(process.argv[1])&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  process.exitCode=main(process.argv.slice(2));
}
