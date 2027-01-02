import type { AgentState } from '@picreation/kernel/shared/agent'
import type { CatalogPlugin, Contribution, PluginCatalogInfo, PluginInfo, Plugins, Session } from '@picreation/kernel/shared/api'
import { ROLES, type Scope } from '@picreation/kernel/shared/auth'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { placeAt, sectionsAt, type Where } from '../../places/places'
import { PlaceBackContext } from '../../places/stepIn'
import { Store } from '../../store'
import { PluginsPlace } from './Plugins'
import { sectionsOf } from './sections'
import { search } from './settingsIndex'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, a plugin's page listens to it for Escape, and `act` warns
// unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const toasted = vi.hoisted(() => vi.fn())
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: toasted }))

const plugin = (patch: Partial<PluginInfo> = {}): PluginInfo => ({
  id: 'acme.stamp',
  name: '印章',
  version: '1.0.0',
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
  update: false,
  ...patch,
})

const contribution = (kind: string, id: string, data: object): Contribution =>
  ({ plugin: 'acme.stamp', version: '1.0.0', enabled: true, builtIn: false, kind, id, data }) as Contribution

const OWNER: Scope[] = [...ROLES.owner]
const EDITOR: Scope[] = [...ROLES.editor]

interface Page {
  catalog?: PluginCatalogInfo
  allowsUnlisted?: boolean
  scopes?: Scope[]
  agent?: AgentState | null
  entries?: Contribution[]
  backend?: object
  noticed?: boolean
  problems?: Plugins['problems']
}

/** The page's store for `plugins`, with the kernel answering `catalog` and a page whose token holds `scopes`. */
function storeFor(
  plugins: PluginInfo[],
  {
    catalog = { plugins: [] },
    allowsUnlisted = false,
    scopes = OWNER,
    agent = null,
    entries = [],
    backend,
    noticed = true,
    problems = [],
  }: Page = {},
) {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue(catalog)
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    plugins: { plugins, problems, allowsUnlisted },
    contributions: { entries },
    backend: { backends: [], models: [], runsOn: {}, ...backend },
    envs: [],
    principal: { name: '我', kind: 'user', scopes },
    preferences: { agent: { turnCap: { amount: 1, currency: 'USD' } }, pluginsNoticed: noticed },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ agent })
  return store
}

/** The 插件 place at `where`, as the stage shows it, once the catalog has been read. */
async function place(store: Store, where: Where) {
  store.set({ place: where })
  const { list } = sectionsAt(where, sectionsOf(store.state.contributions.entries, OWNER))
  const shown = mount(<PluginsPlace store={store} where={where} sections={list} />)
  await shown.settle()
  return shown
}

const INSTALLED: Where = { place: 'plugins', section: 'plugins' }
const CATALOG: Where = { place: 'plugins', section: 'catalog' }
const PAGE: Where = { place: 'plugins', section: 'plugins', plugin: 'acme.stamp' }

it.each([
  [true, true],
  [false, false],
])('with unlisted installs allowed %s, installing from a folder is offered %s', async (allowed, offered) => {
  const shown = await place(storeFor([], { allowsUnlisted: allowed }), INSTALLED)
  expect(shown.said().includes('从文件夹安装…')).toBe(offered)
})

it('the tabs count the plugins installed and those the catalog offers, and the installed list holds only plugins', async () => {
  const shown = await place(
    storeFor([plugin()], { catalog: { plugins: [entry({ id: 'acme.new' }), entry({ id: 'acme.other' })] } }),
    INSTALLED,
  )
  expect(shown.said().slice(0, 2)).toEqual(['已安装1', '插件目录2'])
  expect(shown.said().filter((name) => name === '印章')).toEqual(['印章'])
})

it('groups installed plugins in reading order by what they declare, even while off, counting each plugin only once', async () => {
  const local = plugin({ id: 'acme.engine', name: '引擎', enabled: false, state: 'off' })
  const service = plugin({ id: 'picreation.comfyui', name: '工作流', enabled: false, state: 'off' })
  const cloud = plugin({
    id: 'acme.cloud',
    name: '平台',
    enabled: false,
    state: 'off',
    credentials: [
      { plugin: 'acme.cloud', key: 'key', title: '密钥', type: 'secret', saved: false, getKeyUrl: 'https://acme.example/keys' },
    ],
  })
  const site = plugin({ id: 'acme.site', name: '模型站' })
  const remote = plugin({ id: 'acme.remote', name: '云服务' })
  const other = plugin({ id: 'acme.other', name: '扩展' })
  const declares = (p: PluginInfo, kind: Contribution['kind']) => ({
    ...contribution(kind, p.id, {}),
    plugin: p.id,
    enabled: p.enabled,
  })
  const store = storeFor([other, remote, site, cloud, service, plugin(), local], {
    entries: [
      declares(local, 'modelFamilies'),
      declares(local, 'backends'),
      declares(service, 'backends'),
      declares(cloud, 'backends'),
      declares(remote, 'backends'),
      declares(site, 'sites'),
      contribution('editSteps', 'stamp', {}),
    ],
    backend: { backends: [{ id: 'remote', plugin: remote.id, name: '云服务', cloud: true, ready: true, offers: {} }] },
  })
  const shown = await place(store, INSTALLED)
  expect(shown.headings()).toEqual(['本地引擎', '推理服务', '云端平台', '模型与下载', '创作工具', '系统与扩展'])
  expect(shown.said().filter((name) => name.startsWith('启用「'))).toEqual([
    '启用「引擎」',
    '启用「工作流」',
    '启用「云服务」',
    '启用「平台」',
    '启用「模型站」',
    '启用「印章」',
    '启用「扩展」',
  ])
  expect(shown.text()).toContain('全部7本地引擎1推理服务1云端平台2模型与下载1创作工具1系统与扩展1')
  await shown.click('云端平台')
  expect(shown.headings()).toEqual(['云端平台'])
  expect(shown.said().filter((name) => name.startsWith('启用「'))).toEqual(['启用「云服务」', '启用「平台」'])
})

it('lists a plugin that provides only model sheets under 模型与下载 and counts its sheets on its page', async () => {
  const store = storeFor([plugin()], { entries: [contribution('modelSheets', 'poster', {})] })
  expect((await place(store, INSTALLED)).headings()).toContain('模型与下载')
  expect((await place(store, PAGE)).text()).toContain('模型资料1')
})

it.each<[string, Partial<PluginInfo>, string[]]>([
  ['crashed', { state: 'crashed', restartIn: 2_000 }, ['已崩溃，2 秒后重启']],
  ['struck off after its crashes', { state: 'struck' }, ['多次崩溃', '插件进程多次崩溃，已停止运行']],
  ['blocked', { state: 'blocked', reason: '会删除文件' }, ['已封禁', '会删除文件']],
  ['failed', { state: 'failed', reason: 'this plugin always fails' }, ['启动失败', 'this plugin always fails']],
])('a plugin %s says so in its row, and why', async (_, patch, said) => {
  const shown = await place(storeFor([plugin(patch)]), INSTALLED)
  for (const part of said) expect(shown.text()).toContain(part)
})

it('a folder that cannot be used says why, and 详情 opens what the system said of it', async () => {
  const [reason, detail] = ['manifest.json 不是有效的 JSON', "Expected property name or '}' in JSON at position 2"]
  const shown = await place(storeFor([], { problems: [{ dir: '/data/plugins/broken', reason, detail }] }), INSTALLED)
  expect([shown.text().includes(reason), shown.text().includes(detail)]).toEqual([true, false])
  await shown.click('详情')
  expect(shown.text()).toContain(detail)
})

it('the page of a plugin that did not start says why, and 详情 opens what the system said of it', async () => {
  const [reason, detail] = ['插件启动失败', "Cannot find package 'left-pad'"]
  const shown = await place(storeFor([plugin({ state: 'failed', reason, detail })]), PAGE)
  expect([shown.text().includes(reason), shown.text().includes(detail)]).toEqual([true, false])
  await shown.click('详情')
  expect(shown.text()).toContain(detail)
})

it('a plugin’s row opens its page, which gives the place’s head the way back to the list', async () => {
  const store = storeFor([plugin()])
  const shown = await place(store, INSTALLED)
  await shown.click('印章')
  expect(store.state.place).toEqual(PAGE)
  const backs: (() => void)[] = []
  shown.show(
    <PlaceBackContext value={(go) => (backs.push(go), () => undefined)}>
      <PluginsPlace store={store} where={store.state.place} sections={sectionsAt(PAGE, sectionsOf([], OWNER)).list} />
    </PlaceBackContext>,
  )
  expect(shown.text()).toContain('/data/installed-plugins/acme.stamp')
  await shown.settle(() => backs.at(-1)?.())
  expect(store.state.place).toEqual(INSTALLED)
})

it.each<[string, boolean, RegExp]>([
  ['in that section while the plugin is on', true, /外观印章的样子。印章样式.*其他设置印章令牌/],
  // The index still lists a turned-off plugin's section, which is not drawn.
  ['with the rest while it is off, as the section is not drawn', false, /^(?!.*外观).*设置印章样式.*印章令牌/],
])('the plugin page lists every setting, the ones a section of its own names %s', async (_, enabled, order) => {
  const store = storeFor(
    [
      plugin({
        enabled,
        settings: [
          {
            plugin: 'acme.stamp',
            key: 'style',
            type: 'choice',
            title: '印章样式',
            options: [{ value: 'round', title: '圆形' }],
            value: 'round',
          },
        ],
        credentials: [{ plugin: 'acme.stamp', key: 'token', type: 'secret', title: '印章令牌', saved: false }],
      }),
    ],
    {
      entries: [
        {
          ...contribution('settingsSections', 'look', { name: '外观', group: '扩展', intro: '印章的样子。', fields: ['style'] }),
          enabled,
        },
      ],
    },
  )
  const text = (await place(store, PAGE)).text()
  expect(text).toMatch(order)
  expect(text.match(/印章样式/g)).toHaveLength(1)
})

it.each<[string, string | undefined, { titled: boolean; img: string[] }]>([
  ['the app’s icon it names', 'globe', { titled: true, img: [] }],
  ['its own icon file', 'icons/look.svg', { titled: true, img: ['plugins/acme.stamp/icons/icons/look.svg'] }],
  ['no icon when it names none', undefined, { titled: false, img: [] }],
])('a plugin’s section on its page is titled with %s', async (_, icon, drawn) => {
  const look = { name: '外观', group: '扩展', intro: '印章的样子。', ...(icon && { icon }) }
  const shown = await place(storeFor([plugin()], { entries: [contribution('settingsSections', 'look', look)] }), PAGE)
  expect(shown.text()).toContain('外观印章的样子。')
  // An icon title holds the app's icon unless it holds the plugin's file.
  const titled = shown.tagged('span').some((a) => a.class === 'icon-title')
  expect({ titled, img: shown.tagged('img').map((a) => a.src) }).toEqual(drawn)
})

it('a plugin’s page slides in beside the list, which stays drawn until it has slid out', async () => {
  const store = storeFor([plugin()])
  const shown = await place(store, INSTALLED)
  await shown.click('印章')
  shown.show(<PluginsPlace store={store} where={store.state.place} sections={sectionsAt(PAGE, sectionsOf([], OWNER)).list} />)
  expect(shown.text()).toMatch(/已安装1.*\/data\/installed-plugins\/acme\.stamp/)
  await shown.fire('animationend', 'leaving')
  expect(shown.text()).not.toContain('已安装1')
})

it('the plugin page lists what the plugin brings: the models its engines run, and each kind with its names', async () => {
  const store = storeFor([plugin()], {
    entries: [contribution('backends', 'stamp', { name: '印章引擎' }), contribution('editSteps', 'cutout', { name: '去背景' })],
    backend: {
      backends: [{ id: 'stamp', name: '印章引擎', plugin: 'acme.stamp', ready: true, offers: {} }],
      models: [
        { id: 'stamp-xl', name: 'Stamp XL', backend: 'stamp', capabilities: [] },
        { id: 'other', name: 'Other', backend: 'elsewhere', capabilities: [] },
      ],
    },
  })
  const text = (await place(store, PAGE)).text()
  expect(text).toContain('可运行的模型1')
  expect(text).toContain('运行位置印章引擎1')
  expect(text).toContain('编辑步骤去背景1')
})

it('a plugin’s setting that settings search finds opens the plugin’s page', async () => {
  const store = storeFor([
    plugin({ credentials: [{ plugin: 'acme.stamp', key: 'token', type: 'secret', title: '印章令牌', saved: false }] }),
  ])
  const [hit] = search('印章令牌', store.state, sectionsAt(INSTALLED, sectionsOf([], OWNER)).list)
  expect(hit?.where).toMatchObject(PAGE)
  const text = (await place(store, hit?.where ?? INSTALLED)).text()
  expect(text).toContain('标识')
  expect(text).toContain('印章令牌')
})

it.each([
  ['a token', '印章令牌', '获取令牌'],
  ['a key', 'API 密钥', '获取密钥'],
])('a plugin’s credential on its page links to where %s is made, by what it gets', async (_, title, name) => {
  const getKeyUrl = 'https://stamp.example/keys'
  const store = storeFor([
    plugin({ credentials: [{ plugin: 'acme.stamp', key: 'token', type: 'secret', title, getKeyUrl, saved: false }] }),
  ])
  expect((await place(store, PAGE)).links()).toContainEqual({ name, href: getKeyUrl })
})

const KEY = [{ plugin: 'acme.stamp', key: 'apiKey', type: 'secret' as const, title: 'API 密钥', saved: false }]

it.each([
  ['a platform’s', true, '密钥'],
  ['a local engine’s', false, '连接'],
])('%s plugin leaves its credentials to its card in 引擎与平台, and its page leads there', async (_, cloud, row) => {
  const store = storeFor([plugin({ credentials: KEY })], {
    backend: { backends: [{ id: 'stamp', name: '印章引擎', plugin: 'acme.stamp', ready: true, cloud, offers: {} }] },
  })
  const shown = await place(store, PAGE)
  expect(shown.text()).not.toContain('API 密钥')
  expect(shown.text()).toContain(row)
  await shown.click('打开引擎与平台')
  expect(store.state.place).toEqual({ place: 'engines', section: 'engine', plugin: 'acme.stamp', from: PAGE })
})

it('a plugin whose program went down says which and why on its page', async () => {
  const shown = await place(storeFor([plugin({ processes: [{ name: 'server', state: 'backoff', lastError: '端口被占用' }] })]), PAGE)
  for (const part of ['server', '待重启', '端口被占用']) expect(shown.text()).toContain(part)
})

it('an installed plugin the catalog has newer offers the update on its page', async () => {
  const store = storeFor([plugin()], { catalog: { plugins: [entry({ installed: '1.0.0', update: true })] } })
  const shown = await place(store, PAGE)
  expect(shown.said()).toContain('更新到 v2.0.0')
})

const ABOUT = { description: '给图片盖上印章。', homepage: 'https://stamp.example', repository: 'https://stamp.example/src' }

it.each<[string, Partial<PluginInfo>, string | undefined, { name: string; href: string }[]]>([
  [
    'what it does, and its homepage and source as links',
    ABOUT,
    '给图片盖上印章。',
    [
      { name: '主页', href: 'https://stamp.example' },
      { name: '源代码', href: 'https://stamp.example/src' },
    ],
  ],
  ['neither when its manifest gives none', {}, undefined, []],
])('a plugin’s page shows %s', async (_, patch, description, links) => {
  const shown = await place(storeFor([plugin(patch)]), PAGE)
  expect(shown.text().includes(ABOUT.description)).toBe(description !== undefined)
  expect(shown.links()).toEqual(links)
})

it('a plugin’s page names its version once, under 版本', async () => {
  const shown = await place(storeFor([plugin()]), PAGE)
  expect(shown.text().match(/v1\.0\.0/g)).toHaveLength(1)
})

it('a plugin’s page opens the list of the mirrors it brings, which its data file names', async () => {
  const mirrors = { plugin: 'acme.stamp', version: '1.0.0', enabled: true, builtIn: false, kind: 'mirrors', id: 'm', data: {} }
  const store = storeFor([plugin()])
  store.set({ contributions: { ...store.state.contributions, entries: [mirrors as unknown as Contribution] } })
  const shown = await place(store, PAGE)
  await shown.click('查看1')
  expect(store.state.place).toEqual({ ...placeAt('network'), from: PAGE })
})

it.each<[string, Partial<PluginInfo>, string]>([
  ['what it does while it runs', ABOUT, 'v1.0.0给图片盖上印章。运行中'],
  ['why it does not run rather than what it does', { ...ABOUT, state: 'failed', reason: '缺少依赖' }, 'v1.0.0缺少依赖启动失败'],
  ['nothing without a description', {}, 'v1.0.0运行中'],
])('a plugin’s row says %s on its second line', async (_, patch, said) => {
  const shown = await place(storeFor([plugin(patch)]), INSTALLED)
  expect(shown.text()).toContain(said)
})

const NOTICE = '第三方插件拥有和应用相同的权限，只安装信任的插件。'

it.each<[string, PluginInfo[], Where, boolean, boolean]>([
  ['a plugin not built in is on', [plugin()], INSTALLED, false, true],
  [
    'a plugin not built in is installed and off, before it is turned on',
    [plugin({ enabled: false, state: 'off' })],
    INSTALLED,
    false,
    true,
  ],
  ['the catalog offers a plugin, which installing turns on', [], CATALOG, false, true],
  ['only built-in plugins are installed', [plugin({ builtIn: true })], INSTALLED, false, false],
  ['the person has read it', [plugin()], INSTALLED, true, false],
])('the notice that third-party plugins have the app’s rights shows when %s: %s', async (_, plugins, where, noticed, shown) => {
  const catalog = { plugins: plugins.length ? [] : [entry({ id: 'acme.new' })] }
  const text = (await place(storeFor(plugins, { noticed, catalog }), where)).text()
  expect(text.includes(NOTICE)).toBe(shown)
})

it('the notice goes once the person has read it, and the kernel keeps that they have', async () => {
  const saved = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const store = storeFor([plugin()], { noticed: false })
  const shown = await place(store, INSTALLED)
  await shown.click('知道了')
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({ pluginsNoticed: true }))
  expect(shown.text()).not.toContain(NOTICE)
})

it('the catalog’s plugins not on this machine are offered to install, except a blocked one, which says why', async () => {
  const shown = await place(
    storeFor([], {
      catalog: {
        plugins: [entry({ id: 'acme.new', name: '新插件' }), entry({ id: 'acme.bad', name: '坏插件', blocked: '会删除文件' })],
        generated: '2026-11-20T00:00:00.000Z',
      },
    }),
    CATALOG,
  )
  expect(shown.said().filter((s) => s === '安装')).toHaveLength(1)
  expect(shown.text()).toContain('已封禁：会删除文件')
})

it('a catalog row says what the plugin does under its name', async () => {
  const catalog = {
    plugins: [entry({ id: 'acme.new', name: '新插件', description: '给图片盖上印章。' })],
    generated: '2026-11-20T00:00:00.000Z',
  }
  const shown = await place(storeFor([], { catalog }), CATALOG)
  expect(shown.text()).toContain('新插件v2.0.0给图片盖上印章。')
})

it.each<[string, () => void, string]>([
  ['while it is read', () => vi.spyOn(api, 'pluginCatalog').mockReturnValue(new Promise(() => undefined)), '正在读取插件目录…'],
  [
    'when it could not be read',
    () => vi.spyOn(api, 'pluginCatalog').mockRejectedValue(new Error('HTTP 404')),
    '无法读取插件目录操作未完成，请重试详情',
  ],
  ['before the kernel has one', () => vi.spyOn(api, 'pluginCatalog').mockResolvedValue({ plugins: [] }), '尚未获取插件目录'],
])('the catalog tab says so %s', async (_, answer, said) => {
  const store = storeFor([])
  answer()
  const shown = await place(store, CATALOG)
  expect(shown.text()).toContain(said)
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
const REPAIR = { repair: { docs: 'https://docs.pix.example', errors: ['平台拒绝了请求（状态码 404）'] } }

it.each<[string, Partial<PluginInfo>, { scopes?: Scope[]; agent?: AgentState | null }, string | undefined]>([
  ['a page that administers plugins, with a provider logged in', REPAIR, { agent: agent(true) }, '让小派修复（预计不超过 US$1.00）'],
  ['with no provider logged in, as the way to log in', REPAIR, { agent: agent(false) }, '先登录模型提供商，再让小派修复'],
  ['no page that may not administer plugins', REPAIR, { scopes: ['view', 'edit', 'run'], agent: agent(true) }, undefined],
  ['no page without the agent', REPAIR, {}, undefined],
])('a plugin that needs repair offers the agent’s repair to %s', async (_, patch, page, offered) => {
  const shown = await place(storeFor([plugin(patch)], page), INSTALLED)
  expect(shown.text()).toContain('待修复')
  expect(shown.text()).toContain('平台拒绝了请求（状态码 404）')
  expect(shown.said().find((s) => s.includes('修复'))).toBe(offered)
})

it('a page that may not administer plugins is shown no plugins', async () => {
  const store = storeFor([plugin(REPAIR)], { scopes: ['view', 'edit', 'run'], agent: agent(true) })
  const { list } = sectionsAt(INSTALLED, sectionsOf([], EDITOR))
  const shown = mount(<PluginsPlace store={store} where={INSTALLED} sections={list} />)
  await shown.settle()
  expect(shown.text()).toBe('')
})

it.each<[string, string, string[]]>([
  ['by name', '印章', ['印章']],
  ['by what it does, case aside', 'WATERMARK', ['水印']],
  ['by its id', 'acme.stamp', ['印章']],
  ['in more than one category', ' ACME. ', ['印章', '水印']],
  ['to nothing, which it says', '没有这个', []],
])('search reaches across categories %s and clearing it restores the chosen one', async (_, query, rows) => {
  const plugins = [plugin(), plugin({ id: 'acme.mark', name: '水印', description: 'Adds a watermark' })]
  const shown = await place(storeFor(plugins, { entries: [contribution('editSteps', 'stamp', {})] }), INSTALLED)
  await shown.click('创作工具')
  const names = () => shown.said().filter((name) => name === '印章' || name === '水印')
  expect(names()).toEqual(['印章'])
  await shown.type('搜索插件', query)
  expect(names()).toEqual(rows)
  expect(shown.text().includes('没有找到插件')).toBe(rows.length === 0)
  await shown.type('搜索插件', '')
  expect(names()).toEqual(['印章'])
})

it('turning a plugin off says which of the project’s cards it stops, and 撤销 turns it on again', async () => {
  const enabled = vi.spyOn(api, 'enablePlugin').mockResolvedValue(undefined as never)
  const store = storeFor([plugin()], {
    backend: {
      backends: [{ id: 'stamp', name: '印章引擎', plugin: 'acme.stamp', ready: true, offers: {} }],
      models: [{ id: 'stamp-xl', name: 'Stamp XL', backend: 'stamp', capabilities: [] }],
    },
  })
  const recipe = {
    ...defaultRecipe({ model: '', tier: '', width: 512, height: 512, count: 1 }, store.state.backend, '灯塔'),
    model: 'stamp-xl',
  }
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320 }
  store.set({ doc: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } })
  const shown = await place(store, INSTALLED)
  toasted.mockClear()
  await shown.click('启用「印章」')
  const [text, , undo] = toasted.mock.calls.at(-1) as [string, number, { label: string; run(): void }]
  undo.run()
  expect({ text, undo: undo.label, sent: enabled.mock.calls }).toEqual({
    text: '已停用「印章」：1 张卡片暂不能生成',
    undo: '撤销',
    sent: [
      ['acme.stamp', false],
      ['acme.stamp', true],
    ],
  })
})

it('turning an edit-step plugin off says which cards lose their edit steps', async () => {
  vi.spyOn(api, 'enablePlugin').mockResolvedValue(undefined as never)
  const store = storeFor([plugin()])
  const recipe = defaultRecipe({ model: '', tier: '', width: 512, height: 512, count: 1 }, store.state.backend, '灯塔')
  const params = {
    name: '灯塔',
    recipe,
    results: [],
    current: 0,
    size: 320,
    steps: [{ id: 's1', on: true, kind: 'acme.stamp:watermark', version: 1, settings: {} }],
  }
  store.set({ doc: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } })
  const shown = await place(store, INSTALLED)
  toasted.mockClear()
  await shown.click('启用「印章」')
  expect(toasted.mock.calls.at(-1)?.[0]).toBe('已停用「印章」：1 张卡片的编辑步骤将缺少')
})

it.each([
  [
    'an engine not installed yet, though its plugin runs',
    { library: { items: [{ kind: 'engine', state: 'available' }] } },
    '提供 MOSS 本地引擎（未安装）',
  ],
  ['an engine that runs', { ready: true }, '提供 MOSS 本地引擎（可用）'],
  ['a server engine that runs for its owner', { machine: SERVER_MACHINE, ready: true }, '提供 MOSS 本地引擎（可用）'],
  ['a platform without a key', { cloud: true, missing: true }, '提供 MOSS 本地引擎（需密钥）'],
])('a plugin providing %s says what it provides and how that stands, not that its process runs', async (_, patch, said) => {
  const store = storeFor([plugin()], {
    backend: { backends: [{ id: 'moss', name: 'MOSS 本地引擎', plugin: 'acme.stamp', offers: {}, ...patch }] },
  })
  const text = (await place(store, INSTALLED)).text()
  expect({ said: text.includes(said), running: text.includes('运行中') }).toEqual({ said: true, running: false })
})
