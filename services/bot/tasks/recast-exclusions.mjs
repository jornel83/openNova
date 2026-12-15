// This is local edit state, not a negative prompt for the renderer.
const normalize = s => s.normalize('NFKC').toLowerCase().replace(/[\u200b-\u200d\ufeff]/g,'');
const words = s => s.replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const accessories=/^(?:accessories|配饰|饰品)$/u;
const jewelry=/^(?:accessories|jewell?ery|配饰|饰品|首饰)$/u;
const overlays=/^(?:(?:graphic |graphical |animated |digital |visual )?overlays?|图形叠加|叠加图形)$/u;
// Match a feature, never just "skin", "lines" or "marks": natural texture,
// wrinkles, skin tone, text and watermarks are independent constraints.
const markings=/(?:人工|皮肤|面部|脸部|脸上|白色)(?:的)?(?:标记|标注|划线)|标记线|标注线|标记图形|线条标记|白色(?:的)?(?:线条|弧线|网格)|\b(?:face|facial|skin) (?:mark(?:s|ings?)?|annotations?|graphics?|overlays?)\b|\b(?:marking lines?|white markings?|white (?:facial |face )?lines?)\b/iu;
const objects=[
  ['eyeglasses',/眼[镜鏡]|镜框|镜架|镜腿|\b(?:eye[ -]?)?glasses\b|\b(?:spectacles|eyewear|sunglasses)\b/iu,accessories],
  ['earrings',/耳环|耳饰|耳钉|\bearrings?\b/iu,jewelry],
  ['bandage',/绷带|绑带|纱布|\b(?:bandages?|gauze)\b/iu],
  ['necklace',/项链|\bnecklaces?\b/iu,jewelry],
  ['facial markings',markings,overlays],
  ['graphic overlays',/图形叠加|叠加图形|\b(?:graphic|graphical|animated) overlays?\b/iu,overlays],
  ['hat',/帽子|棒球帽|\b(?:hat|cap)s?\b/iu,accessories],
  ['scarf',/围巾|丝巾|\b(?:scarf|scarves)\b/iu,accessories],
  ['shirt',/衬[衣衫]|\bshirts?\b/iu],
  ['jacket',/外套|夹克|\bjackets?\b/iu],
];

// Use only nearby actions. A description of a reference, comparison with an
// earlier take, or a motion-only instruction cannot retract an exclusion.
const remove=/(?:去掉|去除|摘掉|取下|移除|删除|取消|避免|抹去|\b(?:remove|take off|delete|omit|avoid)\b)/iu;
const negated=/(?:不要|无需|不用|不必|不能|不再|不需要|不想|不可以|不可|切勿|禁止|严禁|别|勿|不|没有|没|无)(?:再|给|让|她|他|我|人物|脸上|的|全程|继续|重新|允许|出现|有|任何|也|直接|帮我|在){0,7}$|\b(?:do not|don['’]t|not|never|no|without|mustn['’]t|shouldn['’]t|can['’]t|avoid)(?: (?:any|the|her|his|their|eye|wearing|need to))?\s*$/iu;
const actions=/(?:去掉|去除|摘掉|取下|移除|删除|取消|避免|抹去|保留|恢复|增加|添加|加上|加回|加一下|加(?!快|速|强|深|亮|厚|大|重|密|粗)|画上|绘制|叠加|还原|允许|改为|换成|换上|穿上|佩戴|[戴带][着上]?|\b(?:remove|take off|delete|omit|avoid|keep|restore|add|include|draw|bring back|wear|put on|switch to)\b)/giu;
const reference=/(?:参考图|模[版板]|原片|样片|样例|上一版|原本|之前|原来|图[片中里\d]|\b(?:reference|example|template|previous|original)\b)/iu;
const request=/(?:请|帮我|要求|需要|想要|改为|换成|重新|加回|再次|也要|希望|\bplease)\s*$/iu;
const repeat=/(?:也|同样|照着|帮我|请)?(?:加一下|加上|加回|添加|保留|恢复|还原|叠加)(?:这些|它们?|这个|一样的|同款|一下|上去|吧|来)?$|\b(?:add|restore|keep) (?:them|it|these|this|those)(?: too| as well)?$/iu;
function direction(before,after=''){
  const action=[...before.matchAll(actions)].at(-1);
  if(action){
    const prefix=before.slice(0,action.index).trimEnd();
    const gap=before.slice(action.index+action[0].length).trim();
    if(gap.length<=28&&!/[但而也与或又及、别不没勿]|\b(?:and|but|instead|or|without|no|not|while)\b/iu.test(gap)){
      const removing=remove.test(action[0]);
      if(negated.test(prefix)){
        if(!removing)return true;
        // “没有去掉” describes a result. Only an instruction not to remove
        // an item is evidence that the user wants it to stay.
        if(/(?:不要|别|勿|禁止|do not|don['’]t|never)$/iu.test(prefix))return false;
        return;
      }
      // Do not confuse an observed outfit, or an action in the reference,
      // with a request. Ambiguous phrases leave the prior constraint intact.
      if(!request.test(prefix)&&(
        reference.test(prefix)||/(?:没|不|勿|别|禁止|无|\b(?:not|never|without|no)\b)/iu.test(prefix)||
        /^(?:佩戴|[戴带]着?|wear)$/iu.test(action[0])))return;
      return removing;
    }
  }
  if(negated.test(before)||/^(?:要)?(?:去掉|摘掉|移除|删除|不要加|不要保留|不能保留|不要[戴带]|不[戴带]|摘下)/u.test(after))return true;
  if(!reference.test(before)&&/^(?:要)?(?:保留|恢复|加回|加上|不要摘|不要去掉)/u.test(after))return false;
}
function changes(feedback,targets=objects) {
  const result=new Map(),text=normalize(feedback??'');
  // This draft belongs to one shot. Multiple named shots need explicit
  // disambiguation; never use another shot's positive request as a reversal.
  const mixedShots=new Set(text.match(/(?:s|shot\s*|镜头\s*)\d{1,4}(?!\d)/gu)).size>1;
  let preceding;
  for(const clause of text.split(/[，。！？,.!?;；\n]|但是?|而是|\bbut\b/u).map(s=>s.trim())){
    const mentioned=[];
    for(const [name,pattern] of targets){
      const match=pattern.exec(clause);
      if(!match)continue;
      const before=clause.slice(0,match.index).trimEnd(),after=clause.slice(match.index+match[0].length).trimStart();
      const removed=direction(before,after);
      if(removed===true||removed===false&&!mixedShots)result.set(name,removed);
      mentioned.push(name);
    }
    // "The reference has X, add it too." Resolve only an unambiguous,
    // affirmative observation, never a removal or a list of subjects.
    if(preceding&&!mentioned.length&&repeat.test(clause)&&direction(clause)===false)result.set(preceding,false);
    preceding=!mixedShots&&mentioned.length===1&&!result.has(mentioned[0])&&
      (reference.test(clause)||/有|\b(?:has|shows)\b/iu.test(clause))&&
      !/[不没无勿别]|\b(?:no|not|without|never)\b/iu.test(clause)?mentioned[0]:undefined;
  }
  return result;
}

// For uncommon exclusions a model can name an exact previous phrase. Require
// an affirmative user instruction for that same phrase, not just a model guess.
function explicitlyRequested(entry,feedback){
  const text=words(normalize(entry));
  if(!text)return false;
  const literal=text.replaceAll(' ','[\\s-]+');
  const pattern=new RegExp(/\p{Script=Han}/u.test(text)?literal:'\\b'+literal+'\\b','iu');
  return changes(feedback,[[entry,pattern]]).get(entry)===false;
}

// Retain unresolved constraints across edits, including when the model returns
// an empty list on a later turn. A specific reversal only affects that item.
export function mergeConstraints(previous=[],exclude=[],feedback='',release=[]){
  if(!Array.isArray(previous)||!Array.isArray(exclude)||exclude.length>32||
    !Array.isArray(release)||release.length>8||new Set(release).size!==release.length||
    [...previous,...exclude].some(word=>typeof word!=='string'||word.length>100||!words(normalize(word))))return [null];
  const edits=changes(feedback);
  const reversed=word=>objects.some(([name,pattern,group])=>edits.get(name)===false&&
    (pattern.test(word)||group?.test(words(normalize(word)))));
  if(release.some(word=>!feedback.trim()||!previous.includes(word)||!reversed(word)&&!explicitlyRequested(word,feedback)))return [null];
  const retained=[...previous,...exclude].filter(word=>!release.includes(word)&&!reversed(word));
  return [...new Set([...retained,...[...edits].filter(([,removed])=>removed).map(([name])=>name)])];
}

export function conflictsWithExclusions(prompt,exclude,feedback=''){
  if(typeof prompt!=='string'||!Array.isArray(exclude)||exclude.length>32)return true;
  const description=words(normalize(prompt)),compact=description.replaceAll(' ','');
  for(const entry of mergeConstraints([],exclude,feedback)){
    if(typeof entry!=='string'||entry.length>100)return true;
    const phrase=words(normalize(entry));
    if(!phrase)return true;
    if(/\p{Script=Han}/u.test(phrase)?compact.includes(phrase.replaceAll(' ','')):
      (' '+description+' ').includes(' '+phrase+' '))return true;
    for(const [name,pattern] of objects){
      if(name!==phrase&&!(pattern.test(phrase)&&!phrase.includes(' ')))continue;
      if(pattern.test(description)||name==='eyeglasses'&&/配饰|饰品|\baccessories\b/.test(description))return true;
    }
  }
  return false;
}
