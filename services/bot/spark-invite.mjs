/** Shared by the workbench and host. An invitation cannot select a URL, path or port. */
const label='[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const host=label+'\\.'+label+'\\.ts\\.net';
const invite=new RegExp('^ON6\\.('+host+')\\.([0-9a-f]{32})\\.([0-9a-f]{64})$');
// Shared local UI/host contract. Never append consent metadata to the public activation request.
export const sparkBetaConsentVersion=1;
export const sparkPrivateHost=new RegExp('^https://'+host+':9443/?$','i');
export const sparkFunnelHost=new RegExp('^https://'+host+':8443$');

export function parseSparkInvite(value){
  if(typeof value!=='string'||value.length>256)return null;
  const match=invite.exec(value.trim());
  if(!match)return null;
  const [,hostname,instanceId,code]=match;
  return {hostname,endpoint:'https://'+hostname+':8443',instanceId,code};
}
