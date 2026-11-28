import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import * as act from '../actions'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { DraftBar } from './RecipeBar'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const offered = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const model = (id: string, backend: string) => ({ id, name: id, backend, tiers: ['high'], capabilities: ['text-to-image'] })

/** The active backend `local` before it has reported, which offers nothing yet. */
const starting = {
  id: 'local',
  name: '本地',
  ready: false,
  capabilities: [],
  ...offered,
  models: [],
  backends: [{ id: 'local', name: '本地', plugin: 'p', ready: false, offers: offered }],
  settings: [],
  credentials: [],
  starting: true,
} as unknown as BackendInfo

/** `local` once it has reported: ready with `sketch` when `ready`, beside a platform whose key is missing. */
const reported = (ready: boolean) =>
  ({
    ...starting,
    starting: undefined,
    ready,
    models: [...(ready ? [model('sketch', 'local')] : []), model('cloud-a', 'cloud')],
    backends: [
      { id: 'local', name: '本地', plugin: 'p', ready, offers: offered },
      { id: 'cloud', name: '云端', plugin: 'q', ready: true, missing: 'API 密钥', offers: offered },
    ],
  }) as unknown as BackendInfo

/** A first run's page: no model saved as the default yet, as none was offered when the settings were made. */
function firstRun() {
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    backend: starting,
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
    preferences: { depthView: true },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/** A new picture's bar, opened as the page opens one, from `recipe` if given; `seen` holds its draft as it is now. */
function drafting(store: Store, recipe?: act.Draft['recipe']) {
  const seen = { draft: null as act.Draft | null, change: (_: (d: act.Draft) => act.Draft) => undefined as void }
  const none = () => undefined
  const Drafting = () => {
    const [draft, setDraft] = useState<act.Draft>(() => ({ at: { x: 0, y: 0 }, recipe: recipe ?? act.newRecipe(store), inputs: [] }))
    seen.draft = draft
    seen.change = setDraft
    return <DraftBar store={store} draft={draft} change={setDraft} create={none} cancel={none} />
  }
  return { page: mount(<Drafting />), seen }
}

it('a new picture opened while the backend is starting gets a model that can run once the backend reports', async () => {
  const store = firstRun()
  const { page, seen } = drafting(store)
  expect(seen.draft?.recipe.model).toBe('')
  await page.settle(() => store.set({ backend: reported(true) }))
  expect(seen.draft?.recipe).toMatchObject({ model: 'sketch', tier: 'high' })
  expect(page.said()).toContain('生成')
})

it('a new picture keeps the model the person picked while the backend was starting', async () => {
  const store = firstRun()
  const { page, seen } = drafting(store)
  await page.settle(() => seen.change((d) => ({ ...d, recipe: { ...d.recipe, model: 'cloud-a' } })))
  await page.settle(() => store.set({ backend: reported(true) }))
  expect(seen.draft?.recipe.model).toBe('cloud-a')
})

it('a new picture keeps a model its recipe names by a ref, as one dragged from the 模型库 that nothing here runs', async () => {
  const store = firstRun()
  store.set({ backend: reported(true) })
  const named = { ...act.newRecipe(store), model: 'sdxl-base', refs: [{ kind: 'model' as const, name: 'sdxl-base' }] }
  const { page, seen } = drafting(store, named)
  await page.settle()
  expect(seen.draft?.recipe.model).toBe('sdxl-base')
})

it.each([
  ['not while the backend is starting', starting, false],
  ['once the backend has reported that none can run', reported(false), true],
])('a new picture says there is no model that can run %s', async (_, backend, said) => {
  const store = firstRun()
  const { page } = drafting(store)
  await page.settle(() => store.set({ backend }))
  expect(page.text().includes('还没有可用的模型')).toBe(said)
  expect(page.said().includes('还没有可用的模型')).toBe(said)
})
