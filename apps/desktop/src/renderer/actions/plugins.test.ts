import type { CatalogPlugin, PluginInfo, Session } from '@picreation/kernel/shared/api'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { toast } from '../toast'
import { catalogOffer, installFromCatalog, updateFromCatalog, type CatalogOffer } from './plugins'

// The page in the desktop app, whose preload set the shell before the page's modules read it at import.
const consentPlugin = vi.hoisted(() => {
  const consent = vi.fn((_id: string) => Promise.resolve(true))
  vi.stubGlobal('window', { picreationShell: { security: { consentPlugin: consent } } })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  return consent
})

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

beforeEach(() => vi.clearAllMocks())

const entry = (id: string, blocked?: string): CatalogPlugin => ({
  id,
  name: '便签本',
  version: '1.0.0',
  size: 1,
  capabilities: [],
  update: false,
  added: [],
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
  capabilities: [],
})

const storeWith = (plugins: PluginInfo[] = []) => {
  const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], plugins: { plugins, problems: [] } }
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
  expect(consentPlugin).not.toHaveBeenCalled()
})

it('a plugin installed from a card that waits for consent is asked about at once', async () => {
  vi.spyOn(api, 'installFromCatalog').mockResolvedValue('便签本')
  const store = storeWith()

  const installing = installFromCatalog(store, 'someone.notes')
  // The kernel's broadcast of its plugins may come after its answer.
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('已安装「便签本」'))
  expect(consentPlugin).not.toHaveBeenCalled()
  store.set({ plugins: { plugins: [plugin('someone.notes', 'needs-consent')], problems: [], allowsUnlisted: false } })
  await installing
  expect(consentPlugin).toHaveBeenCalledWith('someone.notes')
})

it('an update that asks for more is asked about once the page lists the new version, whatever the old one did', async () => {
  vi.spyOn(api, 'updatePlugin').mockResolvedValue('便签本')
  const store = storeWith([plugin('someone.notes', 'active')])

  const updating = updateFromCatalog(store, { id: 'someone.notes', version: '2.0.0' })
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('已将「便签本」更新到 v2.0.0'))
  // The page still lists the old version, which ran without asking.
  expect(store.state.installing.has('someone.notes')).toBe(true)
  const updated = { ...plugin('someone.notes', 'needs-consent'), version: '2.0.0' }
  store.set({ plugins: { plugins: [updated], problems: [], allowsUnlisted: false } })
  await updating
  expect(store.state.installing.has('someone.notes')).toBe(false)
  expect(consentPlugin).toHaveBeenCalledWith('someone.notes')
})
