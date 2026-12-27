/** One complete view per raster. A quote can be literal lettering, even “拼图” or “特写”. */
const literals=/(「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"\n]*"|'[^'\n]*'|《[^》]*》|(?:第[一二两三四五六七八九十\d]+组的?)?@?图\s*\d+|半身裙|全身盔甲|半身甲|全身心)/gu;
const layout=/(?:拼图|拼贴|拼版|拼接图|拼(?:接|合)?成一张|分屏|分割画面|分栏|分格|多格|[二两三四五六七八九十2-9]宫?格|宫格|[双三四多]联(?:画|图)|左右对照|左右对比|上下对照|并排展示|collage|split[- ]screen|triptych|diptych)/iu;
const negative=/(?:不要|不做|不采用|无需|禁止|避免|拒绝|不能|不用|不是|(?<![分特景级识])别|无|非|不|no |without )\s*(?:[把将](?:图片|人像|画面|照片|图像|它))?(?:有|使用|出现|制作|做成|做|采用|拼成|生成|画成|呈现|任何)?\s*/iu;
const noLayout=new RegExp(negative.source+layout.source+'(?:[、和或及与\\s]*'+layout.source+')*','giu');
const portrait=/人像|写真|肖像|男女主角|(?:国风|古装|长发)女子|半身照|portrait/iu;
const sizes=/(?:侧颜|侧脸|面部|脸部|眼部|局部|人物)?(?:大特写|特写|中近景|中远景|近景|中景|远景|全景)(?!是|为|有|由|可见|处|中|的山)|(?:上?半身|全身)(?:人像|写真|像|照|构图|景别)?(?!穿|着|披|湿)|胸像|环境人像|close[- ]up|medium shot|wide shot|full[- ]length/giu;
const excluded=new RegExp(negative.source+'('+sizes.source+')','giu');
// A set of requested outputs is distinct from a set of objects in the scene.
const group=/(?<!第)请?(?:帮我|给我)?(?:画|制作|做|创作|绘制|拍摄|拍|生成|输出|给出|出)?(?:一组|一套|[二两三四五六七八九十2-9](?:幅|张|款|个版本|个候选))(?=(?:国风|古风|古典|古装|汉服|中式|东方|写实|水墨|清新|日系|复古|唯美|创意|旅行|产品|人物|女性|女子|女孩|男子|男孩|环境|个人|同风格|不同风格|不同景别|高清|精美|的|\s)*(?:人像|写真|肖像|照片|图片|插画|封面|海报|头像|图像|作品|构图|旅拍|组图|风景|长发女子)|[，。]|$)/gu;
const label=/(?:第?[一二三四两1234]张|第[一二三四1234]幅|候选[一二三四1234AB])(?:图|照片)?(?:是|为|用|采用)?[：:\s]*$/u;
const multi=/(?:多种?|不同|多个|[两三四234][种个])(?:拍摄)?(?:景别|角度|视角|构图|镜头)(?:展示|交替|切换|轮换|变化)?|分镜展示|系列组图|组合照|组照|套图|组图|多图排版|多张照片|各一张/gu;
const variants=/(?:交替|轮流|依次|分别|同时)(?:使用|采用|表现|呈现|展现|拍摄|安排|展示|显示|描绘|选择|切换|搭配|构图|变化|制作|是|为)?(?:的)?\s*(?:[：:]|(?=[，,。；;]|$))\s*/gu;

function isolate(value,chosen){
  let used=false;
  const pieces=value.split(literals).map((piece,n)=>{
    if(n%2)return piece;
    const clean=piece.replace(noLayout,'').replace(excluded,'').replace(group,'').replace(multi,'');
    let start=0,result='';
    for(const match of clean.matchAll(sizes)){
      let prefix=clean.slice(start,match.index);
      start=match.index+match[0].length;
      // Only strip labels adjoining a framing term. Preserve the preceding subject and lighting.
      prefix=prefix.replace(variants,'').replace(label,'');
      if(!used)prefix=prefix.replace(/(?:构图包括|景别包括)[：:]?$/u,'');
      if(used||!chosen)prefix=prefix.replace(/[、和与或及\/\s+]+$/u,'');
      result+=prefix;
      if(!used)result+=chosen;
      used=true;
    }
    const tail=clean.slice(start);
    return (result+(used?tail.replace(variants,''):tail)).replace(/([，,、。；;])[，,、。；;]+/gu,'$1');
  });
  const body=pieces.join('').replace(/^[，,、。；;\s]+|[，,、；;\s]+$/gu,'');
  return {body,used};
}

export function compositionFor({text,visual,index=0,count=1,scene,camera=0}){
  const user=text.replace(literals,'').replace(noLayout,'');
  // Opt into a multi-panel design only on explicit user instruction.
  if(layout.test(user))return text.trim();
  const source=visual?.trim()||text.trim();
  const suggestion=source.replace(literals,'').replace(noLayout,'');
  // A list of poses or a moving camera cannot be projected by swapping lens labels.
  const sequence=/交替呈现(?:人物)?(?:侧脸|正面|背影)[、和与]|从[^，。]{1,12}到[^，。]{1,12}再到/u;
  const body=layout.test(suggestion)||sequence.test(suggestion)?text.trim():source;
  const requested=[...new Set(user.replace(excluded,'').match(sizes)??[])];
  const avoid=[...user.matchAll(excluded)].map(m=>m[1]);
  const allowed=size=>!avoid.some(item=>item.includes(size)||size.includes(item));
  const proposed=[...new Set(body.replace(literals,'').replace(excluded,'').match(sizes)??[])].filter(allowed);
  let options=requested.length?requested:proposed;
  if(!requested.length&&proposed.length<2&&count>1&&(scene===0||portrait.test(user))){
    options=['近景','半身','环境人像'].filter(allowed);
  }
  // The host appends the fixed portrait, macro or landscape lens independently.
  const chosen=options.length&&![1,2,3].includes(camera)?options[index%options.length]:'';
  const {body:single,used}=isolate(body,chosen);
  const extra=chosen&&!used?chosen+'，':'';
  return single+(single&&!/[。！？]$/u.test(single)?'。':'')+extra+'单幅完整画面。';
}
