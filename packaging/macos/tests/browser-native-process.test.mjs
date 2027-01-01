// Real Darwin kernel views for an isolated five-process lookalike. No existing
// profile, Chrome, extension registry, fixed listener, or application executable.
import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {constants,copyFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fixture,origin} from './fixtures/browser-native.mjs';

test('Darwin verifies a synthetic unified launch chain and the actual accepted loopback socket',
  {skip:process.platform!=='darwin',timeout:24000},async t=>{
    const home=realpathSync(mkdtempSync(join(tmpdir(),'模拟 home ')));
    t.after(()=>rmSync(home,{recursive:true,force:true}));
    const profile='test',f=fixture(home,profile);
    f.setup();
    const launcher=join(f.app,'Contents/MacOS/OpenNova'),node=join(f.app,'Contents/Resources/runtime/bin/node');
    const entry=join(home,'app.mjs'),runner=join(f.code,'packaging/macos/runner.mjs');
    const project=join(f.code,'scripts/project.mjs'),launch=join(f.code,'services/bot/launch.mjs');
    const host=join(f.code,'engine/harness/apps/cli/lib/bin.js'),child=join(home,'child.mjs');
    const bridge=new URL('../../../services/runtime/browser-native.mjs',import.meta.url).href;
    const wire=new URL('../../../services/runtime/browser-native-wire.mjs',import.meta.url).href;
    const synthetic=join(home,'synthetic.mjs');
    const start=(file,args)=>"import {spawn} from 'node:child_process';"+
      'spawn('+JSON.stringify(file)+','+JSON.stringify(args)+",{stdio:'inherit'}).on('exit',code=>process.exitCode=code??1);";
    for(const path of [launcher,node,f.helper]){
      mkdirSync(dirname(path),{recursive:true});
      copyFileSync(process.execPath,path,constants.COPYFILE_FICLONE);
    }
    for(const path of [runner,project,launch,host])mkdirSync(dirname(path),{recursive:true});
    writeFileSync(join(f.code,'package.json'),'{"type":"module"}');
    writeFileSync(entry,start(node,[runner,'--native-windows','--bundle-id=local.opennova.workbench-candidate','--data-profile='+profile]));
    writeFileSync(runner,"import {writeFileSync} from 'node:fs';"+
      'writeFileSync('+JSON.stringify(f.owner)+",JSON.stringify({pid:process.pid,id:'cfd0ac4b-f660-453f-9026-d2d7c6fa8f44'}));"+
      'writeFileSync('+JSON.stringify(join(f.launch,'pid'))+',String(process.pid));'+start(node,[project,'start','--no-ui']));
    writeFileSync(project,start(node,[launch,'--no-ui']));
    writeFileSync(launch,start(node,[host,'--profile','web','--patch',join(f.bot,'experiment.patch.yml'),'--host','127.0.0.1','--port',String(f.port+1),'--no-open']));
    writeFileSync(synthetic,String.raw`
      import {createBrowserNative} from ${JSON.stringify(bridge)};
      import {execFile} from 'node:child_process';
      import {promisify} from 'node:util';
      export function make(port){
        return createBrowserNative({
          home:process.env.HOME,app:process.env.APP,uid:process.getuid(),portFor:()=>port,
          validSite:site=>site==='xhslink.com',
          run:async(file,args)=>{
            if(file==='/usr/bin/open')return '';
            if(!['/usr/sbin/lsof','/bin/ps'].includes(file))throw Error('unexpected tool');
            const {stdout}=await promisify(execFile)(file,args,{env:{LC_ALL:'en_US.UTF-8',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},maxBuffer:2*1024*1024,timeout:1800});
            return stdout;
          }
        });
      }
    `);
    writeFileSync(host,String.raw`
      import {createServer} from 'node:http';
      import {make} from ${JSON.stringify(synthetic)};
      const server=createServer(async(req,res)=>{
        for await(const _ of req){}
        if(req.url!=='/desktop/native'||!req.headers.authorization)throw Error('unexpected request');
        res.end(JSON.stringify({version:1,profile:'test',base:'http://127.0.0.1:20060'}));
      });
      server.listen(0,'127.0.0.1',async()=>{
        const port=server.address().port;
        const {ok}=await make(port).prepare({profile:'test',action:'connect',site:'xhslink.com'});
        console.log(JSON.stringify({ok,port}));
      });
    `);
    writeFileSync(child,"import {serveNativeMessage} from "+JSON.stringify(wire)+";import {make} from "+JSON.stringify(synthetic)+
      ";await serveNativeMessage({discover:()=>make(+process.env.TEST_PORT).discover(process.argv.slice(2))});");
    const helper=join(home,'parent.mjs');
    writeFileSync(helper,start(node,[child,origin]));
    const env={HOME:home,APP:f.app,...f.env};
    const mock=spawn(launcher,[entry],{cwd:home,env,detached:true,stdio:['ignore','pipe','pipe']});
    t.after(()=>{try{process.kill(-mock.pid,'SIGKILL');}catch{}});
    const status=await Promise.race([
      once(mock.stdout,'data').then(([chunk])=>JSON.parse(String(chunk))),
      once(mock,'exit').then(()=>{throw Error('synthetic launcher failed');}),
    ]);
    assert.equal(status.ok,true);
    const send=async()=>{
      const proc=spawn(f.helper,[helper],{cwd:'/',env:{...env,TEST_PORT:String(status.port)},timeout:7000});
      const buf=Buffer.from('{"version":1,"action":"discover"}');
      proc.stdin.end(Buffer.concat([Buffer.from([buf.length,0,0,0]),buf]));
      const chunks=[];
      proc.stdout.on('data',chunk=>chunks.push(chunk));
      const [code]=await once(proc,'close');
      assert.equal(code,0);
      const result=Buffer.concat(chunks);
      assert.equal(result.readUInt32LE(),result.length-4);
      return JSON.parse(result.subarray(4));
    };
    assert.deepEqual(await send(),{version:1,profile,base:f.base});
    const owner=JSON.parse(readFileSync(f.owner));
    writeFileSync(f.owner,JSON.stringify({...owner,pid:mock.pid}));
    writeFileSync(join(f.launch,'pid'),String(mock.pid));
    assert.deepEqual(await send(),{error:'unavailable'});
  });
