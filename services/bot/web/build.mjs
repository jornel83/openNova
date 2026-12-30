/** Bundle OpenNova's web app with the pinned upstream UI components. */
import {createRequire} from 'node:module';
import {basename,dirname,join} from 'node:path';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {ROOT,botSettings} from '../settings.mjs';
import {loadSettings} from '../../agent/settings.mjs';
import {build} from 'esbuild';

const webRequire=createRequire(import.meta.url);

// These modules also appear in historical conversation views. Omit their
// implementations from the invite-only build, including the action handlers.
const ownerControls={
  'computer-inline.jsx':'ComputerControls',
  'computer-report.jsx':'ComputerReport',
  'development-release.jsx':'DevelopmentRelease',
  'voice-devices.jsx':'VoiceDevices',
};
const omitOwnerControls={name:'omit-owner-controls',setup(builder){
  builder.onLoad({filter:/\.jsx$/},({path})=>{
    if(dirname(path)!==import.meta.dirname)return;
    const component=ownerControls[basename(path)];
    if(component)return {contents:`export function ${component}(){return null}`,loader:'js'};
  });
}};

export async function buildWeb({plugin,harnessRoot,outdir,friendsBeta=false}) {
  await mkdir(join(outdir,'assets'),{recursive:true});
  const pages=[{entry:'app',file:'index',title:'对话'},{entry:'workbench',file:'workbench',title:'工作台'}];
  await build({entryPoints:pages.map(({entry})=>join(ROOT,'services/bot/web',entry+'.jsx')),outdir:join(outdir,'assets'),
    bundle:true,splitting:true,format:'esm',platform:'browser',target:['es2022','safari17'],jsx:'automatic',
    plugins:friendsBeta?[omitOwnerControls]:[],
    alias:{'@opennova/ds-bot':join(plugin,'src/client'),
      '@deepseek-ai/dsh-client-ui-primitives':join(ROOT,'services/bot/web/harness-ui.jsx'),
      react:dirname(webRequire.resolve('react/package.json')),'react-dom':dirname(webRequire.resolve('react-dom/package.json'))},
    loader:{'.module.css':'local-css','.woff':'file','.woff2':'file','.ttf':'file','.wasm':'file'},
    define:{'process.env.NODE_ENV':'"production"',__OPENNOVA_FRIENDS_BETA__:String(friendsBeta)},minify:true,charset:'utf8',logOverride:{'import-is-undefined':'error'},logLevel:'warning',legalComments:'linked',
  });
  for(const {entry,file,title} of pages){
    await writeFile(join(outdir,file+'.html'),`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenNova · ${title}</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/assets/${entry}.css"></head><body><div id="root"></div><script type="module" src="/assets/${entry}.js"></script></body></html>`);
  }
  await writeFile(join(outdir,'assets','DeepSeek-Bot-LICENSE.txt'),await readFile(join(plugin,'LICENSE')));
}
if(process.argv[1]===import.meta.filename){
  const b=botSettings(),s=loadSettings();
  const friendsBeta=process.argv.includes('--friends-beta');
  await buildWeb({plugin:b.plugin,harnessRoot:s.harnessRoot,friendsBeta,outdir:join(ROOT,friendsBeta?'output/friends-beta/web':'output/bot/web')});
  console.log('OpenNova 网页资源已构建。');
}
