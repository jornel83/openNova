// Match only the supplied metadata. A repeated keyword counts once, even across turns.
const words=new Intl.Segmenter('zh',{granularity:'word'});
const common=new Set((
  'opennova open nova git ui api js ts jsx tsx mjs the for with and from only this that into user task feature change update add test code page file new '+
  '开发 自主 自我 任务 功能 需求 项目 工作 工程 代码 源码 文件 前端 页面 组件 按钮 界面 用户 现有 已有 进行 当前 本次 一个 '+
  '修改 优化 实现 支持 调整 增加 新增 修复 更新 完成 同时 场景 适用 需要 保留 不要 测试 验证 验收 回归 执行 交付'
).split(' '));
const aliases=[
  [/凭据|密钥|秘钥|访问令牌|\b(?:credentials?|api\s*keys?|access\s*tokens?|secrets?)\b/g,'credential'],
  [/代码(?:变更|改动|差异|交付)|(?:变更|改动|修改)(?:汇总|摘要)|增删行|(?:审阅|文件)差异|\b(?:code changes?|diffs?)\b/g,'diff'],
  [/(?:共享|公共|独立|拆分|抽离)\p{Script=Han}{0,6}样式|样式(?:表|拆分|隔离|.{0,10}冲突)|\b(?:s?css|stylesheets?)\b/gu,'stylesheet'],
  [/聊天|会话|对话|消息|\bchats?\b/g,'conversation'],[/补丁|\bpatches\b/g,'patch'],
  [/设置|配置/g,'settings'],[/保存/g,'save'],[/卡片|\bcards\b/g,'card'],
  [/看板|\bkanban\b/g,'board'],[/筛选|过滤/g,'filter'],[/排序/g,'sort'],[/截止日期|到期日|\bdue date\b/g,'deadline'],
];
const weights=new Map([['credential',3],['diff',3],['stylesheet',3],['save',0.5]]);

function terms(text){
  const result=new Map();
  for(const file of text.toLowerCase().match(/\b[a-z][\w-]{0,160}\.(?:[cm]?[jt]sx?|vue|s?css|html|json|swift)\b/g)??[])result.set(file,5);
  text=text.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().replace(/[-_.]+/g,' ');
  for(const [pattern,term] of aliases)text=text.replace(pattern,' '+term+' ');
  for(const {segment,isWordLike} of words.segment(text)){
    if(isWordLike&&segment.length>=2&&!common.has(segment)&&/[a-z\p{Script=Han}]/u.test(segment))
      result.set(segment,weights.get(segment)??1);
  }
  return result;
}

/** A file or specific concept is sufficient. Ordinary topic words need a second signal. */
export function matchDevelopmentExperience(query,candidates,limit=3,eligible=()=>true){
  const cap=Math.min(3,Math.max(0,Math.trunc(limit)));
  if(!cap)return [];
  const wanted=terms(query),ranked=[];
  if(!wanted.size)return [];
  for(const candidate of candidates){
    const {name,description,topics}=candidate;
    let score=candidate.files?.some(file=>wanted.has(file))?5:0;
    for(const term of terms([name,description,topics].join(' ')).keys())score+=wanted.get(term)??0;
    if(score>=2)ranked.push({candidate,score});
  }
  // Preserve the caller's order on ties and keep the best entry for each skill.
  const unique=new Map();
  for(const {candidate} of ranked.sort((a,b)=>b.score-a.score)){
    if(!unique.has(candidate.name)&&eligible(candidate))unique.set(candidate.name,candidate);
    if(unique.size===cap)break;
  }
  return [...unique.values()];
}
