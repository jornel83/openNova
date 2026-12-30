// Progress is display-only. A recover action always needs a separate server grant.
export function imageDownload({imagePlan:plan,generation,status,phase}) {
  if (plan?.version!==1 || plan.provider!=='spark' || phase==='reviewing' ||
      !['running','pending','interrupted','unknown'].includes(status)) return null;
  const transfer=plan.download;
  if (!transfer && generation?.status!=='downloading') return null;
  const state=transfer?transfer.state:(plan.canRecover?'manual':'downloading');
  if (!['downloading','retrying','manual'].includes(state)) return null;
  const {attempt,downloadedBytes:done,totalBytes:total,bytesPerSecond:speed,reason}=transfer??{};
  const count=Number.isSafeInteger(attempt)&&attempt>0&&attempt<=3?attempt:0;
  const known=n=>Number.isSafeInteger(n)&&n>=0;
  const measured=known(done)&&(!known(total)||!total||done<=total);
  const progress=measured&&known(total)&&total>0;
  return {
    state,reason,
    label:state==='manual'?'下载暂停':state==='retrying'?'等待自动重试':'正在下载',
    retry:count?(state==='retrying'?'自动重试 ':'已自动重试 ')+count+'/3':'',
    done:measured?done:null,total:progress?total:null,
    speed:state==='downloading'&&known(speed)?speed:null,
  };
}

export function downloadBytes(n) {
  const units=['B','KB','MB','GB','TB'];
  let i=0;
  while (n>=1024&&i<units.length-1) { n/=1024; i++; }
  return Number(n.toFixed(1))+' '+units[i];
}
