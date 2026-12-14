import type { NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { howMany } from './SelectionToolbar'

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
const picture = (id: string): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, recipe, results: [], current: 0, size: 260, steps: [], outputs: {} },
})
const video = (id: string): NodeRecord => {
  const p = picture(id)
  return { ...p, params: { ...(p.params as object), recipe: { ...recipe, output: 'video' } } }
}
const text = (id: string): NodeRecord => ({ id, type: TEXT, position: { x: 0, y: 0 }, params: { name: id, text: 'misty' } })

it.each([
  ['pictures only, by 张', [picture('a'), picture('b'), picture('c'), picture('d')], '4 张'],
  ['pictures and a text, by 项, the text counted too', [picture('a'), picture('b'), picture('c'), text('t')], '4 项'],
  ['a text alone, by 项', [text('t')], '1 项'],
  ['a picture and a video, by 项, as a video is no 张', [picture('a'), video('v')], '2 项'],
  ['videos only, by 段', [video('v'), video('w')], '2 段'],
])('counts a selection of %s', (_, nodes, said) => {
  expect(howMany(nodes)).toBe(said)
})
