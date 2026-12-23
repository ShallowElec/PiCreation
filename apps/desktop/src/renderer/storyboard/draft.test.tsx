import type { Session } from '@picreation/kernel/shared/api'
import { filmId, type FilmEdit } from '@picreation/kernel/shared/film'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { goTo } from '../pages'
import { Store } from '../store'
import { newShot, useStory, type StoryDraft } from './draft'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const STORY = filmId('story', 'episode-1')
/** The script and shots a save stores. */
const planOf = (args: unknown) => (args as FilmEdit).put[0]!.params as unknown as StoryDraft

function open() {
  const store = new Store(
    {
      documentId: 'opening',
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      principal: { scopes: ['view', 'edit'] },
      settings: { model: '', tier: '', width: 768, height: 512, count: 1 },
      backend: { models: [], backends: [], runsOn: {} },
    } as unknown as Session,
    { state: 'idle' },
  )
  function broadcast(plan: StoryDraft) {
    const rev = store.state.rev + 1
    const record = { id: STORY, type: 'story', position: { x: 0, y: 0 }, params: plan }
    store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, [STORY]: record } }, rev })
    return { ok: true, rev, result: null } as const
  }
  let current: ReturnType<typeof useStory>
  function Page() {
    current = useStory(store)
    return null
  }
  mount(<Page />)
  return { store, broadcast, read: () => current }
}

it('autosaves a burst of edits to the project without making cards, preserving even blank lines and unnumbered shots', async () => {
  vi.useFakeTimers()
  const { store, broadcast, read } = open()
  const save = vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => broadcast(planOf(args)))
  const plan = { title: '', script: '  潮声。\n\n远处是灯塔。\n', shots: [newShot({ action: '潮声。' })] }
  act(() => {
    read().change({ ...plan, script: '潮' })
    read().change(plan)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500)
  })
  const args = { put: [{ id: STORY, params: plan }], remove: [] }
  expect(save).toHaveBeenCalledExactlyOnceWith({ command: 'film.save', args, documentId: 'opening', baseRev: 0 })
  expect(Object.keys(store.state.doc.nodes)).toEqual([STORY])
  expect(read().status).toBe('saved')
  act(() => {
    broadcast({ ...plan, script: '另一个窗口修改' })
  })
  expect(read().plan.script).toBe('另一个窗口修改')
})

it('waits for edits typed during a save before leaving, even when navigation flushes twice', async () => {
  const { broadcast, read } = open()
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const writes = vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => {
    await pending
    return broadcast(planOf(args))
  })
  await act(async () => {
    read().change({ ...read().plan, script: '潮声' })
    const first = read().flush()
    read().change((plan) => ({ ...plan, script: '潮声渐远。' }))
    const second = read().flush()
    release()
    expect(await Promise.all([first, second])).toEqual([true, true])
  })
  expect(writes.mock.calls.map(([request]) => request.baseRev)).toEqual([0, 1])
  expect(read().plan.script).toBe('潮声渐远。')
  expect(read().status).toBe('saved')
})

it.each([
  ['leaves the page once what was typed is saved, what was typed meanwhile too', true, 'edit', '潮声渐远。'],
  ['stays on the page while what was typed cannot be saved', false, 'script', undefined],
])('%s', async (_, online, workspace, stored) => {
  const { store, broadcast, read } = open()
  vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => broadcast(planOf(args)))
  store.set({ workspace: 'script', online })
  await act(async () => {
    read().change({ ...read().plan, script: '潮声' })
    const going = goTo(store, { workspace: 'edit' })
    read().change((plan) => ({ ...plan, script: '潮声渐远。' }))
    await going
  })
  expect([store.state.workspace, store.state.doc.nodes[STORY]?.params['script']]).toEqual([workspace, stored])
})

it('keeps the local draft on conflict until the author explicitly loads the project copy', async () => {
  const { broadcast, read } = open()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: false, code: 'stale', rev: 1, message: 'stale' })
  await act(async () => {
    read().change({ ...read().plan, script: '本地' })
    broadcast({ ...read().plan, script: '其他人' })
    expect(await read().flush()).toBe(false)
  })
  expect(read().status).toBe('conflict')
  expect(read().plan.script).toBe('本地')
  act(() => {
    read().reload()
  })
  expect(read().plan.script).toBe('其他人')
  expect(read().status).toBe('saved')
})

it.each([
  ['since this page read the script', 0],
  ['while it is being saved', 1],
])('takes a shot out though a card of it was written %s', async (_, refusals) => {
  const { store, broadcast, read } = open()
  const [first, second] = [newShot({ action: '风起' }), newShot({ action: '雨停' })]
  act(() => void broadcast({ title: '', script: '', shots: [first, second] }))
  /** A run of a card ends, which leaves the script alone. */
  const ran = () => {
    const card = { id: 'a', type: 'image', position: { x: 0, y: 0 }, params: { shotId: first.id } }
    store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, a: card } }, rev: store.state.rev + 1 })
  }
  let left = refusals
  // As the kernel refuses a write to a card written after `baseRev`, which taking its shot out is.
  const save = vi.spyOn(api, 'execute').mockImplementation(async ({ args, baseRev }) => {
    if (left-- > 0) ran()
    const { rev } = store.state
    return baseRev === rev ? broadcast(planOf(args)) : { ok: false, code: 'stale', rev, message: 'stale' }
  })
  await act(async () => {
    read().change({ ...read().plan, shots: [second] })
    ran()
    expect(await read().flush()).toBe(true)
  })
  expect(save).toHaveBeenCalledTimes(1 + refusals)
  expect(read()).toMatchObject({ status: 'saved', plan: { shots: [second] } })
})

it('retains disconnected edits and retries them when the project is available again', async () => {
  const { store, broadcast, read } = open()
  vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => broadcast(planOf(args)))
  await act(async () => {
    store.set({ online: false })
    read().change({ ...read().plan, script: '尚未保存' })
    expect(await read().flush()).toBe(false)
  })
  expect(read().status).toBe('error')
  expect(read().plan.script).toBe('尚未保存')
  await act(async () => {
    store.set({ online: true })
    expect(await read().flush()).toBe(true)
  })
  expect(store.state.doc.nodes[STORY]?.params['script']).toBe('尚未保存')
})

it('adds only missing cards, keeps their board numbers and leaves a previous prompt untouched', async () => {
  const { store, broadcast, read } = open()
  const first = newShot({ action: '风起' })
  const second = newShot({ action: '雨停' })
  const waits = { name: '镜头 1', shotId: first.id, recipe: null, results: [], current: 0, size: 256 }
  const picture = { id: 'a', type: 'image', position: { x: 0, y: 0 }, params: waits }
  act(() => {
    store.set({ doc: { nodes: { a: picture }, edges: {} } })
    broadcast({ title: '天气', script: '风起，雨停。', shots: [first, second] })
  })
  expect(read().linked(first.id)).toBe('a')
  const send = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 2, result: { ids: ['frame', 'b'] } })
  await expect(read().apply({ x: 0, y: 0 })).resolves.toEqual({ frame: 'frame', pictures: ['b'] })
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      documentId: 'opening',
      command: 'canvas.paste',
      args: {
        nodes: [
          expect.objectContaining({ type: 'frame' }),
          expect.objectContaining({ type: 'image', params: expect.objectContaining({ shotId: second.id, name: '镜头 2' }) }),
        ],
        edges: [],
      },
    }),
  )
  expect(read().plan.shots).toEqual([first, second])
  act(() => {
    store.set({ doc: { nodes: { [STORY]: store.state.doc.nodes[STORY]! }, edges: {} } })
  })
  expect(read().linked(first.id)).toBeUndefined()
})

it('unlocks the editor if the connection drops between a save reply and its broadcast', async () => {
  const { store, read } = open()
  vi.spyOn(api, 'execute').mockImplementation(async () => {
    store.set({ online: false })
    return { ok: true, rev: 1, result: null }
  })
  await act(async () => {
    read().change({ ...read().plan, script: '未收到回传' })
    expect(await read().flush()).toBe(false)
  })
  expect(read().status).toBe('error')
  expect(read().plan.script).toBe('未收到回传')
})

it('keeps what was typed on screen when an undo opens another episode, and shows that one once it is saved', async () => {
  const { store, broadcast, read } = open()
  vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => broadcast(planOf(args)))
  const second = { id: 'story/episode-2', type: 'story', position: { x: 0, y: 0 }, params: { title: '', script: '第二集', shots: [] } }
  act(() => {
    read().change({ ...read().plan, script: '还没保存' })
    store.set({ doc: { nodes: { [second.id]: second }, edges: {} }, opened: { episode: 'episode-2', cuts: {} } })
  })
  expect([read().film.activeEpisode, read().plan.script]).toEqual(['episode-1', '还没保存'])
  await act(async () => {
    expect(await read().flush()).toBe(true)
  })
  expect(store.state.doc.nodes[STORY]?.params['script']).toBe('还没保存')
  expect([read().film.activeEpisode, read().plan.script]).toEqual(['episode-2', '第二集'])
})
