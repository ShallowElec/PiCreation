import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import type { MenuEntry } from './AddPanel'
import { useAdding } from './hooks/useAdding'
import { PictureTools } from './SelectionToolbar'

// The page in a browser: the page's modules read the window and location at import. React checks the window for a
// focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Where a menu opens is measured against the window.
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})

const none = () => undefined
const backend = { models: [], backends: [], runsOn: {} }

/** Picture `p` alone in the project, liked, with a recipe or imported, on a page whose token holds `scopes`. */
function page(scopes: string[], recipe: boolean) {
  const params = {
    name: '灯塔',
    recipe: recipe ? defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, backend as never, '灯塔') : null,
    results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3, liked: true }],
    current: 0,
    size: 320,
  }
  return new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
      runs: [],
      backend,
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: { keys: {} },
      principal: { scopes },
    } as unknown as Session,
    { state: 'idle' },
  )
}

it.each([
  ['a page that may edit and run, on a picture it can edit', ['view', 'edit', 'run'], true, true],
  ['a page that may only look', ['view'], true, true],
  ['an imported picture no step can edit', ['view', 'edit', 'run'], false, false],
])('the toolbar and the right-click menu of the one picture selected offer the same actions: %s', async (_, scopes, recipe, editable) => {
  const store = page(scopes, recipe)
  const verbs = { variant: none, draw: none, focus: none, ...(editable && { edit: none }) }
  const got: { menu?: (MenuEntry | 'line')[] } = {}
  function Menu() {
    const adding = useAdding({ store, scene: { selected: new Set(['p']) }, verbs: () => verbs } as unknown as Parameters<
      typeof useAdding
    >[0])
    got.menu = adding.cardEntries('p')
    return null
  }
  await mount(<Menu />).settle()
  const toolbar = mount(<PictureTools store={store} id="p" verbs={verbs} />)
  await toolbar.click('更多')
  // The toolbar names an action first, then what it does or its key; only the menu has 粘贴.
  const offered = toolbar.said().filter((name) => name !== '更多')
  const listed = (got.menu ?? []).flatMap((e) => (e === 'line' || e.label === '粘贴' ? [] : [e.label]))
  expect({ count: offered.length, all: listed.every((label) => offered.some((name) => name.startsWith(label))) }).toEqual({
    count: listed.length,
    all: true,
  })
})

it('the toolbar’s ⋯ copies the picture and its recipe', async () => {
  const toolbar = mount(<PictureTools store={page(['view', 'edit', 'run'], true)} id="p" verbs={{ variant: none, draw: none }} />)
  await toolbar.click('更多')
  expect(['复制', '复制配方'].map((label) => toolbar.said().some((name) => name.startsWith(label)))).toEqual([true, true])
})
