import React from 'react';
import { MarkdownDelegateProvider } from '@deepseek-ai/dsh-client-ui-primitives';
import { MarkdownView } from './workbench-markdown.jsx';

export function DeliveryMarkdown({ text, item, onOpen }) {
  // The host matched these paths against this report's verified file versions.
  // Opening uses the same delivery reference and project checks as the file card.
  function resolveFileAction(path) {
    const link = item?.fileLinks?.find(candidate => candidate.path === path);
    if (link && onOpen) return () => onOpen({ id: link.id, version: link.version });
  }
  return (
    <MarkdownDelegateProvider resolveFileAction={resolveFileAction}>
      <MarkdownView text={text} />
    </MarkdownDelegateProvider>
  );
}
