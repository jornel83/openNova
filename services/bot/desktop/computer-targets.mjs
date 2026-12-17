/** Host-owned, single-observation references. Never send a native handle to the model. */
import {createHash,randomUUID} from 'node:crypto';

const fillRoles=new Set(['AXTextField','AXTextArea']);
const pressRoles=new Set(['AXButton','AXCheckBox','AXRadioButton']);
const sensitive=/密码|口令|验证[码器]|动态码|安全码|助记词|私钥|密钥|卡号|信用卡|银行卡|付款|支付|转账|汇款|结账|订阅|登录|登入|授权|解锁|password|passwd|passcode|passphrase|securetext|secret|privatekey|apikey|accesstoken|onetimecode|verificationcode|creditcard|cardnumber|checkout|payment|transferfunds|sign[io]n|login|unlock|authenticat|\b(?:pin|otp|cvv|cvc|2fa|mfa)\b/iu;
const commitment=/发送|发出|发表|发布|提交|共享|分享|邀请|上传|购买|下单|确认|确定|同意|继续|允许|授权|删除|移除|抹掉|清空|丢弃|清除|卸载|安装|运行|执行|覆盖|保存|存储|退出|关机|重启|\b(?:ok|yes|allow|approve|agree|confirm|continue|accept|authorize|send|post|publish|submit|share|invite|upload|pay|purchase|order|buy|subscribe|delete|remove|erase|trash|discard|empty|clear|uninstall|install|run|execute|replace|save|quit|shutdown|restart)\b/iu;
const reserved=/^(?:local\.opennova\.|com\.deepseek\.harness\.|com\.apple\.(?:terminal|systempreferences|systemsettings|securityagent|keychainaccess|passwords|automator|scripteditor2|shortcuts|loginwindow|installer|systemuiserver|controlcenter)(?:\.|$)|com\.googlecode\.iterm2|com\.mitchellh\.ghostty|dev\.warp\.|com\.agilebits\.|com\.1password\.|com\.bitwarden\.)/i;
const protectedName=/^(?:OpenNova(?: Practice)?|DSH Computer Use|Terminal|iTerm2?|Ghostty|Warp|Console|Keychain Access|Passwords|System Settings|Script Editor|Automator|1Password|Bitwarden|终端|钥匙串访问|密码|系统设置|脚本编辑器)$/i;
export const cleanText=value=>typeof value==='string'&&value.length>0&&value.length<=512&&!!value.trim()&&!/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value);
const normalized=text=>text.normalize('NFKC').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_.-]+/g,' ').trim();
function sensitiveText(text){
  const normal=normalized(text);
  return sensitive.test(normal)||sensitive.test(normal.replace(/\s+/gu,''));
}
function regularApp(app){
  const path=app.authorization.executablePath;
  return cleanText(app.bundleId)&&!reserved.test(app.bundleId)&&!protectedName.test(app.name.normalize('NFKC'))&&
    !path.split('/').some(p=>p==='..'||p==='.'||protectedName.test(p.replace(/\.app$/i,'')))&&
    /\.app\/Contents\/MacOS\/[^/]+$/.test(path);
}
function inside(box,area){
  if(!Array.isArray(box)||box.length!==4||!box.every(Number.isFinite))return false;
  const [x,y,w,h]=box;
  return w>0&&h>0&&x>=area.x&&y>=area.y&&x+w<=area.x+area.width&&y+h<=area.y+area.height;
}

function describe(node,window){
  const {role,subrole,enabled,elementId,guardId,bounds,value,actions}=node;
  const fill=fillRoles.has(role);
  if(!fill&&!pressRoles.has(role))return;
  if(!cleanText(guardId)||!cleanText(elementId)||enabled!==true||!inside(bounds,window.bounds))return;
  // A missing subrole field is also how an older helper is detected.
  if(subrole!==null&&subrole!==''&&!(role==='AXTextField'&&subrole==='AXSearchField'))return;
  if(fill?(node.valueWritable!==true||typeof value!=='string'):(!Array.isArray(actions)||!actions.includes('AXPress')))return;
  const fields=[node.title,node.description,node.placeholder,node.help,node.identifier,node.url,
    !fill&&typeof value==='string'?value:null].filter(v=>v!=null&&v!=='');
  if(fields.some(v=>!cleanText(v)||sensitiveText(v)||commitment.test(normalized(v))))return;
  const label=node.title||node.description||node.placeholder||node.help||
    (fill?(role==='AXTextArea'?'无标题文本区':'无标题文本框'):null);
  if(!cleanText(label)||label.length>160)return;
  const action=fill?'fill':'click';
  // Exclude focus and selection: opening the confirmation can change both.
  const key=createHash('sha256').update(JSON.stringify([guardId,elementId,role,subrole,node.identifier,node.title,
    node.description,node.placeholder,node.help,node.url,bounds,enabled,node.valueWritable,actions,node.selected,value])).digest('hex');
  return {label,role,action,key,elementId,guardId,...(fill?{previousLength:[...value].length}:{})};
}

export function inspectTargets(app,window,state){
  if(!regularApp(app)||window.onCurrentSpace!==true||!Array.isArray(state.elements)||
      state.truncated!==false||state.hasUnreadableElements||state.hasSecureElements||
      (window.title!==''&&!cleanText(window.title))||sensitiveText(window.title)||commitment.test(normalized(window.title)))return {candidates:[]};
  // Chrome initially exposes only the toolbar. A non-addressable web area
  // appears as an unnumbered role in the native tree, not in elements.
  if(/^(?:com\.google\.chrome(?:\.for\.testing)?|org\.chromium\.chromium)$/i.test(app.bundleId)&&
      !state.elements.some(node=>node.role==='AXWebArea')&&!/(?:^|\n) *- AXWebArea(?:[ \n]|$)/.test(state.tree))
    return {candidates:[],pagePending:true};
  const candidates=state.elements.map(node=>describe(node,window)).filter(Boolean);
  const labels=candidates.map(t=>t.action+'|'+normalized(t.label).toLowerCase());
  return {candidates:candidates.filter((target,i)=>labels.indexOf(labels[i])===labels.lastIndexOf(labels[i])&&
    state.elements.filter(n=>n.elementId===target.elementId||n.guardId===target.guardId).length===1)};
}

export function ordinaryTargets(app,window,state){
  return inspectTargets(app,window,state).candidates;
}

export function issueTargets(candidates){
  const grants=new Map(),targets=[];
  for(const target of candidates.slice(0,48)){
    const targetId=randomUUID();
    grants.set(targetId,target);
    const {action,role,label}=target;
    targets.push({targetId,action,role,label});
  }
  return {grants,targets};
}
