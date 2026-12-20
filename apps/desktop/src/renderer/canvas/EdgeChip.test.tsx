import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { TEXT, type TextMode } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { EdgeChip } from './EdgeChip'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('断开 in a wire’s menu names the key that deletes as the user bound it', async () => {
  const picture = (id: string) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe: null, results: [], current: 0, size: 320 },
  })
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const store = new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: {
        nodes: { a: picture('a'), b: picture('b') },
        edges: { e: { id: 'e', from: { node: 'a', port: 'image' }, to: { node: 'b', port: 'reference' } } },
      },
      runs: [],
      // The app's 删除 as its index lists it, bound to Delete, and moved to Backspace in 设置 › 快捷键.
      contributions: {
        entries: [
          { ...app, kind: 'commands', id: 'remove', data: { title: '删除所选项', effect: 'destructive' } },
          { ...app, kind: 'keybindings', id: '0', data: { command: 'remove', keys: ['Delete'], when: 'canvas' } },
        ],
      },
      downloads: { downloads: [] },
      preferences: { keys: { remove: ['Backspace'] } },
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<EdgeChip store={store} id="e" x={0} y={0} />)
  await page.click('参考')
  expect(page.said().filter((name) => name.startsWith('断开'))).toEqual(['断开Backspace'])
})

/** A page on which snippet `t` feeds picture `b` along line `e`, joined as `textMode` says, or drawn before lines chose. */
function textLine(textMode?: TextMode): Store {
  const picture = {
    id: 'b',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'b', recipe: null, results: [], current: 0, size: 320, ...(textMode && { textMode }) },
  }
  const words = { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } }
  return new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: {
        nodes: { b: picture, t: words },
        edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'b', port: 'prompt' } } },
      },
      runs: [],
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
}

it('a text’s line offers where its words go in the picture’s prompt, marks the one they go to, and moves them', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(<EdgeChip store={textLine('after')} id="e" x={0} y={0} />)
  await page.click('文本')
  // After the line's own tag, the three joins, the one its words go to marked, then 断开.
  const said = page.said().slice(1, 4)
  await page.click('加在前面')
  expect({ said, sent: execute.mock.calls.at(-1)?.[0] }).toMatchObject({
    said: ['加在前面', '加在后面✓', '替换'],
    sent: { command: 'node.setParams', args: { id: 'b', params: { textMode: 'before' } } },
  })
})

it('替换 picked on a text’s line drawn before lines chose is stored, so `{prompt}` in its words fills in from then on', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const page = mount(<EdgeChip store={textLine()} id="e" x={0} y={0} />)
  await page.click('文本')
  await page.click('替换✓')
  expect(execute.mock.calls.map(([call]) => call)).toMatchObject([
    { command: 'node.setParams', args: { id: 'b', params: { textMode: 'replace' } } },
  ])
})
