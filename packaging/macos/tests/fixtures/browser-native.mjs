// Test-only adapter. All account paths, owners, process listings and launch
// actions are synthetic. The only actual socket points to the test's loopback.
import {mkdirSync,writeFileSync,copyFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createBrowserNative} from '../../../../services/runtime/browser-native.mjs';
import {serveNativeMessage} from '../../../../services/runtime/browser-native-wire.mjs';
import {EXTENSION_ID,NATIVE_HOST} from '../../../../extensions/browser/native-id.mjs';

export const origin='chrome-extension://'+EXTENSION_ID+'/';
export const token='a'.repeat(64);
export const appSpaces={
  main:['OpenNova Workbench Candidate',19760],beta:['OpenNova Beta',19960],test:['OpenNova Test',20060],
};

export function fixture(home,profile='main',serverPort=0){
  const app=join(home,'Applications/OpenNova.app'),resources=join(app,'Contents/Resources');
  const code=join(resources,'app'),node=join(resources,'runtime/bin/node');
  const helper=join(resources,'runtime/bin/opennova-browser-native');
  const support=join(home,'Library/Application Support'),[name,port]=appSpaces[profile];
  const data=join(support,name),bot=join(data,'bot'),launch=join(bot,'voice-launch.lock');
  const registration=join(support,'Google/Chrome/NativeMessagingHosts',NATIVE_HOST+'.json');
  const owner=join(data,'application.lock/owner.json'),secret=join(bot,'client.token');
  const base='http://127.0.0.1:'+port,uid=process.getuid();
  const env={OPENNOVA_PACKAGED:'1',OPENNOVA_DATA_PROFILE:profile,OPENNOVA_APP_DATA:data,OPENNOVA_BOT_HOME:bot,
    OPENNOVA_BOT_PORT:String(port),OPENNOVA_BOT_WEB_PORT:String(port+1),OPENNOVA_WORKSPACE:join(data,'Workspace')};
  const args={profile,action:'connect',site:'www.xiaohongshu.com'};
  const opens=[];
  function setup(){
    for(const path of [launch,join(data,'application.lock'),join(resources,'runtime/bin'),join(code,'extensions/browser'),join(code,'packaging/macos')])
      mkdirSync(path,{recursive:true,mode:0o700});
    for(const path of [node,helper,join(code,'packaging/macos/浏览器扩展安装说明.txt')])
      writeFileSync(path,'inert fixture',{mode:0o700});
    copyFileSync(new URL('../../../../extensions/browser/manifest.json',import.meta.url),join(code,'extensions/browser/manifest.json'));
    writeFileSync(owner,JSON.stringify({pid:101,id:'9a30c771-7121-475f-adf5-16aab239cdd3'}),{mode:0o600});
    writeFileSync(join(launch,'pid'),'101',{mode:0o600});
    writeFileSync(secret,token,{mode:0o600});
  }
  const processes={
    101:'100 '+node+' '+code+'/packaging/macos/runner.mjs --native-windows --bundle-id=local.opennova.workbench-candidate --data-profile='+profile,
    102:'101 '+node+' '+code+'/scripts/project.mjs start --no-ui',
    103:'102 '+node+' '+code+'/services/bot/launch.mjs --no-ui',
    104:'103 '+node+' '+code+'/engine/harness/apps/cli/lib/bin.js --profile web --patch '+bot+'/experiment.patch.yml --host 127.0.0.1 --port '+(port+1)+' --no-open',
  };
  const images={100:join(app,'Contents/MacOS/OpenNova'),101:node,102:node,103:node,104:node,105:helper};
  const run=async(file,argv)=>{
    if(file==='/usr/bin/open'){opens.push(argv);return '';}
    if(file==='/bin/ps')return '  '+uid+' '+processes[argv[2]]+'\n';
    if(file!=='/usr/sbin/lsof')throw Error('unexpected invocation');
    if(argv.includes('-d'))return argv[argv.indexOf('-p')+1].split(',').map(pid=>'p'+pid+'\nn'+images[pid]+'\n').join('');
    const bound=serverPort||port;
    if(!argv.includes('-iTCP:'+bound))throw Error('wrong API port');
    if(argv.includes('-sTCP:LISTEN'))return 'p104\nn127.0.0.1:'+bound+'\n';
    const peer=Number(readFileSync(join(home,'peer'),'utf8'));
    return 'p104\nn127.0.0.1:'+bound+'->127.0.0.1:'+peer+'\n';
  };
  const make=(options={})=>createBrowserNative({app,home,uid,pid:104,ppid:105,env,run,isAlive:()=>true,
    validSite:site=>['www.xiaohongshu.com','xhslink.com'].includes(site),portFor:()=>serverPort||port,...options});
  return {home,app,code,profile,port,base,bot,data,support,secret,registration,owner,helper,launch,env,args,opens,run,
    images,processes,make,setup};
}

if(import.meta.main){
  const [home,profile,port,...args]=process.argv.slice(2);
  await serveNativeMessage({discover:()=>fixture(home,profile,Number(port)).make().discover(args)});
}
