import type { Session } from '@picreation/kernel/shared/api'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Header } from '../chrome/Header'
import { mount } from '../fakeDom'
import { Store } from '../store'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const sea: FilmSource = { asset: `${'a'.repeat(64)}.png`, kind: 'image', name: '海面' }
vi.mock(import('./Library'), async (original) => ({
  ...(await original()),
  Library: ({ onUse }: { onUse(source: FilmSource): void }) => <button onClick={() => onUse(sea)}>使用</button>,
}))

it('使用 in 设定与素材 has the canvas show the card it adds, once the page holds it', async () => {
  const session = {
    project: { name: '潮汐来信', dir: '/projects/tide' },
    document: { nodes: {}, edges: {} },
    rev: 0,
    history: {},
    runs: [],
    downloads: { downloads: [] },
    contributions: { entries: [] },
    preferences: { keys: {}, budget: null },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'board', focusShot: 's3' })
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'added' } })
  const page = mount(<Header store={store} />)
  await page.click('设定与素材')
  await page.click('使用')
  const waits = store.state.showNode
  await page.settle(() => store.set({ rev: 1 }))
  expect(waits).toBeNull()
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'added' })
})
