import {git} from './workspace.mjs';

const boardStyle='services/bot/web/team-board.css';
const testFile=/^services\/bot\/tests\/[\w.-]+\.test\.mjs$/;

// Read only immutable versions from the displayed diff. Never serve files from
// the live worktree or run a candidate's scripts, bundler or dependencies.
export async function featurePreview(diff){
  if(!diff.files.includes(boardStyle)||diff.files.some(file=>file!==boardStyle&&!testFile.test(file)))return null;
  const read=async revision=>{
    if(!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(revision))throw Error('invalid_preview_revision');
    const options={timeout:3000,maxBuffer:128*1024,encoding:'buffer'};
    const entry=await git(diff.workspace.path,['ls-tree',revision,'--',boardStyle],options);
    const blob=/^100(?:644|755) blob ([\da-f]+)\t/.exec(entry.toString());
    if(!blob)throw Error('missing_preview_stylesheet');
    const bytes=await git(diff.workspace.path,['cat-file','blob',blob[1]],options);
    if(bytes.includes(0))throw Error('binary_preview_stylesheet');
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  };
  try{
    const [before,after]=await Promise.all([read(diff.base),read(diff.tree)]);
    return {kind:'team-board',before,after};
  }catch{
    // Losing a preview must not prevent inspecting the patch or its revision.
    return null;
  }
}
