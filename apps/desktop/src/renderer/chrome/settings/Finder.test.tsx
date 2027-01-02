import type { Contribution, Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { CANVAS, sectionsAt } from '../../places/places'
import { Store } from '../../store'
import { Finder } from './Finder'
import { PluginsPlace } from './Plugins'
import { sectionsOf, type SectionDef } from './sections'

// The page in a browser on the kernel's machine: its modules read the window and location at import, and the keys are
// heard on the window. React checks the window for a focused iframe on each commit, and `act` warns unless told it runs
// in a test.
const keys = vi.hoisted(() => {
  const keys = new Set<(event: object) => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void) => type === 'keydown' && keys.add(listener),
    removeEventListener: (_: string, listener: (event: object) => void) => keys.delete(listener),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return keys
})

/** A section a plugin declares, which lives on its page in 插件. */
const NOTES: Contribution<'settingsSections'> = {
  plugin: 'test.notes',
  version: '1.0.0',
  enabled: true,
  builtIn: false,
  kind: 'settingsSections',
  id: 'notes',
  data: { name: '便签', group: '扩展', intro: '便签的设置。', fields: [] },
}

const SECTIONS = sectionsOf([NOTES], [...ROLES.owner])

/** The settings place, its search above its section list, on a page whose token is its owner's. */
function settings(sections: readonly SectionDef[] = SECTIONS) {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue({ plugins: [] })
  vi.spyOn(api, 'devices').mockResolvedValue([])
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    plugins: {
      plugins: [
        {
          id: 'test.notes',
          name: '便签',
          version: '1.0.0',
          dir: '',
          builtIn: false,
          enabled: true,
          state: 'idle',
          settings: [],
          credentials: [],
          processes: [],
        },
      ],
      problems: [],
    },
    contributions: { entries: [] },
    backend: { backends: [], models: [] },
    principal: { scopes: [...ROLES.owner] },
    components: [],
    app: { version: '1.0.0' },
    preferences: defaultPreferences('1.0.0'),
    settings: defaultSettings([]),
    downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ place: { place: 'settings' } })
  const finder = () => (
    <Finder
      store={store}
      sections={sections}
      own={sectionsAt(store.state.place, sections).list}
      modified={false}
      onModified={() => undefined}
    >
      分区列表
    </Finder>
  )
  const page = mount(finder())
  /** Presses `key` where the keys are, on the place itself unless `on` says what else has them. */
  const press = (key: string, on: object = { dataset: { place: 'settings' } }) =>
    page.settle(() => {
      let stopped = false
      const event = { key, target: on, preventDefault: () => undefined, stopImmediatePropagation: () => (stopped = true) }
      for (const listener of [...keys]) if (!stopped) listener(event)
    })
  return { page, store, finder, press }
}

it.each([
  ['a letter starts a search', 'a', true],
  ['an arrow scrolls the place instead', 'ArrowDown', false],
  ['Space scrolls the place instead', ' ', false],
])('on the settings place just opened, %s', async (_, key, searched) => {
  const { page, press } = settings([])
  await press(key)
  // The search's results take the section list's room as it is typed in.
  expect(page.text().includes('分区列表')).toBe(!searched)
})

it('Escape on a page a search result opened in another place goes back to the search and its results', async () => {
  const { page, store, finder, press } = settings()
  await page.type('搜索设置', '便签的设置')
  await page.click('便签插件')
  const at = store.state.place
  expect(at.section).toBe('test.notes.notes')
  page.show(<PluginsPlace store={store} where={at} sections={sectionsAt(at, SECTIONS).list} />)
  await page.settle()
  await press('Escape', {})
  expect(store.state.place.place).toBe('settings')
  page.show(finder())
  expect(page.said()).toContain('便签插件')
})

it('settings opened again after the canvas, by way of another place, show their sections and not the last search', async () => {
  const { page, store, finder } = settings()
  await page.type('搜索设置', '外部')
  // The sidebar opens another place with no way back to settings, and from there Escape goes to the canvas.
  await page.settle(() => store.set({ place: { place: 'models' } }))
  page.show(<p>模型库</p>)
  store.set({ place: CANVAS })
  store.set({ place: { place: 'settings' } })
  page.show(finder())
  await page.settle()
  expect(page.text()).toContain('分区列表')
})
