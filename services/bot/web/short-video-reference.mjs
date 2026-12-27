// Separate a sharing link from an idea before it can become a title or search query.
// Keep it byte-for-byte intact for the verified reader. Never expand a short URL here.
const address=/https?:\/\/[^\s<>"'，。；！？）】]+/giu;
// Rich-text shares may include a Markdown destination with escaped ampersands.
const markdown=/\[([^\]\n\r]*)\]\((https?:\/\/(?:\\[&()]|[^\s<>"'\\()])+)\)/iu;
export function linkedIdea(value){
  const match=markdown.exec(value);
  const raw=match?match[2].replace(/\\([&()])/gu,'$1'):value.match(address)?.[0]?.replace(/[),.;!]+$/u,'');
  if(!raw||raw.length>2048)return;
  let ref;
  try{ref=new URL(raw);}catch{return;}
  if(ref.username||ref.password)return;
  const topic=match?value.replace(match[0],()=>ideaTitle(match[1])):value.replace(raw,'');
  return {url:raw,host:ref.hostname,topic:topic.trim()};
}
export function ideaTitle(value){
  return value.replace(address,' ').replace(/\s+/gu,' ').trim();
}
