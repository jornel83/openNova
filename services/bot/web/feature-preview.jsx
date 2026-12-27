import React, {createContext, useContext, useLayoutEffect, useRef, useState} from 'react';
import {createBoardView} from './team-board-view.mjs';

// The workbench injects the installed component. The task panel never imports
// candidate JSX or needs access to the employee and project stores.
export const BoardPreviewContext = createContext(null);
const members = [
  {id:'nova', name:'Nova', chief:true, avatarIndex:0},
  {id:'art', name:'小艺', role:'内容策划', avatarIndex:1},
];
const items = [
  {id:'a', title:'审核本周内容计划', ownerId:'nova', status:'进行中', priority:'P0', due:'2026-12-24'},
  {id:'b', title:'整理读者高频问题', ownerId:'art', status:'新建', priority:'P1', due:'2026-12-25'},
  {id:'c', title:'确认下期选题', ownerId:'nova', status:'暂停', priority:'P2', due:'2026-12-25'},
].map(item => ({...item, projectId:'sample', start:'2026-12-22'}));
const sampleBoard = {value:{revision:1}, members, items};
const sampleCatalog = {value:{projects:[{id:'sample', name:'本周内容策划', status:'active'}]}};

function snapshot(markup, css) {
  // Copy just the installed theme, reset and shared button styles. Including
  // the entire built stylesheet would keep board rules removed by the patch.
  const sheet = document.querySelector('link[href$="/assets/workbench.css"]')?.sheet;
  const common = Array.from(sheet?.cssRules || [])
    .filter(rule => rule.selectorText === '*' || /^(?::root|html|body|button|svg|\.wb-(?:icon-btn|btn-primary|btn-secondary))\b/.test(rule.selectorText))
    .map(rule => rule.cssText).join('\n');
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  // Escape the HTML raw-text terminator even inside CSS comments and strings.
  const styles = (common + '\n' + css).replaceAll('<', '\\3c ');
  return `<!doctype html><html lang="zh-CN" data-theme="${theme}"><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <style>${styles}</style>
    <style>body{display:flex;margin:0;height:100vh;background:var(--canvas-bg)}button,select{pointer-events:none}</style>
    </head><body>${markup}</body></html>`;
}

function BoardComparison({Board, preview, close}) {
  const dialog = useRef(null), sample = useRef(null);
  const [after, setAfter] = useState(true);
  const [groupBy, setGroupBy] = useState('ownerId');
  const [page, setPage] = useState('');
  useLayoutEffect(() => { dialog.current.showModal(); }, []);
  useLayoutEffect(() => {
    setPage(snapshot(sample.current.innerHTML, after ? preview.after : preview.before));
  }, [after, groupBy, preview]);
  return <dialog ref={dialog} className="feature-preview" aria-label="团队看板样式预览" onClose={close}>
    <header>
      <div><strong>团队看板 · 样式预览</strong><p>使用示例数据，仅展示布局和样式。</p></div>
      <button type="button" className="wb-btn-secondary" onClick={() => dialog.current.close()}>关闭</button>
    </header>
    <div className="feature-preview-tools">
      <div role="group" aria-label="版本对比">
        <button type="button" className="wb-btn-secondary" aria-pressed={!after} onClick={() => setAfter(false)}>修改前</button>
        <button type="button" className="wb-btn-secondary" aria-pressed={after} onClick={() => setAfter(true)}>修改后</button>
      </div>
      <select aria-label="预览分列方式" value={groupBy} onChange={event => setGroupBy(event.target.value)}>
        <option value="ownerId">按负责人</option>
        <option value="due">按截止日期</option>
      </select>
    </div>
    <div hidden inert ref={sample}><Board board={sampleBoard} catalog={sampleCatalog} view={{...createBoardView(),groupBy}} /></div>
    {page && <iframe sandbox="" title={after ? '修改后的看板' : '修改前的看板'} referrerPolicy="no-referrer" srcDoc={page} />}
  </dialog>;
}

export function FeaturePreview({diff}) {
  const Board = useContext(BoardPreviewContext);
  const [open, setOpen] = useState(false);
  if (!Board || diff.preview?.kind !== 'team-board') {
    return <p className="subtle">当前仅支持预览团队看板的纯样式改动。请查看文件差异了解本次修改。</p>;
  }
  return <>
    <button type="button" className="wb-btn-secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>预览团队看板</button>
    {open && <BoardComparison key={diff.revision} Board={Board} preview={diff.preview} close={() => setOpen(false)} />}
  </>;
}
