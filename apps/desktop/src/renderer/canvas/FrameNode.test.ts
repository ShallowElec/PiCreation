import type { NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { foldedSummary } from './FrameNode'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
})

const recipe = defaultRecipe(
  { model: 'm', tier: 'high', width: 512, height: 512, count: 1 },
  { models: [], samplers: [], schedulers: [], controls: [], capabilities: [] },
)
const picture = (id: string, made: boolean): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name: id,
    recipe,
    results: made ? [{ asset: `${id.repeat(64)}.png`, width: 512, height: 512 }] : [],
    current: 0,
    size: 260,
    steps: [],
    outputs: {},
  },
})
const text: NodeRecord = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: 'misty' } }

it('a folded frame counts and shows every node it holds, a text and a picture not made yet among them', () => {
  const { count, tiles } = foldedSummary([picture('a', true), text, picture('b', false)])
  expect(count).toBe('3 项')
  expect(tiles).toEqual([
    { id: 'a', still: `${'a'.repeat(64)}.png`, kind: 'image' },
    { id: 't', kind: 'text' },
    { id: 'b', kind: 'image' },
  ])
})
