import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { Navigation } from '../canvas/navigation'
import { View } from '../canvas/view'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { ZoomCluster } from './ViewMenu'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it.each([
  ['zooms', 'zoom', '鼠标滚轮或双指捏合缩放'],
  ['pans', 'pan', '鼠标滚轮平移，Ctrl+滚轮或双指捏合缩放'],
])('the view menu says the mouse wheel %s where the setting says so', async (_, wheel, note) => {
  const store = new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: {}, edges: {} },
      runs: [],
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: { keys: {}, wheel },
      principal: { scopes: ['view'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const view = new View()
  const page = mount(<ZoomCluster store={store} view={view} navigation={new Navigation(view)} map={null} />)
  await page.click('缩放 100%')
  expect(page.text()).toContain(note)
})
