// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MarkdownDelegateProvider } from '../src/client/index.ts'
import { MarkdownText } from './markdown-test-components.tsx'

afterEach(cleanup)

it('uses only resolved actions for settled paths and hostless file links', () => {
  const openFile = vi.fn()
  const activate = vi.fn()
  const resolve = vi.fn((path: string) => path === '/工作/a b.mp4' ? activate : undefined)
  const text = '[video](file:///%E5%B7%A5%E4%BD%9C/a%20b.mp4) [other](./private) [remote](file://example.com/data) [malformed](file:///%ZZ)'
  const show = (streaming: boolean, restrict: boolean) => (
    <MarkdownDelegateProvider openFile={openFile} resolveFileAction={restrict ? resolve : undefined}>
      <MarkdownText text={text} streaming={streaming} />
    </MarkdownDelegateProvider>
  )
  const view = render(show(true, true))
  expect(resolve).not.toHaveBeenCalled()
  view.rerender(show(false, true))
  expect(view.getAllByRole('button')).toHaveLength(1)
  expect(resolve).toHaveBeenCalledWith('./private')
  expect(new Set(resolve.mock.calls.map(([path]) => path))).toEqual(new Set(['/工作/a b.mp4', './private']))
  expect(view.container.querySelector('a')).toBeNull()
  fireEvent.click(view.getByRole('button', { name: 'video' }))
  expect(activate).toHaveBeenCalledOnce()
  expect(openFile).not.toHaveBeenCalled()
  view.rerender(show(false, false))
  expect(view.queryByRole('button', { name: 'video' })).toBeNull()
  expect(view.getByRole('button', { name: 'other' })).toBeDefined()
})
