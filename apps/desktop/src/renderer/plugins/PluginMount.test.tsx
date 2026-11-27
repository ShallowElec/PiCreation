import type { PluginInfo, Session } from '@picreation/kernel/shared/api'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { Store } from '../store'
import { PluginMount } from './PluginMount'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

// Rendered to markup, which has no store subscriptions: the state as it is now is what a page would draw first.
vi.mock(import('../store'), async (original) => ({
  ...(await original()),
  useStore: <T,>(store: Store, select: (state: Store['state']) => T) => select(store.state),
}))

const plugin = (patch: Partial<PluginInfo>): PluginInfo => ({
  id: 'test.ui',
  name: '界面插件',
  version: '1.0.0',
  dir: '/plugins/ui',
  builtIn: false,
  enabled: true,
  state: 'active',
  settings: [],
  credentials: [],
  processes: [],
  capabilities: [],
  ...patch,
})

const storeWith = (plugins: PluginInfo[]) =>
  new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [], plugins: { plugins, problems: [] } } as unknown as Session, {
    state: 'idle',
  })

// A plugin the page may not load has no `ui`; importing its module anyway would run code the kernel would not serve.
it.each([
  ['a plugin that is off', [plugin({ enabled: false, state: 'off' })]],
  ['a plugin that is gone', []],
  ['a plugin without a page module', [plugin({})]],
])('%s renders the fallback', (_, plugins) => {
  const html = renderToStaticMarkup(
    <PluginMount store={storeWith(plugins)} plugin="test.ui" component="Panel" fallback={<p>没有这个插件</p>} />,
  )
  expect(html).toBe('<p>没有这个插件</p>')
})
