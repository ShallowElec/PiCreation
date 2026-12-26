import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { search } from '../canvas/search'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { MatchLine, SearchPanel } from './SearchPanel'

// The page in a browser: its modules read the window and location at import. React checks the window for a focused
// iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const FIELD = '搜索画布'

const text = (id: string, words: string) => ({ id, type: TEXT, position: { x: 0, y: 0 }, params: { name: id, text: words } })

/** The view the search says how far it reaches over. */
const view = () => ({ insets: { bottomRight: { w: 0, h: 0 }, inspector: false, left: 0 } })

/** A project of two texts that both say fox. */
function page() {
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
  const shown = mount(<SearchPanel store={store} view={view()} close={() => undefined} label="搜索" field={{ current: null }} style={{}} />)
  await shown.type(FIELD, 'fox')
  await shown.press(FIELD, 'ArrowDown')
  shown.show(<p>画布</p>)
  expect(shown.text()).toBe('画布')
})

it('shows a recording in the canvas search without requesting it as an image thumbnail', async () => {
  const store = page()
  const audio = { asset: `${'a'.repeat(64)}.wav`, kind: 'audio', width: 1024, height: 256, duration: 2 }
  const params = { name: '脚步', recipe: null, results: [audio], size: 320, current: 0 }
  const source = { id: 'sound', type: IMAGE, params, position: { x: 0, y: 0 } }
  store.set({ doc: { nodes: { sound: source }, edges: {} } })
  const shown = mount(<SearchPanel store={store} view={view()} close={() => undefined} label="搜索" field={{ current: null }} style={{}} />)
  await shown.type(FIELD, '脚步')
  expect(shown.text()).toContain('脚步')
  expect(shown.tagged('span').some((s) => s['aria-label'] === '音频')).toBe(true)
  expect(shown.tagged('img')).toEqual([])
})

it('the hit for golden marks golden in the words it was found by', () => {
  const doc = { nodes: { t: text('t', 'a cinematic golden light') }, edges: {} }
  const [hit] = search('golden', { doc, models: [], now: 0 })
  expect(hit?.match && renderToStaticMarkup(<MatchLine match={hit.match} />)).toBe(
    '<span class="hit-match">提示词：a cinematic <mark>golden</mark> light</span>',
  )
})
