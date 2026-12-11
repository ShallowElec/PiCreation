import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { View } from '../canvas/view'
import { mount } from '../fakeDom'
import { gateway } from '../gateway'
import { Store } from '../store'
import { Stage } from './Stage'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. The stage reads
// its own transform while it slides.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('getComputedStyle', () => ({ transform: 'none', scrollMarginTop: '0px' }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// The sky builds its stars in pixels of a canvas, which the fake DOM has none of: here it is a sky that draws nothing.
vi.mock('@picreation/starry', async (actual) => ({
  ...(await actual<object>()),
  StarField: class {
    view() {}
    set() {}
    pause() {}
    resume() {}
    destroy() {}
  },
}))

it('showing the 模型库’s 发现 keeps it as the tab to open at, saved once', async () => {
  vi.spyOn(api, 'siteRules').mockResolvedValue([])
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const store = new Store(
    {
      runs: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      models: { models: [], folders: [], found: [] },
      downloads: { downloads: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      preferences: { modelsTab: 'models' },
      principal: { scopes: ['view', 'own', 'admin'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'models', section: 'sites' } })
  const page = mount(
    <Stage store={store} view={new View()}>
      {null}
    </Stage>,
  )
  await page.settle()
  await page.click('发现')
  expect(save.mock.calls).toEqual([[expect.objectContaining({ modelsTab: 'sites' })]])
})

it('a member on a server finds 外部 Agent in 设置’s list, which opens to their tokens and 创建访问令牌', async () => {
  vi.spyOn(gateway, 'agentTokens.list').mockResolvedValue([
    { id: 't1', account: 'b'.repeat(16), name: '我的 Cursor', scopes: ['view'], createdAt: 1, expiresAt: null },
  ])
  const store = new Store(
    {
      runs: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0' },
      preferences: defaultPreferences('1.0.0'),
      settings: defaultSettings([]),
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      principal: { scopes: [...ROLES.member] },
      server: { name: '机房', role: 'member' },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'settings', section: 'keys' } })
  const page = mount(
    <Stage store={store} view={new View()}>
      {null}
    </Stage>,
  )
  await page.settle()
  await page.click('外部 Agent')
  expect(page.text()).toContain('我的 Cursor')
  expect(page.said()).toContain('创建访问令牌')
})
