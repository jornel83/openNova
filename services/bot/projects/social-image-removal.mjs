// The saved description indicates intended placement, not measured pixels.
// Extract only category flags and fixed location words. Never replay title copy.
function description(value){
  return typeof value==='string'?value.slice(0,4096)
    .replace(/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|‘[^’]*’|"[^"\n]*"|'[^'\n]*'/gu,'「」')
    .replace(/\s+/gu,''):'';
}
const area=/(?:[左右][上下][角方]?|[左右]侧|正?中央|中心|中间|中部|上半部|下半部|顶部|底部|上部|下部|上方|下方)/u;
const surface=/(?:天空|云层|海面|水面|墙面|纸面|幕布|草地|雪地|沙滩)/u;
const locator=new RegExp(area.source+'|'+surface.source,'gu');
const caption=/(?:标题|题字|文字|字幕|文案|字样|大字|小字|手写字|写上?「」)/u;
const writing=/(?:写着|写有|写上|题写|书写|排印|叠加|添加|绘有|印有|排版|标有)/u;
const ambiguous=/不|勿|禁止|避免|没有|无[字文需]|留白|预留|可选|适合|安全区|保留|原样|去掉|删|移除|擦除|招牌|路牌|门牌|牌匾|包装|瓶身|杯身|标签|书页|手中|实物/u;
const multiple=/第[\d一二两三四]+[张幅]|图\d|分别|依次/u;

// A writing clause can directly locate its caption, or immediately follow an
// explicit backdrop in the same sentence. Nearby scenery alone isn't evidence.
function placements(text){
  const result=new Set();
  if(multiple.test(text))return result;
  for(const sentence of text.split(/[。；;！？]/u)){
    const clauses=sentence.split(/[，,]/u);
    for(const [i,clause] of clauses.entries()){
      if(!caption.test(clause)||ambiguous.test(clause))continue;
      const before=clause.split(caption,1)[0];
      const after=clause.match(/(?:标题|题字|文字|字幕|文案|字样|大字|小字)(?:「」)?(?:位于|放在|放置在|置于|在|排在|写在|居于)([^「」:：]{1,14})/u);
      const location=after?.[1]??before;
      let words=[...location.matchAll(locator)];
      if(!words.length&&writing.test(clause)){
        const previous=clauses[i-1]??'';
        if(!ambiguous.test(previous)&&!caption.test(previous)&&/(?:为底|作底|为背景|作背景|为底色|为衬底)$/u.test(previous))words=[...previous.matchAll(locator)];
      }else if(words.length&&!after){
        const last=words.at(-1);
        const gap=before.slice(last.index+last[0].length);
        if(!writing.test(gap)&&!/^(?:的|处|区域|上|中|有|为|一行|大号|醒目|手写体?|书法|大|小|主|副|[米黑白金红蓝灰]色?){0,8}$/u.test(gap))continue;
      }
      if(!words.length||words.length>2)continue;
      if(words.length===2&&area.test(words[0][0])===area.test(words[1][0]))continue;
      result.add(words.map(m=>m[0]).join(''));
    }
  }
  return result;
}

export function removalSource(rounds,file){
  if(!file?.id?.startsWith('file-')||!file.sha256)return;
  for(const round of rounds){
    const candidate=round.candidates.find(c=>c.status==='ready'&&c.file?.id===file.id&&c.file.sha256===file.sha256);
    if(!candidate)continue;
    const brief=description(round.prompt),actual=description(candidate.prompt);
    const shared=multiple.test(brief)?'':brief;
    const landscapeWords=/风景|风光|山水|山景|海景|自然景观|landscape/iu;
    const portraitWords=/人像|肖像|人物写真|portrait/iu;
    const context=landscapeWords.test(shared)||portraitWords.test(shared)?shared:actual;
    const landscape=landscapeWords.test(context);
    const cover=/封面|海报|cover|poster/iu.test(shared+actual)||round.scene===2;
    const portrait=portraitWords.test(context)||(!landscape&&!cover&&round.scene===0&&round.intent!=='edit');
    // Legacy "none" candidates can have positive typesetting details followed
    // by a generic no-text suffix. Do not copy stale positions from prior edits.
    const positions=new Set();
    if(round.textMode==='add'||round.intent!=='edit'&&!['remove','preserve'].includes(round.textMode)){
      for(const value of [actual,shared])for(const pos of placements(value))positions.add(pos);
    }
    const position=positions.size===1?[...positions][0]:undefined;
    return {landscape,portrait,cover,position,handwritten:!!position&&/手写/u.test(actual)};
  }
}

export function eraseOverlays({landscape,portrait,cover,position,handwritten}={}){
  const where=landscape&&!portrait?'风景画面中':'';
  const material=position?.match(surface)?.[0];
  const label=(handwritten?'手写':'')+(cover?'标题':'文字');
  const focus=position?'，重点清除'+position+'的'+label+'及其':cover?'，包括标题的':'的';
  const target='擦除'+where+'所有叠加文字'+focus+'笔画、描边和残影。';
  const fill=portrait?'被遮挡的细节':material?'连续的'+material+'背景':'干净背景';
  const repair='只在文字遮挡处延续周围的色彩、光影与纹理，重建'+fill+'。';
  return target+repair+(portrait?'人物五官、神态、姿势、服饰及':'')+'其余画面与构图保持不变。';
}
