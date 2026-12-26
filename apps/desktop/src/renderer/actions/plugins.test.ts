import type { CatalogPlugin, PluginInfo, Session } from '@picreation/kernel/shared/api'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { toast } from '../toast'
import { register } from '../unsaved'
import { catalogOffer, installFromCatalog, repairPlugin, updateFromCatalog, type CatalogOffer } from './plugins'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

beforeEach(() => vi.clearAllMocks())

const entry = (id: string, blocked?: string): CatalogPlugin => ({
  id,
  name: '便签本',
  version: '1.0.0',
  size: 1,
  update: false,
  ...(blocked ? { blocked } : {}),
})
const GENERATED = '2026-11-20T00:00:00.000Z'

const plugin = (id: string, state: PluginInfo['state']): PluginInfo => ({
  id,
  name: '便签本',
  version: '1.0.0',
  dir: `/data/installed-plugins/${id}`,
  builtIn: false,
  enabled: true,
  state,
  settings: [],
  credentials: [],
  processes: [],
})

const storeWith = (plugins: PluginInfo[] = []) => {
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    plugins: { plugins, problems: [] },
    principal: { scopes: ['view', 'edit', 'admin'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each<[string, CatalogPlugin[], string | undefined, CatalogOffer]>([
  ['in the catalog is installed from it', [entry('someone.notes')], GENERATED, { installable: true }],
  ['not in the catalog says so', [entry('someone.other')], GENERATED, { installable: false, why: '目录里没有「someone.notes」' }],
  [
    'blocked by the catalog says why',
    [entry('someone.notes', '会删除文件')],
    GENERATED,
    { installable: false, why: '插件目录已封禁「便签本」：会删除文件' },
  ],
  ['in no catalog read yet says that, not that it is missing', [], undefined, { installable: false, why: '还没有读到插件目录' }],
  // The page's plugins have yet to list it: the kernel would refuse to install it again.
  [
    'the catalog says is installed is not offered',
    [{ ...entry('someone.notes'), installed: '1.0.0' }],
    GENERATED,
    { installable: false, why: '已经装有「便签本」' },
  ],
])('a card’s plugin %s', async (_, plugins, generated, offer) => {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue({ plugins, ...(generated ? { generated } : {}) })
  expect(await catalogOffer('someone.notes')).toEqual(offer)
})

it('a card installs its plugin from the catalog and shows it as installing until the page lists it', async () => {
  let answer: (name: string) => void = () => {}
  const install = vi.spyOn(api, 'installFromCatalog').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
  const store = storeWith()

  const installing = installFromCatalog(store, 'someone.notes')
  expect(install).toHaveBeenCalledWith('someone.notes')
  expect(store.state.installing.has('someone.notes')).toBe(true)
  // A second card of the same plugin does not install it again.
  void installFromCatalog(store, 'someone.notes')
  expect(install).toHaveBeenCalledTimes(1)

  answer('便签本')
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('已安装「便签本」'))
  expect(store.state.installing.has('someone.notes')).toBe(true)
  store.set({ plugins: { plugins: [plugin('someone.notes', 'active')], problems: [], allowsUnlisted: false } })
  await installing
  expect(store.state.installing.has('someone.notes')).toBe(false)
})

it('an update shows as installing until the page lists the new version, whatever the old one did', async () => {
  vi.spyOn(api, 'updatePlugin').mockResolvedValue('便签本')
  const store = storeWith([plugin('someone.notes', 'active')])

  const updating = updateFromCatalog(store, { id: 'someone.notes', version: '2.0.0' })
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('已将「便签本」更新到 v2.0.0'))
  // The page still lists the old version, which ran without asking.
  expect(store.state.installing.has('someone.notes')).toBe(true)
  const updated = { ...plugin('someone.notes', 'active'), version: '2.0.0' }
  store.set({ plugins: { plugins: [updated], problems: [], allowsUnlisted: false } })
  await updating
  expect(store.state.installing.has('someone.notes')).toBe(false)
})

it('has the agent repair a plugin only once what it would not see of the project is saved', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  const forget = register({ left: () => '剧本：未连接', save: () => Promise.resolve(false) })
  const [store, failing] = [storeWith(), { id: 'someone.notes', name: '便签本', repair: { docs: 'https://api.example', errors: ['出错'] } }]
  await repairPlugin(store, failing)
  forget()
  expect([prompt.mock.calls.length, vi.mocked(toast).mock.lastCall]).toEqual([0, ['剧本：未连接，未发送']])
  await repairPlugin(store, failing)
  expect(prompt).toHaveBeenCalledOnce()
})
