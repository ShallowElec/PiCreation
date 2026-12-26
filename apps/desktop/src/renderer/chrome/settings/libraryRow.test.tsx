import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { LibraryRow } from './libraryRow'

// The row's actions read the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it('says the time a download has left in hours and minutes, not seconds', () => {
  const item = {
    id: 'flux',
    kind: 'model' as const,
    name: 'FLUX.1 dev',
    state: 'downloading' as const,
    progress: { fraction: 0.2, bytesPerSecond: 4e6, etaSeconds: 5400 },
  }
  const text = renderToStaticMarkup(<LibraryRow item={item} backend="comfyui" />).replace(/<[^>]+>/g, '')
  expect(text).toContain('约 1 小时 30 分')
})

it.each<[string, { paused?: boolean }]>([
  ['下载中', {}],
  ['已暂停', { paused: true }],
])('says %s beside how far a download is', (word, held) => {
  const item = { id: 'sam', kind: 'model' as const, name: 'SAM', state: 'downloading' as const, progress: { fraction: 0.4 }, ...held }
  const text = renderToStaticMarkup(<LibraryRow item={item} backend="onnx" />).replace(/<[^>]+>/g, ' ')
  expect(text.match(/下载中|已暂停/g)).toEqual([word])
})

it('a paused model can resume without quoting the transfer’s old speed or time left', () => {
  const item = {
    id: 'model',
    kind: 'model' as const,
    name: '模型',
    state: 'downloading' as const,
    paused: true,
    progress: { fraction: 0.25, bytesPerSecond: 3e6, etaSeconds: 90 },
  }
  const text = renderToStaticMarkup(<LibraryRow item={item} backend="local" />).replace(/<[^>]+>/g, '')
  expect(text).toContain('继续')
  expect(text).not.toMatch(/速度|剩余/)
})

it('a failed transfer with no space cannot be retried until the missing disk space is available', () => {
  const item = { id: 'model', kind: 'model' as const, name: '模型', state: 'failed' as const, problem: '下载失败' }
  const html = renderToStaticMarkup(<LibraryRow item={item} backend="local" short={2e6} />)
  expect(html).toMatch(/aria-disabled="true"[^>]+aria-label="重试"[^>]+空间不足：还差 2 MB/)
})

it('says a file not downloaded yet is 未安装 in a state badge, as every other state is told', () => {
  const item = { id: 'sd15', kind: 'model' as const, name: 'SD 1.5', state: 'available' as const }
  const html = renderToStaticMarkup(<LibraryRow item={item} backend="sdcpp" />)
  expect(html).toMatch(/<span class="ui-chip ui-status[^"]*"[^>]*>.*?未安装<\/span>/)
})
