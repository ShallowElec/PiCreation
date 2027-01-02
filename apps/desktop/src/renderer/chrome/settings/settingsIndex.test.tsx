import { beforeEach, expect, it, vi } from 'vitest'
import type { PluginInfo, Preferences, Session, Settings } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import type { NetSettings } from '@picreation/kernel/shared/models'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import type { Where } from '../../places/places'
import { Store } from '../../store'
import { Setting } from './primitives'
import { sectionsOf } from './sections'
import { modifiedCount, search, type SettingId } from './settingsIndex'

// The sections' components read the page's window and location at import, which unit tests do not have: this is the
// page in a browser on the kernel's machine.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

beforeEach(() => {
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  vi.spyOn(api, 'saveSettings').mockResolvedValue(undefined)
})

const FLUX: Partial<PluginInfo> = {
  id: 'acme.flux',
  name: 'Flux 云端',
  settings: [],
  credentials: [{ plugin: 'acme.flux', key: 'apiKey', type: 'secret', title: 'API 密钥', saved: false }],
}
/** A plugin that brings a backend, whose name finds the section that holds the backends, and whose address is on its card. */
const NEBULA: Partial<PluginInfo> = {
  id: 'acme.nebula',
  name: 'Nebula 引擎',
  settings: [],
  credentials: [{ plugin: 'acme.nebula', key: 'url', type: 'text', title: '服务地址', saved: true }],
}
/** An upstream with a mirror, as a mirrors plugin's rules make the kernel report it. */
const UPSTREAM = {
  id: 'acme-hub',
  name: 'Acme Hub',
  current: 'origin',
  sources: [
    { id: 'origin', name: 'Acme Hub' },
    { id: 'far', name: 'far-mirror' },
  ],
}

function storeWith(
  changes: { preferences?: Partial<Preferences>; settings?: Partial<Settings>; net?: Partial<NetSettings> } = {},
  scopes = ['view', 'own', 'admin'],
) {
  const session = {
    runs: [],
    contributions: {
      entries: [
        {
          plugin: 'acme.nebula',
          version: '1.0.0',
          enabled: true,
          builtIn: false,
          kind: 'backends',
          id: 'nebula',
          data: { name: 'Nebula' },
        },
      ],
    },
    backend: { backends: [{ id: 'nebula', name: 'Nebula', plugin: 'acme.nebula' }] },
    components: [],
    principal: { scopes },
    app: { version: '1.0.0' },
    preferences: { ...defaultPreferences('1.0.0'), ...changes.preferences },
    settings: { ...defaultSettings([]), ...changes.settings },
    downloads: { downloads: [], net: { ...DEFAULT_NET, ...changes.net }, upstreams: [UPSTREAM] },
    plugins: { plugins: [FLUX, NEBULA], problems: [], allowsUnlisted: false },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each<[string, string, string, Where]>([
  ['a setting in another section, by a word of its own', '滚轮', '画布与输入', { place: 'settings', section: 'canvas', setting: 'wheel' }],
  [
    'a setting by the name of a mirror a plugin brings',
    'far-mirror',
    '网络',
    { place: 'settings', section: 'network', setting: 'mirrors' },
  ],
  ['what moved to another place, by a backend plugin it holds', 'nebula', '引擎与平台', { place: 'engines', section: 'engine' }],
  [
    'a plugin’s own credential, which opens the plugin’s page at it',
    'API 密钥',
    'Flux 云端',
    { place: 'plugins', section: 'plugins', plugin: 'acme.flux', setting: 'plugin:acme.flux.apiKey' },
  ],
  [
    'a backend plugin’s credential, which opens its card in 引擎与平台',
    '服务地址',
    'Nebula 引擎',
    { place: 'engines', section: 'engine', plugin: 'acme.nebula' },
  ],
  ['where projects are kept, by 数据', '数据', '通用', { place: 'settings', section: 'general', setting: 'projects' }],
  ['where projects are kept, by 文件夹', '文件夹', '通用', { place: 'settings', section: 'general', setting: 'projects' }],
  ['the log, by its name', '日志', '引擎与平台', { place: 'engines', section: 'engine', setting: 'logs' }],
  ['where to manage private learning', '小派 记忆', '小派', { place: 'settings', section: 'agent' }],
  ['where to review memory suggestions', '小派记得的', '小派', { place: 'settings', section: 'agent' }],
  ['the memory section by the former switch label', '允许小派学习', '小派', { place: 'settings', section: 'agent' }],
  ['the agent section rather than token creation', '移除 Codex', '外部 Agent', { place: 'settings', section: 'external-agents' }],
  ['where to disconnect Claude Code', 'Claude Code 断开', '外部 Agent', { place: 'settings', section: 'external-agents' }],
])('search finds %s', (_, query, at, where) => {
  const store = storeWith()
  const [first] = search(query, store.state, sectionsOf([], [...ROLES.owner]))
  expect(first?.at).toBe(at)
  expect(first?.where).toEqual(where)
})

it.each(['代理', '分享'])('search leads a page that that may not change settings only to what it may open: %s', (query) => {
  const store = storeWith({}, ['view'])
  expect(search(query, store.state, sectionsOf([], [...ROLES.editor]))).toEqual([])
})

it('offers editors private learning without indexing or counting the account’s model settings', () => {
  const agent = { ...defaultPreferences('1.0.0').agent, provider: 'personal' }
  const store = storeWith({ preferences: { agent } }, [...ROLES.editor])
  const sections = sectionsOf([], ROLES.editor)
  expect(search('记忆', store.state, sections)[0]?.where.section).toBe('agent')
  expect(search('提供商', store.state, sections)).toEqual([])
  expect(search('思考强度', store.state, sections)).toEqual([])
  expect(modifiedCount(store.state, sections)).toBe(0)
})

it('search leads a member of a server, whose 引擎与平台 holds their own platforms, not to the log, which is the machine’s', () => {
  const store = storeWith({}, [...ROLES.member])
  expect(search('日志', store.state, sectionsOf([], [...ROLES.member]))).toEqual([])
})

it.each<[string, Parameters<typeof storeWith>[0], number]>([
  ['nothing, as installed', {}, 0],
  ['a preference', { preferences: { wheel: 'pan' } }, 1],
  [
    'each animation turned off, the picture size, a mirror pick and a shortcut of the user’s',
    {
      preferences: { still: ['sparkle', 'glide'], keys: { minimap: ['J'] } },
      settings: { width: 768 },
      net: { picks: { huggingface: 'hf-mirror' } },
    },
    5,
  ],
])('已修改 counts %s', (_, changes, count) => {
  const store = storeWith(changes)
  expect(modifiedCount(store.state, sectionsOf([], [...ROLES.owner]))).toBe(count)
})

it.each<[SettingId, Parameters<typeof storeWith>[0], (store: Store) => unknown, unknown]>([
  ['wheel', { preferences: { wheel: 'pan' } }, (s) => s.state.preferences.wheel, 'zoom'],
  ['still.sparkle', { preferences: { still: ['sparkle', 'glide'] } }, (s) => s.state.preferences.still, ['glide']],
  ['count', { settings: { count: 3 } }, (s) => s.state.settings.count, 1],
])('the reset of a modified row puts %s back to its default and unmarks it', async (id, changes, value, start) => {
  const store = storeWith(changes)
  const page = mount(
    <Setting store={store} id={id}>
      {null}
    </Setting>,
  )
  expect(page.text()).toContain('已修改')
  await page.click('恢复默认')
  expect(value(store)).toEqual(start)
  expect(page.text()).not.toContain('已修改')
})
