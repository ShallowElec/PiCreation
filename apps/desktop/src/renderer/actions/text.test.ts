import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { cardFootprint, intersects, pictureFootprint } from '@picreation/kernel/shared/layout'
import { textBox } from '@picreation/kernel/shared/text'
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
