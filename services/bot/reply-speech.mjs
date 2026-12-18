import {toSpeechText} from '../agent/speech-text.mjs';

// The last 40 characters remain undecided until the 600-character summary rule
// can be evaluated. Never split a surrogate pair at the shared cutoff.
const PREVIEW_LIMIT=560;
const preview=speech=>speech.slice(0,PREVIEW_LIMIT).replace(/[\uD800-\uDBFF]$/,'');

/** The same projection is used for live prefixes and the authoritative result. */
function normalizeSpeech(text) {
  return toSpeechText(text.replace(/```[\s\S]*?```/g,'').replace(/\[([^\]\n]*)\]\((?!https?:)[^\n)]*\)/g,'$1'));
}
export function replySpeechText(text) {
  const speech=normalizeSpeech(text);
  return speech.length>600?preview(speech)+'。完整结果已保留在文字界面。':speech;
}

/** Hold incomplete Markdown/URLs and speak only stable sentence or clause boundaries. */
function speechBoundary(text,safe) {
  for(let i=safe;i<text.length;i++){
    if(text.startsWith('```',i)){
      const end=text.indexOf('```',i+3);if(end<0)break;i=end+2;continue;
    }
    if(text[i]==='`'){
      const end=text.indexOf('`',i+1);if(end<0)break;i=end;continue;
    }
    if(text[i]==='['){
      const end=text.indexOf(']',i+1);if(end<0||end===text.length-1)break;
      i=end;
      if(text[i+1]==='('){
        let depth=1,j=i+2;for(;j<text.length&&depth;j++){if(text[j]==='(')depth++;else if(text[j]===')')depth--;}
        if(depth)break;i=j-1;
      }
      continue;
    }
    if(text.startsWith('https://',i)||text.startsWith('http://',i)){
      const end=text.slice(i).search(/[\s<>\[\]，。！？；、）"']/);if(end<0)break;i+=end-1;continue;
    }
    if(/[。！？；!?;\n]/.test(text[i]) || (text[i]==='.'&&/\s/.test(text[i+1]??'')) ||
      (i-safe>=80&&/[，,]/.test(text[i])))safe=i+1;
  }
  return safe;
}

export function replySpeechPrefix(text) {
  return preview(normalizeSpeech(text.slice(0,speechBoundary(text,0))));
}

/** One append-only answer. Resume scanning at the last closed clause so an
 * incomplete link, fence or URL is reconsidered with the next publication. */
export function createReplySpeechPrefix() {
  let safe=0,scanned=0,speech='',plain=true;
  return text=>{
    if(text.length===scanned||(plain&&safe>=PREVIEW_LIMIT))return speech;
    scanned=text.length;
    const end=speechBoundary(text,safe);
    if(end===safe)return speech;
    const tail=text.slice(safe,end);
    // Only concatenate literal prose. Formatting, whitespace and link removal
    // can depend on earlier lines, so normalize those with the shared rules.
    plain&&=!/[\s*_~`\[\]#>+-]|https?:\/\//.test(tail);
    speech=preview(plain?speech+tail:normalizeSpeech(text.slice(0,end)));
    safe=end;
    return speech;
  };
}
