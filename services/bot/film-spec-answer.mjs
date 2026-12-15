// The review form submits a fixed choice. Also accept the spelling used by
// existing users in that same form, without interpreting arbitrary free text.
export const filmNativeSpecAnswer='接受原生规格作为审阅试样';
export const isFilmNativeSpecAnswer=value=>typeof value==='string'&&
  /^接受原生规格作为审阅[试式]样[。！!]?$/.test(value.trim());

export function isFilmNativeSpecQuestion(question,shotId){
  if(typeof question!=='string'||typeof shotId!=='string'||!shotId)return false;
  const escaped=shotId.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const shot=escaped+'(?:-r[0-9]+)?(?![A-Za-z0-9_-])';
  if(!new RegExp('(?:^|[^A-Za-z0-9_-])'+shot,'u').test(question))return false;
  const start='(?:^|[，。；：、,.;:\\s（(]|是否|能否|可否)';
  const spec='(?:模型的?)?原生规格',sample='审阅(?:[试式]样|样片)';
  const select='接受'+spec+'(?:作为|用于)'+sample;
  const generate='(?:同意|确认|接受)(?:按|以|使用|采用)'+spec+'(?:生成|制作)\\s*(?:'+shot+'\\s*(?:的)?)?'+sample;
  return new RegExp(start+'(?:'+select+'|'+generate+')','u').test(question);
}
