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
