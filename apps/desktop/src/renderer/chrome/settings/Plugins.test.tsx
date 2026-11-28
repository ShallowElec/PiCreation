import type { AgentState } from '@picreation/kernel/shared/agent'
import type { CatalogPlugin, PluginCatalogInfo, PluginInfo, Session } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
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

const OWNER: Scope[] = ['view', 'edit', 'run', 'manage']

/**
 * The plugins section for `plugins`, the kernel answering `catalog`, once it has, on a page whose token holds `scopes`,
 * with `agent` as the agent's state.
 */
async function section(
  plugins: PluginInfo[],
  catalog: PluginCatalogInfo = { plugins: [] },
  allowsUnlisted = false,
  {
    scopes = OWNER,
    agent = null,
    backends = [],
  }: { scopes?: Scope[]; agent?: AgentState | null; backends?: { plugin: string; cloud?: boolean }[] } = {},
) {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue(catalog)
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    plugins: { plugins, problems: [], allowsUnlisted },
    backend: { backends },
    principal: { name: '我', kind: 'user', scopes },
    preferences: { agent: { turnCap: { amount: 1, currency: 'USD' } } },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ agent })
  const shown = mount(<PluginList store={store} />)
  await shown.settle()
  return Object.assign(shown, { store })
}

it.each([
  [true, true],
  [false, false],
])('with unlisted installs allowed %s, installing from a folder is offered %s', async (allowed, offered) => {
  const shown = await section([], { plugins: [] }, allowed)
  expect(shown.said().includes('从文件夹安装…')).toBe(offered)
})

it.each<[string, Partial<PluginInfo>, string[]]>([
  ['crashed', { state: 'crashed', restartIn: 2_000 }, ['已崩溃，2 秒后重启']],
  ['blocked', { state: 'blocked', reason: '会删除文件' }, ['已被插件目录封禁', '会删除文件']],
  ['failed', { state: 'failed', reason: 'this plugin always fails' }, ['启动失败', 'this plugin always fails']],
  ['waiting for consent in a browser', { state: 'needs-consent' }, ['picreation-kernel plugins consent --data <dir> acme.stamp']],
  [
    'whose program went down',
    { processes: [{ name: 'server', state: 'backoff', lastError: '端口被占用' }] },
    ['server', '等待重启', '端口被占用'],
  ],
])('a plugin %s says so, and why', async (_, patch, said) => {
  const shown = await section([plugin(patch)])
  for (const part of said) expect(shown.text()).toContain(part)
})

const KEY = [{ plugin: 'acme.stamp', key: 'apiKey', type: 'secret' as const, title: 'API 密钥', saved: false }]

it.each([
  ['a platform’s', true, '密钥'],
  ['a local engine’s', false, '连接'],
])('%s plugin leaves its credentials to its card in 引擎与平台, and leads there', async (_, cloud, link) => {
  const shown = await section([plugin({ credentials: KEY })], { plugins: [] }, false, { backends: [{ plugin: 'acme.stamp', cloud }] })
  expect(shown.said()).not.toContain('设置（1）')
  // Kept from going there: the list stays mounted here, where nothing slides it away.
  const go = vi.spyOn(shown.store, 'set').mockImplementation(() => undefined)
  await shown.click(link)
  expect(go).toHaveBeenCalledWith({ place: { place: 'engines', section: 'engine', plugin: 'acme.stamp' } })
})

it('a plugin that is no backend keeps its key in its settings', async () => {
  const shown = await section([plugin({ credentials: KEY })])
  expect(shown.said()).toContain('设置（1）')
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

const agent = (loggedIn: boolean): AgentState => ({
  providers: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      auth: ['api_key'],
      billing: 'metered',
      loggedIn: loggedIn ? 'api_key' : null,
      models: [],
      latest: null,
    },
  ],
  running: [],
  receipts: [],
})
const REPAIR = { repair: { docs: 'https://docs.pix.example', errors: ['平台拒绝了这个请求（HTTP 404）'] } }

it.each<[string, Partial<PluginInfo>, { scopes?: Scope[]; agent?: AgentState | null }, string | undefined]>([
  ['a page that manages plugins, with a provider logged in', REPAIR, { agent: agent(true) }, '让 Agent 修复（预计不超过 US$1.00）'],
  [
    'beside a repair waiting for consent, to propose another',
    { ...REPAIR, update: '0.1.1' },
    { agent: agent(true) },
    '让 Agent 修复（预计不超过 US$1.00）',
  ],
  ['with no provider logged in, as the way to log in', REPAIR, { agent: agent(false) }, '先登录模型提供方，再让 Agent 修复'],
  ['no page that may not manage plugins', REPAIR, { scopes: ['view', 'edit', 'run'], agent: agent(true) }, undefined],
  ['no page without the agent', REPAIR, {}, undefined],
])('a plugin that needs repair offers the agent’s repair to %s', async (_, patch, page, offered) => {
  const shown = await section([plugin(patch)], { plugins: [] }, false, page)
  expect(shown.text()).toContain('需要修复：平台拒绝了这个请求（HTTP 404）')
  expect(shown.said().find((s) => s.includes('修复'))).toBe(offered)
})
