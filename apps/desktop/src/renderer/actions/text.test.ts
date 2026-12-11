import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { cardFootprint, intersects, pictureFootprint } from '@picreation/kernel/shared/layout'
import { TEXT, textBox } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { createText } from './text'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it('a text added just above a picture is placed so that, grown to its 12 lines, it does not cover the picture', async () => {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const session = { document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 300 }, params } }, edges: {} }, rev: 0, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 't' }, rev: 1 })

  await createText(store, { x: 160, y: 180 })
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

it('a text added at the top edge of the window lands inside it', async () => {
  const view = { x: 0, y: 0, w: 1600, h: 900 }
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 't' }, rev: 1 })

  await createText(page(null), { x: 800, y: 0 }, view)
  const { position } = execute.mock.calls.at(-1)?.[0].args as { position: { x: number; y: number } }
  const card = cardFootprint({ ...position, ...textBox('') })
  expect(card.y >= view.y && card.y + card.h <= view.y + view.h).toBe(true)
})

it('a text that finds no room in the window has the canvas bring it into sight once the page holds it', async () => {
  // The picture's card fills the window, so the text can only go outside it.
  const view = { x: -40, y: -40, w: 400, h: 400 }
  const store = page({ x: 0, y: 0 })
  vi.spyOn(api, 'execute').mockImplementation(async (request) => {
    const { position, params } = request.args as { position: { x: number; y: number }; params: Record<string, unknown> }
    const after = { id: 't', type: TEXT, position, params }
    store.update({
      broadcast: { rev: 1, actor: 'user', command: 'node.create', changes: [{ table: 'nodes', id: 't', after }] },
      history: {},
    })
    return { ok: true, result: { id: 't' }, rev: 1 }
  })

  await createText(store, { x: 160, y: 120 }, view)
  expect(store.state.bringIntoSight).toEqual({ ids: ['t'], clear: null })
})
