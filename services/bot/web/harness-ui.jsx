// Harness 0.3 publishes a loader module for its own web shell. Bundle the React
// source in OpenNova so the workbench and Bot share one React and one delegate.
import {ReferenceChip, UserTextRun} from '../../../engine/harness/packages/client/ui-primitives/src/client/index.ts';
export * from '../../../engine/harness/packages/client/ui-primitives/src/client/index.ts';

// Adapt the Bot's legacy display projection to the 0.3 presentation components.
// Matches the pre-migration Harness user-text grammar. No model text is changed.
export function projectUserText(text, sessionLabels = [], slashNames = [], slashKind = 'skill', references) {
  const matches = [];
  for (const match of text.matchAll(/@\[([^\]\n]+)\]\(dsh-session:[^)\s]+\)/gu)) {
    matches.push({start: match.index, raw: match[0], appearance: 'session', label: match[1]});
  }
  for (const label of new Set(sessionLabels)) {
    const raw = '@' + label;
    for (let start = text.indexOf(raw); start >= 0; start = text.indexOf(raw, start + raw.length)) {
      matches.push({start, raw, appearance: 'session', label});
    }
  }
  for (const match of text.matchAll(/(^|\s)(\/[\w-]+(?=\s|$)|@"[^"\n]+"|@[^\s]+)/gu)) {
    const raw = match[2].replace(/[.,;:!?，。；：！？]+$/u, '');
    const start = match.index + match[1].length;
    if (raw.length < 2) continue;
    if (raw.startsWith('/')) {
      const name = raw.slice(1);
      if (slashNames.includes(name)) matches.push({start, raw, appearance: slashKind, label: raw,
        onActivate: references && slashKind === 'skill' ? () => references.openSkill(name) : undefined});
    } else {
      const path = raw.slice(1).replace(/^"|"$/gu, '');
      matches.push({start, raw, appearance: path.endsWith('/') ? 'folder' : 'file',
        label: path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path,
        onActivate: references ? () => references.openFile(path) : undefined});
    }
  }
  matches.sort((a,b) => a.start - b.start || Number(b.appearance === 'session') - Number(a.appearance === 'session')
    || b.raw.length - a.raw.length);
  const parts = [];
  let cursor = 0;
  for (const {start, raw, ...props} of matches) {
    if (start < cursor) continue;
    if (start > cursor) parts.push(<UserTextRun key={'text-' + cursor} text={text.slice(cursor, start)} />);
    parts.push(<ReferenceChip key={start} title={raw} {...props} />);
    cursor = start + raw.length;
  }
  if (cursor < text.length || !parts.length) parts.push(<UserTextRun key={'text-' + cursor} text={text.slice(cursor)} />);
  return parts;
}
