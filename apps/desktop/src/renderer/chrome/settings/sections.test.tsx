import { expect, it, vi } from 'vitest'
import type { Contribution, Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import { mount } from '../../fakeDom'
import { useStay } from '../../modal'
import { CANVAS, placeAt, sectionsAt, type Where } from '../../places/places'
import { Store } from '../../store'
import { GROUPS, groupsOf, SECTIONS, sectionsOf, SettingsText } from './sections'

// The sections' components read the page's window and location at import, which unit tests do not have: this is the
// page in a browser on the kernel's machine.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const section = (id: string, group: string, enabled = true): Contribution<'settingsSections'> => ({
  plugin: 'test.notes',
  version: '1.0.0',
  enabled,
  builtIn: false,
  kind: 'settingsSections',
  id,
  data: { name: id, group, intro: '说明。', fields: [] },
})

it('every section id is unique and belongs to a nav group', () => {
  const ids = SECTIONS.map((s) => s.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const s of SECTIONS) expect(GROUPS).toContain(s.group)
})

it("a plugin's section follows the app's, in a group of its own after the app's when the app has none by its name", () => {
  const sections = sectionsOf([section('notes', '扩展'), section('sync', '同步'), section('off', '扩展', false)], [...ROLES.owner], {
    server: true,
    worker: true,
  })
  expect(sections.slice(SECTIONS.length).map((s) => [s.id, s.group])).toEqual([
    ['test.notes.notes', '扩展'],
    ['test.notes.sync', '同步'],
  ])
  expect(groupsOf(sections)).toEqual([...GROUPS, '同步'])
})

it.each<[string, string, string | null, Where, string?]>([
  ['an app section', '请在「设置 › 网络」中修改', '设置 › 网络', { place: 'settings', section: 'network' }],
  [
    'a section of another place, by where it is now',
    '下载失败，可在「设置 › 下载」中重试',
    '模型库 › 下载队列',
    { place: 'models', section: 'downloads' },
    '下载失败，可在「模型库 › 下载队列」中重试',
  ],
  ['a plugin’s section', '令牌见「设置 › sync」', '插件 › sync', { place: 'plugins', section: 'test.notes.sync' }, '令牌见「插件 › sync」'],
  ['a place by its name', '在「模型库」中下载推荐模型', '模型库', { place: 'models', section: 'models' }],
  ['a section of a place', '在「模型库 › 获取模型」中连接浏览器扩展', '模型库 › 获取模型', { place: 'models', section: 'sites' }],
  [
    'a section by the name it had before it was renamed',
    '在「模型库 › 发现」中连接浏览器扩展',
    '模型库 › 获取模型',
    { place: 'models', section: 'sites' },
    '在「模型库 › 获取模型」中连接浏览器扩展',
  ],
  [
    'the section a place opens at, under the place’s name',
    '在「设置 › 模型」中导入',
    '模型库',
    { place: 'models', section: 'models' },
    '在「模型库」中导入',
  ],
  [
    'the place of engines and platforms by its name',
    '请先在「引擎与平台」中填写密钥',
    '引擎与平台',
    { place: 'engines', section: 'engine' },
  ],
  [
    'a section moved into that place, under the place’s name',
    '未安装运行环境：请在「设置 › 运行环境」中安装「Torch」',
    '引擎与平台',
    { place: 'engines', section: 'engine' },
    '未安装运行环境：请在「引擎与平台」中安装「Torch」',
  ],
  ['no section, which stays text', '请在「设置 › 显卡」中查看', null, CANVAS],
])('a place or section a message names opens the place holding it, at it: %s', async (_, text, link, where, shown = text) => {
  const session = { runs: [], contributions: { entries: [section('sync', '同步')] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const page = mount(<SettingsText store={store} text={text} />)
  expect(page.text()).toBe(shown)
  expect(page.said()).toEqual(link ? [link] : [])
  if (link) await page.click(link)
  // A link on the canvas keeps the way back to it.
  expect(store.state.place).toEqual(link ? { ...where, from: CANVAS } : where)
})

it.each([
  ['a viewer, only those that change nothing', ROLES.viewer, {}, ['general', 'keys']],
  ['an editor, the project’s Agent section too, but not personal or admin settings', ROLES.editor, {}, ['general', 'keys', 'agent']],
  [
    'a member, with own and not admin, their own settings and cloud keys too, and no section of the machine’s or a plugin’s',
    ROLES.member,
    {},
    ['general', 'canvas', 'motion', 'new', 'keys', 'agent', 'engine'],
  ],
  [
    'a member on a server their own devices, who the project is shared with, their own agent tokens, and the server’s models, 获取模型 and downloads, too',
    ROLES.member,
    { server: true, worker: true },
    [
      'general',
      'canvas',
      'motion',
      'new',
      'keys',
      'agent',
      'devices',
      'sharing',
      'engine',
      'models',
      'sites',
      'downloads',
      'external-agents',
    ],
  ],
] as const)('a page shows %s', (_, scopes, server, ids) => {
  expect(sectionsOf([section('notes', '扩展')], [...scopes], server).map((s) => s.id)).toEqual(ids)
})

it.each([
  [
    'on a server holds the server’s people, queue and machine, before its project’s kernel runs on the worker',
    { server: true },
    ['members', 'queue', 'server'],
  ],
  ['elsewhere holds nothing', {}, []],
])('the owner’s 成员 %s', (_, on, ids) => {
  expect(sectionsAt({ place: 'members' }, sectionsOf([], [...ROLES.owner], on)).list.map((s) => s.id)).toEqual(ids)
})

it.each([
  [
    'the 模型库 searched for it',
    '没有能运行「SDXL base」的引擎或平台：在「模型库」中查找',
    '模型库',
    { ...placeAt('models'), search: 'SDXL base' },
  ],
  ['any other place as it is', '请先在「引擎与平台」中填写密钥', '引擎与平台', placeAt('engine')],
])('a message about a model opens %s', async (_, text, link, where) => {
  const session = { runs: [], contributions: { entries: [] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const page = mount(<SettingsText store={store} text={text} model="SDXL base" />)
  await page.click(link)
  expect(store.state.place).toEqual({ ...where, from: CANVAS })
})

it('a member’s page on a server shows its downloads too, which every page there may see', () => {
  expect(sectionsOf([], [...ROLES.member], { server: true, worker: true }).map((s) => s.id)).toContain('downloads')
})

it('a link in the words of a page that keeps the window, such as a token shown once, leaves the place as it is', async () => {
  const session = { runs: [], contributions: { entries: [] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const at = placeAt('external-agents')
  store.set({ place: at })
  const refused = vi.fn()
  function Keeps() {
    useStay(refused)
    return <SettingsText store={store} text="客户端经「设置 › 通用」中的本机端口连接" />
  }
  const page = mount(<Keeps />)
  await page.click('设置 › 通用')
  expect([store.state.place, refused.mock.calls.length]).toEqual([at, 1])
})

it('the 模型 tab counts a model two platforms offer once, as the library lists it', () => {
  const platform = (id: string) => ({ id, name: id, plugin: id, ready: true, cloud: true })
  const kontext = (backend: string) => ({ id: 'cloud:flux-kontext-pro', name: 'Kontext', backend, tiers: [], capabilities: [] })
  const session = {
    runs: [],
    contributions: { entries: [] },
    principal: { scopes: ['view', 'own', 'admin'] },
    models: { models: [] },
    backend: { backends: [platform('fal'), platform('bfl')], models: [kontext('fal'), kontext('bfl')], runsOn: {} },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  expect(SECTIONS.find((s) => s.id === 'models')?.count?.(store.state)).toBe(1)
})
