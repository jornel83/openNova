/** Lazy, disposable connection to Harness's signed macOS application. No global input. */
import {existsSync,readFileSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const APP='OpenNova Practice.app';
const limits={width:1440,height:1200,fit:'inside',withoutEnlargement:true};
const maxImageBytes=2*1024*1024;
const applicationId='local.opennova.computer-practice';
const methods=new Set(['getCapabilities','getApp','listWindows','getState','screenshot','setValue','invoke']);

export function nativeLayout(harnessRoot,packaged=process.env.OPENNOVA_PACKAGED==='1'){
  const root=resolve(harnessRoot,'../..');
  const pkg=join(harnessRoot,'packages/computer-use');
  const dev=join(root,'output/macos/computer-use/bundles.noindex');
  const directory=join(packaged?join(pkg,'cua-macos/native/bin'):dev,'darwin-'+process.arch);
  const practice=join(packaged?resolve(root,'../../Helpers'):dev,APP);
  return {pkg,directory,practice,executable:join(practice,'Contents/MacOS/OpenNovaPractice')};
}

export async function resolveNativeTransport(harnessRoot,packaged){
  const layout=nativeLayout(harnessRoot,packaged);
  const from=file=>import(pathToFileURL(join(layout.pkg,file)).href);
  const [mac,{NativeClient}]=await Promise.all([from('cua-macos/lib/index.js'),from('cua/lib/native-client.js')]);
  const helperPath=await mac.nativeExecutablePath(layout.directory,'release');
  // Never compile or replace a helper on demand. Its own application owns the OS grants.
  if(realpathSync(helperPath)!==join(realpathSync(layout.directory),helperPath.slice(layout.directory.length+1)))throw Error('invalid_computer_helper');
  const config=mac.Config({recentActivityWindowMs:'off',blockSystemInput:true});
  return {layout,mac,NativeClient,config,helperPath};
}

export async function imageFromWindow(harnessRoot,response,windowId){
  if(response.windowId!==windowId||response.mimeType!=='image/png'||typeof response.data!=='string'||response.data.length>48*1024*1024)
    throw Error('computer_invalid_window_image');
  const sharp=createRequire(join(harnessRoot,'packages/attachment/attachment-local/package.json'))('sharp');
  const image=sharp(Buffer.from(response.data,'base64'),{limitInputPixels:32*1024*1024,failOn:'error'});
  const meta=await image.metadata();
  if(meta.format!=='png'||meta.width!==response.pixelWidth||meta.height!==response.pixelHeight)throw Error('computer_invalid_window_image');
  const data=await image.resize(limits).jpeg({quality:85}).toBuffer();
  if(!data.length||data.length>maxImageBytes)throw Error('computer_image_too_large');
  return {data,mediaType:'image/jpeg'};
}

// The upstream launcher installs nested helpers in Application Support. The
// system grant is for that running app, whose executable must match our build.
export function permissionBundle({launchApplication,helper},helperPath){
  const bundle=launchApplication?.path;
  if(typeof bundle!=='string'||!bundle.endsWith('/DSH Computer Use.app')||
      helper?.path!==join(bundle,'Contents/MacOS/dsh-cua-native')||
      realpathSync(helper.path)!==helper.path||
      !readFileSync(helper.path).equals(readFileSync(helperPath)))throw Error('invalid_computer_helper');
  return bundle;
}

export function createComputerNative(ctx,harnessRoot){
  const layout=nativeLayout(harnessRoot);
  const available=process.platform==='darwin'&&existsSync(join(layout.directory,'current.json'));
  async function connect(signal){
    const {mac,NativeClient,config,helperPath}=await resolveNativeTransport(harnessRoot);
    signal.throwIfAborted();
    const subprocess=ctx.get('subprocess');
    if(!subprocess)throw Error('computer_subprocess_unavailable');
    const client=new NativeClient({subprocess},{...config,helperPath,cwd:process.cwd()},
      (owner,native)=>mac.createSharedNativeChannel(owner,native,config));
    const close=()=>client.dispose();
    const abort=()=>{void close().catch(()=>{});};
    signal.addEventListener('abort',abort,{once:true});
    return {
      async request(method,params,requestSignal){
        if(!methods.has(method))throw Error('computer_method_unavailable');
        const scope=AbortSignal.any([signal,requestSignal]);
        scope.throwIfAborted();
        const result=await client.request(method,params,scope);
        scope.throwIfAborted();
        if(method==='screenshot')return imageFromWindow(harnessRoot,result,params.windowId);
        return result;
      },
      async reveal(){
        const status=await client.request('permissionStatus',{},signal);
        const bundle=permissionBundle(status,helperPath);
        await execute('/usr/bin/open',['-R',bundle],{timeout:8000,signal});
        return '已在访达中选中 DSH Computer Use。可按 ⌥⌘C 复制路径，再在权限列表点「＋」，按 ⇧⌘G 粘贴路径。';
      },
      async permissions(){
        const {permissions}=await client.request('getCapabilities',{},signal);
        const permission=!permissions.accessibility?'accessibility':!permissions.screenRecording?'screenRecording':null;
        if(!permission)return {message:'系统显示辅助功能和屏幕录制均已开启。请用练习窗口验证实际访问。'};
        const params=mac.createPermissionParameters(config.permissionPollIntervalMs)('requestPermission',permission,'zh');
        await client.request('requestPermission',params,signal);
        return {permission,message:permission==='accessibility'?'请在系统设置中为 DSH Computer Use 授予辅助功能权限。':'如需截图，请在系统设置中为 DSH Computer Use 授予屏幕录制权限。'};
      },
      async close(){signal.removeEventListener('abort',abort);await close();},
    };
  }
  function isPractice(app){
    return app.bundleId===applicationId&&app.name==='OpenNova Practice'&&existsSync(layout.executable)
      &&app.authorization?.executablePath===realpathSync(layout.executable);
  }
  async function practice(signal){
    if(!existsSync(layout.executable))throw Error('computer_practice_missing');
    await execute('/usr/bin/codesign',['--verify','--strict',layout.practice],{timeout:5000,signal});
    await execute('/usr/bin/open',[layout.practice],{timeout:8000,signal});
    return '练习窗口已打开。你可以请我读取窗口，填写一句短文本，再点击本地预览。';
  }
  return {available,connect,isPractice,practice};
}
