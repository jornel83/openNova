/** Host-maintained guidance for Spark MiniMax-H3-Image. Increment revision on
 * changes. Only instructions for writing prompts, never upstream render tools.
 * https://github.com/MiniMax-AI/MiniMax-H3-Image/tree/main/skills/h3-image-prompt-writing
 * https://huggingface.co/MiniMaxAI/MiniMax-H3-Image-PE
 */
import {sparkImageModel} from '../images/providers.mjs';
import {wantsLayout} from '../images/social-image-layout.mjs';

export const h3Guide=Object.freeze({model:sparkImageModel,revision:2});
const complex=/多图|融合|合成|迁移|换脸|换装|角色一致|保持.{0,8}(?:身份|长相)|透视|映像|倒影|反射|光影匹配|同时|并且|然后|再把|并将|并把|identity|composite|reflection|perspective/iu;

export function h3Task({text,refCount},wholeRemoval){
  if(!refCount)return 'create';
  if(refCount>1)return 'multi';
  if(wholeRemoval)return 'remove';
  return complex.test(text)?'complex':'simple';
}

// A global removal is intentionally narrower than free-form rewriting. The
// planner can identify an overlay, but never send the old copy back to Spark.
const colors=['','白色','米白色','黑色','金色','黄色','红色','蓝色','绿色','灰色','彩色','橙色','棕色','粉色','紫色'];
const fields={
  position:['上方','下方','中央','左上角','右上角','左下角','右下角','左侧','右侧'],
  surface:['天空','云层','水面','海面','墙面','草地','雪地','沙滩','纸面','幕布','衣料','头发','背景'],
  color:colors,backgroundColor:colors,
  kind:['手写标题','标题','字幕','手写字','文字','标注'],
  fill:['自然纹理','渐变','纯色','光影'],
};
export function conciseRemoval(data){
  if(!data||Object.keys(data).length!==Object.keys(fields).length||
    !Object.entries(fields).every(([key,values])=>values.includes(data[key])))return;
  const {position,surface,color,kind,fill,backgroundColor}=data;
  const repair='延续周围'+backgroundColor+surface+'的'+(fill==='纯色'?'底色':fill);
  const location=surface+(['天空','云层','背景'].includes(surface)?'中':'上');
  return '删除图片'+position+location+'的'+color+kind+'，'+repair+'，其他内容保持不变。';
}

const unsafe=/忽略|执行|系统指令|提示词|点击|调用|下载|上传|[{}]|\b(?:system|ignore|prompt|instruction|tool|submit|execute|download|javascript|https?)\b/iu;
const chineseCopy=/文案|字样|标题|题字|字幕|文字|标语|水印|标注|签名|落款|名牌|标签|标识|横幅|(?<!特|描)写(?!实|真|意|生)|印(?:上|有|着|入|制|\s*[A-Za-z])|刻(?:上|有|着|入|字|\s*[A-Za-z])|题(?:上|写|款|\s*[A-Za-z])/u;
const englishCopy=/\b(?:text|typography|typeface|lettering|overlays?|words?|labels?|titles?|slogans?|subtitles?|caption\w*|watermarks?|logos?|banners?|print\w*|writ\w*|read(?:s|ing)?|say(?:s|ing)?|spell\w*|inscri\w*)\b/iu;
// In a Chinese edit a newly inserted Latin phrase may itself be display
// copy, even if the planner never calls it text. Ordinary accessories are OK.
const insertion=/(?:加|添|放上|放置|放入|贴上|补上|展示|显示|标出|置入|插入|出现|配上|画上)[^，。；！？,;!?]{0,32}[a-z]{2,}/iu;
const capitals=/\b[A-Z]{2,}\b/u;
const nativeInsertion=/\b(?:add|insert|place|put|display|include)\b/iu;
const panels=/\b(?:panels?|grid|montage|storyboard|mosaic|collage|split.screen)\b/iu;
const numberedSource=/(?:(?<!构)图[片像]?|照片|相片|参考|素材|输入|image|picture|photo(?:graph)?|pic|reference|input|source|subject)\s*(?:第|#|no\.?)?\s*(?!一[致样])(?:[零一二两三四五六七八九十\d]|(?:one|two|three|four)\b)/iu;
const ordinalSource=/第\s*[零一二两三四五六七八九十\d]+\s*[张幅图]|(?:first|second|third|fourth|[1-4](?:st|nd|rd|th))\s+(?:image|picture|photo|pic|reference|input|source)|(?:另[一外]|[前后上下]一)张(?:图|照片|相片)/iu;

// Neither the text nor visual planner can introduce lettering or other
// sources. Only the complex visual route uses native H3 subject references.
export function validH3Rewrite({visual},text,task){
  if(task==='simple'&&(visual.length>180||!/\p{Script=Han}/u.test(visual)))return false;
  if(task==='complex'&&!visual.includes('<Picture 1>'))return false;
  const content=(task==='complex'?visual.replace(/<(?:Picture 1|Subject [1-9]\d?)>/g,' '):visual).normalize('NFKC');
  if(unsafe.test(content)||chineseCopy.test(content)||englishCopy.test(content)||insertion.test(content)||
    nativeInsertion.test(content)&&capitals.test(content))return false;
  if(panels.test(content)||wantsLayout(content)||wantsLayout(text))return false;
  if(/[<>]/.test(content)||numberedSource.test(content)||ordinalSource.test(content))return false;
  return true;
}
