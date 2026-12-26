import type { NodeRecord } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { FRAME } from '@picreation/kernel/shared/frame'
import { TEXT } from '@picreation/kernel/shared/text'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { FrameNode, foldedSummary } from './FrameNode'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
  const sound = picture('c', false)
  const audio = { ...sound, params: { ...sound.params, recipe: { ...recipe, output: 'audio' } } }
  const { count, tiles } = foldedSummary([picture('a', true), text, picture('b', false), audio])
  expect(count).toBe('4 项')
  expect(tiles).toEqual([
    { id: 'a', still: `${'a'.repeat(64)}.png`, kind: 'image' },
    { id: 't', kind: 'text' },
    { id: 'b', kind: 'image' },
    { id: 'c', kind: 'audio' },
  ])
})

it.each([
  ['a page that may edit renames it in a field as asked and resizes it by its handle', true, ['frame-name rename'], 1],
  ['a page that may only look does neither', false, [], 0],
])('a selected frame: %s', (_, mayEdit, fields, handles) => {
  const f = { name: '画框 1', w: 400, h: 300, collapsed: false }
  const node: NodeRecord = { id: 'f', type: FRAME, position: { x: 0, y: 0 }, params: f }
  const box = { x: 0, y: 0, w: 400, h: 300 }
  // As a double-click on its name asks (usePointerGestures).
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  store.set({ renameNode: 'f' })
  const page = mount(createElement(FrameNode, { node, f, box, selected: true, members: [], heads: null, pulse: null, mayEdit, store }))
  expect({
    fields: page.tagged('input').map((a) => a.class),
    handles: page.tagged('span').filter((a) => a.class === 'frame-resize').length,
  }).toEqual({ fields, handles })
})
