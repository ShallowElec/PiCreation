import type { NodeRecord } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { cardFootprint, intersects, pictureFootprint } from '@picreation/kernel/shared/layout'
import { readWords, textBox } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { left } from '../unsaved'
import { named, withAdded } from './added'
import { run } from './image'
import { createText, textFor, writeAdded } from './text'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it('a text added just above a picture is placed so that, grown to its 12 lines, it does not cover the picture', () => {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const session = { document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 300 }, params } }, edges: {} }, rev: 0, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 't' }, rev: 1 })

  createText(store, { x: 160, y: 180 })
  const { position } = execute.mock.calls[0]?.[0].args as { position: { x: number; y: number } }
  const grown = cardFootprint({ ...position, ...textBox(Array.from({ length: 12 }, () => '行').join('\n')) })
  expect(intersects(grown, pictureFootprint({ x: 0, y: 300, w: 320, h: 240 }))).toBe(false)
})

/** A page at revision 0 holding picture `p` 320 × 240 with its top-left at `at`, or nothing. */
function page(at: { x: number; y: number } | null) {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const nodes = at ? { p: { id: 'p', type: IMAGE, position: at, params } } : {}
  return new Store({ document: { nodes, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
}

it('a text added at the top edge of the window lands inside it', () => {
  const view = { x: 0, y: 0, w: 1600, h: 900 }
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 't' }, rev: 1 })

  createText(page(null), { x: 800, y: 0 }, view)
  const { position } = execute.mock.calls.at(-1)?.[0].args as { position: { x: number; y: number } }
  const card = cardFootprint({ ...position, ...textBox('') })
  expect(card.y >= view.y && card.y + card.h <= view.y + view.h).toBe(true)
})

/** Has `store` hear at revision `rev` that the kernel made node `t` as `request` asks. */
function made(store: Store, request: unknown, rev: number) {
  const { type, position, params } = (request as { args: Omit<NodeRecord, 'id'> }).args
  const after = { id: 't', type, position, params }
  store.update({ broadcast: { rev, actor: 'user', command: 'node.create', changes: [{ table: 'nodes', id: 't', after }] }, history: {} })
}

/** A page with picture `p`, which takes a prompt. */
function pictured() {
  const store = page({ x: 0, y: 0 })
  const p = store.state.doc.nodes['p']!
  const offers = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, offers, '灯塔')
  store.set({ doc: { nodes: { p: { ...p, params: { ...p.params, recipe } } }, edges: {} } })
  return store
}

it('a text that finds no room in the window has the canvas bring it into sight at once', () => {
  // The picture's card fills the window, so the text can only go outside it.
  const view = { x: -40, y: -40, w: 400, h: 400 }
  const store = page({ x: 0, y: 0 })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const text = createText(store, { x: 160, y: 120 }, view)
  expect(store.state.bringIntoSight).toEqual({ ids: [text], clear: null })
})

it('a text stands on the canvas before the kernel has made it, and once it has, what was written on it by then is sent', async () => {
  const store = page(null)
  const execute = vi.spyOn(api, 'execute').mockReset()
  execute.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue({ ok: true, result: null, rev: 1 })
  const text = createText(store, { x: 0, y: 0 })
  writeAdded(store, text, '雾中灯塔')
  const { doc, added } = store.state
  made(store, execute.mock.calls[0]![0], 1)
  expect([readWords(withAdded(doc, added).nodes[text])?.text, [...named(new Set([text]), store.state.added)]]).toEqual(['雾中灯塔', ['t']])
  expect(execute.mock.calls[1]?.[0]).toMatchObject({ command: 'node.setParams', args: { id: 't', params: { text: '雾中灯塔' } } })
  await vi.waitFor(() => expect(left()).toEqual([]))
})

it('a text the kernel did not answer for keeps its words, counts as unsaved, and is asked for again in the same words', async () => {
  const store = page(null)
  const execute = vi.spyOn(api, 'execute').mockReset().mockRejectedValue(new TypeError('Failed to fetch'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔')
  await vi.waitFor(() => expect(store.state.added[0]?.notMade?.said).toBe('操作未完成，请重试'))
  expect(left()).toEqual(['提示词片段 1：未保存'])
  execute.mockResolvedValue({ ok: true, result: null, rev: 1 })
  store.state.added[0]!.notMade!.retry()
  const [first, ...again] = execute.mock.calls
  expect(again).toEqual([first, first])
  // It came in after all.
  made(store, first![0], 1)
  await vi.waitFor(() => expect([left(), store.state.added[0]?.notMade]).toEqual([[], undefined]))
})

it('words the kernel did not take once it had made their text stay on its card with the reason, until they are taken', async () => {
  const store = page(null)
  const execute = vi.spyOn(api, 'execute').mockReset().mockResolvedValue({ ok: false, code: 'denied', message: '', rev: 1 })
  execute.mockReturnValueOnce(new Promise(() => undefined))
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔')
  made(store, execute.mock.calls[0]![0], 1)
  await vi.waitFor(() => expect(store.state.added[0]?.notMade?.said).toBeTruthy())
  expect(readWords(withAdded(store.state.doc, store.state.added).nodes['t'])?.text).toBe('雾中灯塔')
  execute.mockResolvedValue({ ok: true, result: null, rev: 1 })
  store.state.added[0]!.notMade!.retry()
  await vi.waitFor(() => expect([left(), store.state.added[0]?.notMade]).toEqual([[], undefined]))
})

it('a text being written as the kernel makes it goes on being written, as tall as its lines', () => {
  const store = page(null)
  const execute = vi.spyOn(api, 'execute').mockReset()
  execute.mockReturnValue(new Promise(() => undefined))
  const text = createText(store, { x: 0, y: 0 })
  store.set({ writeText: text, growing: { id: text, h: 136 } })
  made(store, execute.mock.calls[0]![0], 1)
  expect([store.state.writeText, store.state.growing]).toEqual(['t', { id: 't', h: 136 }])
})

it('a text undone before the kernel has its words leaves none unsaved', () => {
  const store = page(null)
  const execute = vi.spyOn(api, 'execute').mockReset()
  execute.mockReturnValue(new Promise(() => undefined))
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔')
  made(store, execute.mock.calls[0]![0], 1)
  const before = left()
  store.set({ doc: { nodes: {}, edges: {} } })
  expect([before, left()]).toEqual([['提示词片段 1：未保存'], []])
})

it('a picture run while words wait on a text being added is made once the kernel has them', async () => {
  const store = pictured()
  const execute = vi.spyOn(api, 'execute').mockReset()
  execute.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue({ ok: true, result: null, rev: 1 })
  const asked = vi.spyOn(api, 'run').mockResolvedValue({} as never)
  const text = textFor(store, 'p')!
  writeAdded(store, text, '雾中灯塔')
  const running = run(store, ['p'])
  made(store, { args: store.state.added[0]!.node }, 1)
  const before = asked.mock.calls.length
  await running
  expect([before, asked.mock.calls.length, store.state.added[0]?.node]).toEqual([0, 1, undefined])
})

it.each([
  ['stands', true, [undefined]],
  ['is being added', false, ['t', undefined]],
])('a text put where another %s is not taken for that one', (_, stands, ids) => {
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const [store, other] = [pictured(), pictured()]
  textFor(other, 'p')
  const another = { args: other.state.added[0]!.node }
  if (stands) made(store, another, 1)
  else textFor(store, 'p')
  textFor(store, 'p')
  if (!stands) made(store, another, 1)
  store.set({ online: false })
  expect(store.state.added.map((a) => a.id)).toEqual(ids)
})

it('a second text added before the kernel has made the first has a name and a place of its own', () => {
  const store = page(null)
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  createText(store, { x: 0, y: 0 })
  createText(store, { x: 0, y: 0 })
  const [one, two] = store.state.added.map((a) => a.node!)
  expect([one?.params.name, two?.params.name]).toEqual(['提示词片段 1', '提示词片段 2'])
  expect(intersects({ ...one!.position, ...textBox('') }, { ...two!.position, ...textBox('') })).toBe(false)
})
