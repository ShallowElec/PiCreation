import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { expect, it, vi } from 'vitest'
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
