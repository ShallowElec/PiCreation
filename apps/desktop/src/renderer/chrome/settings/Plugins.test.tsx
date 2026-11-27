import type { CatalogPlugin, PluginCatalogInfo, PluginInfo, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { PluginList } from './Plugins'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const NET = { key: 'net' as const, text: '访问网络：example.com', reason: '读取印章' }

const plugin = (patch: Partial<PluginInfo> = {}): PluginInfo => ({
  id: 'acme.stamp',
  name: '印章',
  version: '1.0.0',
  capabilities: [],
  dir: '/data/installed-plugins/acme.stamp',
  builtIn: false,
  enabled: true,
  state: 'active',
  settings: [],
  credentials: [],
  processes: [],
  ...patch,
})

const entry = (patch: Partial<CatalogPlugin> = {}): CatalogPlugin => ({
  id: 'acme.stamp',
  name: '印章',
  version: '2.0.0',
  size: 2048,
  capabilities: [],
  update: false,
  added: [],
  ...patch,
})

/** The plugins section for `plugins`, the kernel answering `catalog`, once it has. */
async function section(plugins: PluginInfo[], catalog: PluginCatalogInfo = { plugins: [] }, allowsUnlisted = false) {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue(catalog)
  const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], plugins: { plugins, problems: [], allowsUnlisted } }
  const shown = mount(<PluginList store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await shown.settle()
  return shown
}

it.each([
  [true, true],
  [false, false],
])('with unlisted installs allowed %s, installing from a folder is offered %s', async (allowed, offered) => {
  const shown = await section([], { plugins: [] }, allowed)
  expect(shown.said().includes('从文件夹安装…')).toBe(offered)
})

it.each<[string, Partial<PluginInfo>, string]>([
  ['crashed', { state: 'crashed', restartIn: 2_000 }, '已崩溃，2 秒后重启'],
  ['blocked', { state: 'blocked', reason: '会删除文件' }, '已被插件目录封禁 · 会删除文件'],
  ['failed', { state: 'failed', reason: 'this plugin always fails' }, '启动失败 · this plugin always fails'],
  ['waiting for consent in a browser', { state: 'needs-consent' }, 'picreation-kernel plugins consent --data <dir> acme.stamp'],
  [
    'whose program went down',
    { processes: [{ name: 'server', state: 'backoff', lastError: '端口被占用' }] },
    'server · 等待重启 · 端口被占用',
  ],
])('a plugin %s says so, and why', async (_, patch, said) => {
  const shown = await section([plugin(patch)])
  expect(shown.text()).toContain(said)
})

it('an installed plugin the catalog has newer offers the update and says what it asks for beyond what was allowed', async () => {
  const shown = await section([plugin()], {
    plugins: [entry({ installed: '1.0.0', update: true, capabilities: [NET], added: [NET] })],
  })
  expect(shown.said()).toContain('更新到 v2.0.0')
  expect(shown.text()).toContain('v2.0.0 新增权限：访问网络：example.com')
})

it('the catalog’s plugins not on this machine are offered to install, except a blocked one, which says why', async () => {
  const shown = await section([], {
    plugins: [entry({ id: 'acme.new', name: '新插件' }), entry({ id: 'acme.bad', name: '坏插件', blocked: '会删除文件' })],
    generated: '2026-11-20T00:00:00.000Z',
  })
  expect(shown.said().filter((s) => s === '安装')).toHaveLength(1)
  expect(shown.text()).toContain('已封禁：会删除文件')
})
