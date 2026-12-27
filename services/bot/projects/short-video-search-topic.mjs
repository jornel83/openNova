// Search only the subject of the brief. Keep the original instructions for planning.
const address=/(?:https?:\/\/|www\.)[^\s<>"'，。；！？）】]+/giu;
const parameter=/(?:[?&#]|\\&|\b(?:xsec_|utm_|share_))[\w.-]+=[^\s<>"'，。；！？）】]+/giu;
const image=/^(?:(?:使用|用|根据|请用|让|把|将|结合|以)\s*)?(?:参考)?图(?:片)?\s*[0-9一二三四五六七八九十]+(?:\s*(?:和|、|与|及|,)\s*(?:图(?:片)?)?\s*[0-9一二三四五六七八九十]+)*(?:里面|里|上|中)?的?\s*/u;
const roles=/^(?:[0-9一二两三四]+个|双|单)?(?:人物|角色|主角|人)(?:来|一起)?(?=介绍|讲|解说|演示|讨论|科普|分享|做|拍|生成|制作|$)/u;
const reference=/^(?:请)?(?:参考|模仿|仿照|按照|借鉴).{0,24}?(?:短?视频|资料|画面|链接|原片)(?:的?(?:风格|节奏|分镜|内容|拍法|做法))?\s*(?=[:：]?$|帮我|介绍|讲|做|拍|制作|生成一|创作)/u;
const format=/(?:\d+\s*(?:秒钟?|分钟)|\d{3,4}p\b|9[:：]16|16[:：]9|竖屏|横屏|分辨率|时长)\s*/giu;
const wrapper=/(?:的)?(?:原创|同款)?(?:双角色|双人|单人|无人)?(?:科普|美食|剧情|动画|口播)?(?:短视频|视频|短片|小短剧)$/u;
const order=/^(?:请|麻烦)?(?:帮我|给我|为我)?(?:创作|制作|生成|拍摄|拍|做)(?:一?[个条部段支])?\s*/u;
const explain=/^(?:主题(?:是|为)?|选题|关于|介绍|讲解|讲一讲|讲讲|解说|演示|讨论|科普|分享)(?:一下)?[：:\s]*/u;

function subject(clause){
  let text=clause.trim().replace(/^(?:请|麻烦)?(?:帮我|给我|为我)/u,'').trim();
  const withImage=image.test(text);
  if(withImage){
    text=text.replace(image,'').replace(roles,'').trim();
    if(/^(?:是|作为|为|用作|扮演|[：:])/u.test(text))return '';
  }
  const withReference=reference.test(text);
  text=text.replace(reference,'').trim();
  if(/^(?:参考|参考链接|视频链接|链接|复制.{0,20}打开.{0,20}|打开.{0,20}查看.{0,20})?[：:]*$/u.test(text))return '';
  const plain=text.replace(format,'').trim();
  if(!plain)return '';
  // Strip output settings in production requests, not facts such as "30秒心肺复苏步骤".
  if(wrapper.test(text)&&(order.test(text)||withReference||withImage||plain!==text)){
    text=plain.replace(order,'').replace(/^的/u,'').replace(wrapper,'').trim();
    const named=text.match(/^以(.+)为主题$/u);
    if(named)text=named[1];
  }
  return text.replace(explain,'').replace(/^[《“"]|[》”"]$/gu,'').trim();
}

export function researchQuery(topic){
  if(typeof topic!=='string')return '';
  const clean=topic.replace(address,' ').replace(parameter,' ').replace(/[ \t]+/gu,' ').trim();
  const parts=clean.split(/[，。；;\n]/u).map(subject).filter(Boolean);
  return [...new Set(parts)].join(' ').slice(0,180).toWellFormed().trim();
}

const generation=/(?:参考|图生|文生|生成式|生成|合成|编辑|AI\s*)视频|视频(?:生成|合成|编辑|制作|模型)|video[- ]generation/iu;
const technical=/开发(?:者|指南|文档)|模型列表|调用示例|请求参数|接口文档|API\b|SDK\b|模型服务|搜索文档|\/(?:docs?|developers?|api-reference)\//iu;
// These titles are sometimes search-only hits, with no API keywords in
// the snippet. The actual subject can legitimately be a video tool.
const toolDoc=/参考图(?:片)?生成视频|(?:首帧|尾帧|参考图).{0,24}(?:首帧|尾帧|参考图)|generate from reference|reference[- ]to[- ]video|(?:seedance|wan\s*\d|可灵|即梦|文生视频|图生视频).{0,60}(?:案例|用法|参考图|文档|模型|prompt|guide|tutorial)|(?:awesome[-_ ]seedance|learnprompt\/|docs\.qwencloud\.com\/.*video|platform\.qianwenai\.com\/.*video)/iu;
const toolTopic=/seedance|wan\s*\d|可灵|即梦|千问|qwen|视频提示词|文生视频|图生视频|提示词工程|视频模型/iu;
export const isVideoTechnology=subject=>generation.test(subject)||technical.test(subject)||toolTopic.test(subject);
const navigation=/跳转到主要内容|跳至正文|首页|登录|注册|工作台|控制台|搜索文档|搜索|导航|帮助中心|文档|返回顶部|联系我们|skip to (?:main )?content|home page/giu;

// Apply only to search hits. A supplied link is separate, explicit evidence.
export function relevantSource(query,{title='',excerpt='',url=''}){
  const body=excerpt.replace(/^搜索摘要\s*·\s*/u,'').replace(/\]\([^)]*\)/gu,']').replace(address,' ').trim();
  const text=title+' '+body;
  if(!isVideoTechnology(query)&&(toolDoc.test(text+' '+url)||(generation.test(text)&&technical.test(text+' '+url))))return false;
  // A search snippet may be useful even when a full page only returned a menu.
  const labels=body.match(navigation);
  if(labels&&!body.replace(navigation,'').replace(/[\s\p{P}\p{S}]/gu,''))return false;
  return !/^(?:请登录后查看|请完成验证|安全验证|访问受限|access denied|just a moment\b|captcha\b)/iu.test(body);
}
