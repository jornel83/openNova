// A negated layout can mention a count of outputs (“不要把两张图拼成一张”).
// Resolve it before both history lookup and candidate framing.
const layout=/(?:拼图|拼贴|拼版|拼接图|拼(?:接|合)?成一张(?:图片?|照片)?|分屏|分割画面|分栏|分格|多格|[二两三四五六七八九十2-9]宫?格|宫格|[双三四多]联(?:画|图)|左右对照|左右对比|上下对照|并排展示|collage|split[- ]screen|triptych|diptych)/iu;
const negative=/(?:不要|不做|不采用|无需|禁止|避免|拒绝|不能|不用|不是|(?<![分特景级识])别|无|非|不|no |without )\s*/iu;
const subjects=/(?:[把将]\s*)?(?:(?:它们?|这些|那些|这|那|所有|各)\s*)?(?:[两二三四五六七八九十几多\d]+\s*[张幅个]\s*)?(?:(?:图片?|图像|照片|人像|画面|候选图|作品)\s*)?/u;
const directive=/(?:(?:有|使用|出现|制作|做成|做|采用|生成|画成|呈现|任何|拼成|拼接成|合成)\s*)?/u;
const noLayout=new RegExp(negative.source+subjects.source+directive.source+layout.source+'(?:[、和或及与\\s]*'+layout.source+')*','giu');

export const withoutNegativeLayout=text=>text.replace(noLayout,'');
export const wantsLayout=text=>layout.test(withoutNegativeLayout(text));
