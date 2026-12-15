import React from 'react';
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives';

const markdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' };

export function MarkdownView({ text, streaming }) {
  return (
    <div className={`wb-nova-prose jr-prose${streaming ? ' is-streaming' : ''}`}>
      <MarkdownText text={text} streaming={streaming} labels={markdownLabels} variant="compact" />
      {streaming && <span className="jr-cursor" aria-hidden="true" />}
    </div>
  );
}
