import type { Actor, NodeRecord } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { filmId } from '@picreation/kernel/shared/film'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { DownloadGroup } from '@picreation/kernel/shared/models'
import type { StoryShot } from '@picreation/kernel/shared/story'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { keepStart, Store } from '../../store'
import { storyOf } from '../../storyboard/fakeStory'
import { toast } from '../../toast'
import { AwaitedPicture } from './useAwaitedStart'

// The page in a browser, whose modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../../unsaved'), async (original) => (await import('../../fakeUnsaved')).forgetful(await original()))
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

const sketch = { id: 'sketch', name: 'sketch', backend: 'local', tiers: ['high'], capabilities: ['text-to-image'] }
/** It by its file, which the library has read by now. */
const hashed = { ...sketch, id: 'sha256:5c' }
const file = '/models/sketch.safetensors'

/** `local`, which runs `models` once the start asked for has come (`ready`). */
const backend = (ready: boolean, models: object[] = [sketch]) => {
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  return { ...offers, models, backends: [{ id: 'local', name: '本地', plugin: 'p', ready, offers }], runsOn: {} } as never
}

/** A window's own storage, which outlives its pages. */
function windowed() {
  const kept = new Map<string, string>()
  const setItem = (key: string, value: string) => void kept.set(key, value)
  return { getItem: (key: string) => kept.get(key) ?? null, setItem, removeItem: (key: string) => void kept.delete(key) }
}

/**
 * The page beside the canvas, with picture `a`, `of` a shot in `nodes` or of none, waiting on the start, or as the page
 * before it `kept` that; `rev` is how far its copy is.
 */
function waiting(recipe: object, { of = {}, nodes = {}, rev = 0, kept = windowed() } = {}) {
  const params = { name: '', recipe, results: [], current: 0, size: 280, steps: [], outputs: {}, ...of }
  const session = {
    document: { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }, ...nodes }, edges: {} },
    rev,
    runs: [],
    backend: backend(false),
    models: { models: [{ id: hashed.id, path: file, copies: [] }] },
    plugins: { plugins: [] },
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
    project: { dir: '/projects/sea' },
    principal: { kind: 'owner', scopes: ['view', 'edit', 'run'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  keepStart(store, kept)
  if (!store.state.awaitingStart) store.set({ awaitingStart: { ask: 1, call: 'taken', picture: 'a' } })
  return { store, page: mount(createElement(AwaitedPicture, { store })) }
}
const start = { model: '', tier: '', width: 1024, height: 1024, count: 1 }

it.each<[string, string, string[][]]>([
  ['is made once something can make it', '雾中灯塔', [['a']]],
  ['is left as it is with no words to make it from, for its card to ask for them', ' ', []],
])('while another page shows in place of the canvas, the picture waiting on a start %s', async (_, prompt, ran) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const { store, page } = waiting({ ...defaultRecipe(start, backend(false), prompt), model: 'sketch' })
  await page.settle()
  expect(run).not.toHaveBeenCalled()
  await page.settle(() => store.set({ backend: backend(true) }))
  await page.settle(() => store.set({ backend: backend(true) }))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual(ran)
})

it.each<[string, object, object]>([
  ['its model starts from', {}, { steps: 4, cfg: 1 }],
  ['somebody set, its model giving the rest', { steps: 12 }, { steps: 12, cfg: 1 }],
  ['somebody set, held to what its model takes', { steps: 60 }, { steps: 50, cfg: 1 }],
  ['its model starts from, not those of a model that is gone', { model: 'gone', steps: 9, cfg: 7 }, { steps: 4, cfg: 1 }],
])('the picture waiting on a start is made with the steps and CFG %s', async (_, own, expected) => {
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  execute.mockClear()
  const { store, page } = waiting({ ...defaultRecipe(start, backend(false), '雾中灯塔'), model: '', ...own }, { rev: 99 })
  await page.settle(() =>
    store.set({ backend: backend(true, [{ ...sketch, limits: { steps: { min: 1, max: 50 } }, samplingDefaults: { steps: 4, cfg: 1 } }]) }),
  )
  // Only what changes is sent.
  const { recipe } = execute.mock.calls[0]![0].args as { recipe: object }
  expect({ ...own, ...recipe }).toMatchObject({ model: 'sketch', ...expected })
})

it('asks for a choice before a newly installed model would automatically run a saved card in unreadable Chinese', async () => {
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  vi.mocked(toast).mockClear()
  const { store, page } = waiting({ ...defaultRecipe(start, backend(false), '雾中灯塔'), model: 'sketch' })
  await page.settle(() => store.set({ backend: backend(true, [{ ...sketch, promptLanguages: ['en'] }]) }))
  expect(run).not.toHaveBeenCalled()
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('sketch 看不懂中文提示词'))
  expect(store.state.awaitingStart).toBeNull()
})

const starter: DownloadGroup = { id: 'd', name: 'Sketch', starter: 'p/sketch', state: 'paused', bytes: 0, parts: [] }

it('a pending cancellation blocks automatic generation until that same transfer is restored', async () => {
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const { store, page } = waiting({ ...defaultRecipe(start, backend(false), '雾中灯塔'), model: 'sketch' })
  await page.settle(() =>
    store.set({
      awaitingStart: { ...store.state.awaitingStart!, plan: 'p/sketch' },
      downloads: { ...store.state.downloads, downloads: [{ ...starter, cancelPending: true }] },
      backend: backend(true),
    }),
  )
  expect(run).not.toHaveBeenCalled()
  await page.settle(() => store.set({ downloads: { ...store.state.downloads, downloads: [{ ...starter, state: 'running' }] } }))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['a']])
})

it.each([false, true])(
  'reopening a cancelled picture does not adopt a replacement download or change its model (copy: %s)',
  async (copy) => {
    const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
    const edit = vi.spyOn(api, 'execute').mockClear().mockResolvedValue({ ok: true, result: null, rev: 1 })
    const recipe = { ...defaultRecipe(start, backend(false), '雾中灯塔'), model: copy ? 'gone' : 'sketch' }
    const kept = windowed()
    const { store, page } = waiting(recipe, { kept })
    await page.settle(() =>
      store.set({
        awaitingStart: { ...store.state.awaitingStart!, plan: 'p/sketch', ...(copy && { keepModel: true as const }) },
        downloads: { ...store.state.downloads, downloads: [{ ...starter, state: 'cancelled' }] },
      }),
    )
    await page.settle(() => store.set({ downloads: { ...store.state.downloads, downloads: [] } }))
    page.show(null)
    const { store: reopened, page: back } = waiting(recipe, { kept })
    await back.settle(() =>
      reopened.set({
        downloads: { ...reopened.state.downloads, downloads: [{ ...starter, id: 'new', state: 'done' }] },
        backend: backend(true),
      }),
    )
    expect(reopened.state.awaitingStart).toMatchObject({ picture: 'a', cancellation: 'final' })
    expect(run).not.toHaveBeenCalled()
    expect(edit).not.toHaveBeenCalled()
  },
)

it('a start that something can run while the connection is lost is kept until that is back', async () => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const { store, page } = waiting({ ...defaultRecipe(start, backend(false), '雾中灯塔'), model: 'sketch' })
  await page.settle(() => store.set({ online: false }))
  await page.settle(() => store.set({ backend: backend(true) }))
  const meanwhile = run.mock.calls.length
  await page.settle(() => store.set({ online: true }))
  expect([meanwhile, run.mock.calls.map(([ids]) => ids)]).toEqual([0, [['a']]])
})

/** Picture `a` with `patch` in its recipe. */
const having = ({ state }: Store, patch: object): NodeRecord => {
  const a = state.doc.nodes['a']!
  return { ...a, params: { ...a.params, recipe: { ...(a.params['recipe'] as object), ...patch } } }
}
const sets = (store: Store, actor: Actor, patch: object) => {
  const changes = [{ table: 'nodes' as const, id: 'a', after: having(store, patch) }]
  store.update({ broadcast: { rev: 1, actor, command: 'image.setRecipe', changes }, history: {} })
}
/** The kernel starts again, its revisions from 0, with the picture making `count`, and the page has its session. */
async function restart(store: Store, count: number) {
  const document = { nodes: { a: having(store, { count }) }, edges: {} }
  vi.spyOn(api, 'session').mockResolvedValue({ ...store.state, runs: [], documentId: 'again', document, rev: 0 })
  store.set({ online: false })
  await store.reload()
  store.set({ online: true })
}

it.each<[string, (store: Store) => unknown, string[][], string[][]]>([
  ['is left as it is where someone else changed it', (store) => sets(store, 'user:other', { count: 4 }), [], [['参数刚有变化，未生成']]],
  ['is left as it is where it is another once the kernel is back', (store) => restart(store, 4), [], [['参数刚有变化，未生成']]],
  [
    'is left as it is where someone else changed it at a revision the person had made before the kernel started again',
    async (store) => {
      sets(store, 'user', { count: 2 })
      await restart(store, 2)
      sets(store, 'user:other', { count: 4 })
    },
    [],
    [['参数刚有变化，未生成']],
  ],
  ['is made as the person set it in another window', (store) => sets(store, 'user', { count: 4 }), [['a']], []],
  ['is made where the app names its model by its file, read by now', (store) => sets(store, 'system', { model: hashed.id }), [['a']], []],
])('the picture waiting on a start %s, though another page shows since', async (_, change, ran, says) => {
  vi.spyOn(api, 'agentState').mockResolvedValue(null as never)
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  vi.mocked(toast).mockClear()
  const { store, page } = waiting({ ...defaultRecipe(start, backend(false), '雾中灯塔'), model: 'sketch' })
  await act(async () => void (await change(store)))
  page.show(createElement(AwaitedPicture, { store, key: 'next' }))
  await page.settle(() => store.set({ backend: backend(true, [sketch, hashed]) }))
  expect([run.mock.calls.map(([ids]) => ids), vi.mocked(toast).mock.calls]).toEqual([ran, says])
})

it.each<[string, string, string[][], string[][]]>([
  ['is left as it is where someone else had that made anew', 'bob', [], [['参数刚有变化，未生成']]],
  ['is made with what the person had made of it anew', 'ann', [['a']], []],
])('on a server, the picture waiting on a start that another picture feeds %s', async (_, account, ran, says) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  vi.mocked(toast).mockClear()
  const recipe = { ...defaultRecipe(start, backend(false), '雾中灯塔'), model: 'sketch' }
  const shown = (hash: string) => ({
    results: [{ asset: `${hash.repeat(64)}.png`, width: 64, height: 64 }],
    startedBy: { account, name: account },
  })
  const { store, page } = waiting(recipe)
  const b = { ...store.state.doc.nodes['a']!, id: 'b' }
  const [before, after] = ['a', 'b'].map((hash) => ({ ...b, params: { ...b.params, ...shown(hash) } }))
  const edges = { e: { id: 'e', from: { node: 'b', port: 'out' }, to: { node: 'a', port: 'init' } } }
  await page.settle(() => {
    store.set({ server: {} as never, principal: { ...store.state.principal, kind: 'person', id: 'ann', account: 'ann' } })
    store.set({ doc: { nodes: { ...store.state.doc.nodes, b: before! }, edges } })
  })
  const changes = [{ table: 'nodes' as const, id: 'b', after: after! }]
  await page.settle(() => store.update({ broadcast: { rev: 1, actor: 'system', command: 'node.setParams', changes }, history: {} }))
  const redraws = { ...sketch, capabilities: ['text-to-image', 'image-to-image'] }
  await page.settle(() => store.set({ backend: backend(true, [redraws]) }))
  expect([run.mock.calls.map(([ids]) => ids), vi.mocked(toast).mock.calls]).toEqual([ran, says])
})

it.each<[string, string, object, string[][], string[][]]>([
  ['is made as the person left it', 'sketch', {}, [['a']], []],
  ['is left as it is where someone else changed it', 'sketch', { count: 4 }, [], [['参数刚有变化，未生成']]],
  ['is made where the app names its model by its file, read by now', `path:${file}`, { model: hashed.id }, [['a']], []],
])('the picture waiting on a start %s, though another project was open since', async (_, model, patch, ran, says) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  vi.mocked(toast).mockClear()
  const [recipe, kept] = [{ ...defaultRecipe(start, backend(false), '雾中灯塔'), model }, windowed()]
  const { store: left, page } = waiting(recipe, { kept })
  await page.settle(() => sets(left, 'user', { count: 2 }))
  page.show(null)
  const { store, page: back } = waiting(recipe, { kept, nodes: { a: having(left, patch) } })
  await back.settle(() => store.set({ backend: backend(true, [sketch, hashed]) }))
  expect([run.mock.calls.map(([ids]) => ids), vi.mocked(toast).mock.calls]).toEqual([ran, says])
})

it.each<[string, string, Partial<StoryShot>, number, number]>([
  ['covers the shot on the model it is given', 'gone', { duration: '6s', held: true }, 6, 8],
  ['is no longer than that takes, whatever its old model made', 'clip', { duration: '6s' }, 10, 8],
  ['is as short as a shot of no length takes', 'clip', {}, 5, 4],
])('a video of a shot that waited on a start %s', async (_, model, shot, asked, seconds) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  execute.mockClear()
  const makes = (id: string, durations: number[]) => ({ ...sketch, id, capabilities: ['text-to-video'], limits: { durations } })
  const recipe = { ...defaultRecipe(start, backend(false)), model, output: 'video', duration: asked }
  const record = { id: filmId('shot', 'episode-1', 's1'), type: 'shot', position: { x: 0, y: 0 }, params: { references: [], card: 'a' } }
  const nodes = { ...storyOf('s1', '船靠岸', shot), [record.id]: record }
  const { store, page } = waiting(recipe, { of: { shotId: 's1' }, nodes, rev: 99 })
  // `clip` is listed still, of a platform whose key is refused, say.
  const clip = { ...makes('clip', [5, 10]), backend: 'cloud' }
  const now = backend(true, [makes('film', [4, 8, 12]), clip])
  await page.settle(() => store.set({ backend: now, settings: { ...store.state.settings, model: 'film' } }))
  expect(execute.mock.calls).toMatchObject([
    [{ command: 'image.setRecipe', args: { id: 'a', recipe: { model: 'film', duration: seconds } } }],
  ])
})
