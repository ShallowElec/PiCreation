import type { Session } from '@picreation/kernel/shared/api'
import { FRAME } from '@picreation/kernel/shared/frame'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { frameOver } from './frame'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** A page holding one frame per name in `names`. */
function page(names: string[]) {
  const nodes = Object.fromEntries(
    names.map((name, i) => [
      `f${i}`,
      { id: `f${i}`, type: FRAME, position: { x: 0, y: i * 500 }, params: { name, w: 400, h: 300, collapsed: false } },
    ]),
  )
  return new Store({ document: { nodes, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
}

it.each([
  [[], '画框 1'],
  [['参数网格：质量 × 模型'], '画框 1'],
  [['画框 1', '参数网格：质量 × 模型'], '画框 2'],
  [['画框 2'], '画框 1'],
])('a new frame on a board with frames %j is named %s', async (names, expected) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 'new' }, rev: 1 })

  await frameOver(page(names), { x: 0, y: -900, w: 200, h: 200 })
  const { params } = execute.mock.calls.at(-1)?.[0].args as { params: { name: string } }
  expect(params.name).toBe(expected)
})
