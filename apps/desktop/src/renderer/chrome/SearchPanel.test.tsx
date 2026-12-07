import type { Session } from '@picreation/kernel/shared/api'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import type { Navigation } from '../canvas/navigation'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { SearchPanel } from './SearchPanel'

// The page in a browser: its modules read the window and location at import. React checks the window for a focused
// iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const FIELD = '搜索图片和文本'

/** A project of two texts that both say fox. */
function page() {
  const text = (id: string, words: string) => ({ id, type: TEXT, position: { x: 0, y: 0 }, params: { name: id, text: words } })
  const session = {
    document: { nodes: { a: text('a', 'a red fox'), b: text('b', 'a fox in snow') }, edges: {} },
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {} },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it('the search closes after an arrow key chose a hit, and the page stays', async () => {
  const store = page()
  const shown = mount(
    <SearchPanel
      store={store}
      navigation={{ goTo: () => undefined } as unknown as Navigation}
      close={() => undefined}
      label="搜索"
      field={{ current: null }}
      style={{}}
    />,
  )
  await shown.type(FIELD, 'fox')
  await shown.press(FIELD, 'ArrowDown')
  shown.show(<p>画布</p>)
  expect(shown.text()).toBe('画布')
})
