import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { intersects } from '@picreation/kernel/shared/layout'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { draftRect } from '../canvas/geometry'
import { Store, type State } from '../store'
import { Header } from './Header'
import { LibraryPanel } from './LibraryPanel'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const sea: FilmSource = { asset: `${'a'.repeat(64)}.png`, kind: 'image', name: '海面' }
vi.mock(import('../film/Library'), async (original) => ({
  ...(await original()),
  Library: ({ onUse }: { onUse(source: FilmSource): void }) => <button onClick={() => onUse(sea)}>使用</button>,
}))

/** The pages of a project with nothing on its canvas, open at 分镜, on which 使用 is pressed in 设定与素材, with `state`. */
async function used(state: Partial<State> = {}) {
  const session = {
    project: { name: '潮汐来信', dir: '/projects/tide' },
    document: { nodes: {}, edges: {} },
    rev: 0,
    history: {},
    runs: [],
    asks: [],
    questions: [],
    asks: [],
    backend: { models: [], backends: [] },
    plugins: { plugins: [] },
    downloads: { downloads: [] },
    contributions: { entries: [] },
    preferences: { keys: {}, budget: null },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'board', focusShot: 's3', ...state })
  const execute = vi
    .spyOn(api, 'execute')
    .mockReset()
    .mockResolvedValue({ ok: true, rev: 1, result: { id: 'added' } })
  const page = mount(
    <>
      <Header store={store} />
      <LibraryPanel store={store} />
    </>,
  )
  await page.click('设定与素材')
  await page.click('使用')
  return { store, page, execute }
}

it('使用 in 设定与素材 has the canvas show the card it adds, once the page holds it', async () => {
  const { store, page } = await used()
  const waits = store.state.showNode
  await page.settle(() => store.set({ rev: 1 }))
  expect(waits).toBeNull()
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'added' })
})

it('a card added from a previous visit does not pull a reopened board back to the canvas', async () => {
  const { store, page } = await used()
  await page.settle(() => {
    store.set({ workspace: 'script' })
    store.set({ workspace: 'board', rev: 1 })
  })
  expect(store.state).toMatchObject({ workspace: 'board', showNode: null, focusShot: 's3' })
})

it('使用 in 设定与素材 puts the card clear of a picture still being made', async () => {
  const offers = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, offers, '灯塔')
  const making = { at: { x: 160, y: 160 }, recipe, inputs: [] }
  const { execute } = await used({ making: [making] })
  const { position } = execute.mock.calls[0]![0].args as { position: { x: number; y: number } }
  expect(intersects({ ...position, w: 320, h: 320 }, draftRect(making))).toBe(false)
})
