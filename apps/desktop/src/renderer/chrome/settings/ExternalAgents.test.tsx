import type { TokenRequest } from '@picreation/kernel/shared/admin'
import { inPlaceOf, type ModeSet } from '@picreation/kernel/shared/agentMode'
import { CALLS, type Session } from '@picreation/kernel/shared/api'
import { ROLES, type Principal, type Scope } from '@picreation/kernel/shared/auth'
import { catalogue } from '@picreation/kernel/shared/catalogue'
import { PAGE_TOKEN_DAYS, type AgentTokenInfo, type MemberInfo } from '@picreation/kernel/shared/gateway'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { parseArgs } from '@picreation/kernel/shared/rpc'
import { keptAgentTokens, pageAction, pageCaller, Views } from '@picreation/kernel/testing'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { SERVER_RAISE_VERSION, type AgentInstallResult, type LocalPort, type ServerShell, type Shell } from '../../../shared/shell'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { gateway } from '../../gateway'
import { jump } from '../../places/places'
import { PlaceBackContext } from '../../places/stepIn'
import { Store } from '../../store'
import { agentAccessLabel } from './agentTokens'
import { ExternalAgents } from './ExternalAgents'
import { ConfigPort } from './NewAgentToken'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test. The window's focus listeners are kept, for a test to focus it,
// and the gateway stream's, for a test to tell them news.
const { createToken, raiseToken, installAgent, saveSkill, focused, tell } = vi.hoisted(() => {
  const focused = new Set<() => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: () => void) => type === 'focus' && focused.add(listener),
    removeEventListener: (_: string, listener: () => void) => focused.delete(listener),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const listening = new Map<string, Set<(event: { data: string }) => void>>()
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener(channel: string, listener: (event: { data: string }) => void) {
        listening.set(channel, (listening.get(channel) ?? new Set()).add(listener))
      }
      removeEventListener(channel: string, listener: (event: { data: string }) => void) {
        listening.get(channel)?.delete(listener)
      }
    },
  )
  const tell = (channel: string, payload: unknown) => listening.get(channel)?.forEach((heard) => heard({ data: JSON.stringify(payload) }))
  return { createToken: vi.fn(), raiseToken: vi.fn(), installAgent: vi.fn(), saveSkill: vi.fn(), focused, tell }
})
type Management = Pick<Shell['security'], 'agentConnections' | 'disconnectAgent' | 'removeAgent'>
/** Whether the test puts the page in a browser, and which shell capabilities its window exposes. */
const desk = vi.hoisted(() => ({
  browser: false,
  server: undefined as Partial<ServerShell> | undefined,
  marked: true,
  management: undefined as Management | undefined,
}))
vi.mock('../../agent/marked', () => ({ useMarked: () => desk.marked }))
// The desktop app's window, whose shell makes tokens after its native confirmation.
vi.mock(import('../../shell'), async (original) => {
  const local = {
    get security() {
      return { createToken, raiseToken, installAgent, ...desk.management }
    },
    saveSkill,
    localPort: () => new Promise(() => undefined),
  }
  return {
    ...(await original()),
    get shell() {
      return (desk.browser ? undefined : local) as never
    },
    get serverShell() {
      return desk.server as never
    },
  }
})
afterEach(() => {
  desk.browser = false
  desk.server = undefined
  desk.marked = true
  desk.management = undefined
})
const toasted = vi.hoisted(() => vi.fn())
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: toasted }))
const skillDownload = vi.hoisted(() => vi.fn())
vi.mock(import('../../actions/files'), () => ({ download: skillDownload }))

beforeEach(() => {
  vi.spyOn(api, 'agentModesHere').mockResolvedValue({})
})

/**
 * 外部 Agent in the desktop app, a step into its place, whose head's 返回 is the last of
 * `backs` the page gave it.
 */
async function section(backs: (() => void)[] = [], scopes: Scope[] = [], tokens: Principal[] = []) {
  vi.spyOn(api, 'devices').mockResolvedValue(tokens)
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    preferences: defaultPreferences('1.0.0'),
    app: { version: '1.0.0' },
    agents: [],
    principal: { scopes },
  }
  const shown = mount(
    <PlaceBackContext value={(go) => (backs.push(go), () => undefined)}>
      <ExternalAgents store={new Store(session as unknown as Session, { state: 'idle' })} />
    </PlaceBackContext>,
  )
  await shown.settle()
  return shown
}

it('in a browser, gives each skill as a zip of its whole folder', async () => {
  desk.browser = true
  const shown = await section()
  for (const title of ['PiCreation 基础操作', '场景起草', '文字分镜', '连续性检查']) await shown.click(`下载「${title}」`)
  const names = ['picreation', 'picreation-scene-draft', 'picreation-shot-list', 'picreation-continuity']
  expect(skillDownload.mock.calls).toEqual(names.map((name) => [`skills/${name}.zip`, `${name}.zip`]))
})

it.each<[string, AgentInstallResult, string[]]>([
  ['is saved', { state: 'installed', kept: [] }, ['已保存 Skill']],
  [
    'stays, as it is not the app’s',
    { state: 'installed', kept: ['picreation'] },
    ['Skill「picreation」与应用版本不同，已保留。删除后重新保存可更新'],
  ],
  ['cannot be written', { state: 'conflict', kind: 'denied', path: '/usr' }, ['无法写入 /usr，未改动。检查路径和权限后重试']],
  // Never to move it away: it may be the folder of their projects.
  ['has its name taken', { state: 'conflict', kind: 'occupied', path: '/a' }, ['/a 已存在，但不是 Skill，未改动。换个位置保存']],
  ['goes nowhere, as they cancelled', { state: 'cancelled' }, []],
])('in the desktop app, saves a skill where the person picks, and says so when it %s', async (_, result, words) => {
  saveSkill.mockResolvedValue(result)
  toasted.mockClear()
  const shown = await section()
  await shown.click('保存「场景起草」')
  expect(saveSkill).toHaveBeenLastCalledWith('picreation-scene-draft')
  expect(toasted.mock.calls.flat()).toEqual(words)
})

it('创建访问令牌 without a name is greyed, with a tip that says to name it first', async () => {
  const shown = await section()
  const tipped = () => shown.tagged('button').filter((b) => b['data-tip'] === '先填写名称')
  expect(tipped()).toEqual([expect.objectContaining({ 'aria-disabled': 'true', 'aria-description': '先填写名称' })])
  await shown.type('令牌名称', 'Claude Code')
  expect(tipped()).toEqual([])
})

it('explains when an agent with no project allowance asks again, without promising a prompt for every spend', async () => {
  const shown = await section([], [...ROLES.owner])
  expect(shown.text()).toContain('每个任务首次花钱先问你')
  expect(shown.text()).toContain('「全部放行」下不询问，也不限额')
  await shown.click('仅查看')
  expect(shown.text()).not.toContain('每个任务首次花钱先问你')
})

it('a token is not asked for until it has a name', async () => {
  const shown = await section()
  await shown.click('创建访问令牌')
  expect(createToken).not.toHaveBeenCalled()
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('创建访问令牌')
  expect(createToken).toHaveBeenCalledWith(expect.objectContaining({ name: 'Claude Code' }))
})

it.each<[MemberInfo['role'], Scope[]]>([
  ['owner', ['view', 'edit', 'run', 'own', 'admin']],
  ['member', ['view', 'edit', 'run', 'own']],
])('a new token for the %s role reaches all they do unless they choose less', async (role, scopes) => {
  const shown = await section([], scopes)
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('创建访问令牌')
  expect(createToken).toHaveBeenLastCalledWith(expect.objectContaining({ scopes }))
  expect(agentAccessLabel(scopes, role)).toBe('全部')
})

it('the place’s 返回 on a token just made keeps the token on screen and says to copy it before 完成', async () => {
  createToken.mockResolvedValue({ token: 'pc-shown-once' })
  const backs: (() => void)[] = []
  const shown = await section(backs)
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('创建访问令牌')
  await shown.settle(() => backs.at(-1)?.())
  expect(toasted).toHaveBeenCalledWith('访问令牌只显示这一次，复制后点「完成」')
  expect(shown.text()).toContain('pc-shown-once')
})

it('installs into a coding agent with what the form grants, asks for no name, and lists the token it made', async () => {
  installAgent.mockResolvedValue({ state: 'installed', kept: [] })
  const shown = await section([], [...ROLES.owner])
  await shown.click('仅查看')
  const list = vi.mocked(api.devices).mockClear()
  await shown.click('安装到 Codex')
  expect(installAgent).toHaveBeenCalledWith({ client: 'codex', scopes: ['view'] })
  expect(shown.text()).toContain('已安装，重启 Codex 后生效')
  expect(list).toHaveBeenCalledOnce()
})

it.each<[string, AgentInstallResult, string]>([
  [
    'which skills it kept',
    { state: 'installed', kept: ['picreation', 'mine'] },
    'Skill「picreation」「mine」与应用版本不同，已保留。删除后重新安装可更新',
  ],
  [
    'that the token before could not be revoked',
    { state: 'installed', kept: [], unrevoked: true },
    '旧访问令牌撤销失败，请在「已发出的令牌」中撤销',
  ],
  [
    'what stopped it and what helps',
    { state: 'conflict', kind: 'taken', path: '~/.claude.json' },
    '~/.claude.json 里已有名为 picreation 的连接，未改动。删除它后重试',
  ],
])('says after an install %s', async (_, result, words) => {
  installAgent.mockResolvedValue(result)
  const shown = await section()
  await shown.click('安装到 Claude Code')
  expect(shown.text()).toContain(words)
})

/** The desktop's public replies; a window without these three calls can still install. */
function managed() {
  const controls = {
    agentConnections: vi.fn<Management['agentConnections']>().mockResolvedValue({ codex: 'connected', 'claude-code': 'connected' }),
    disconnectAgent: vi.fn<Management['disconnectAgent']>(),
    removeAgent: vi.fn<Management['removeAgent']>(),
  }
  desk.management = controls
  return controls
}

it('disconnects only the chosen client, keeping its configuration and letting it reconnect with the current grants', async () => {
  const { agentConnections, disconnectAgent } = managed()
  disconnectAgent.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const shown = await section([], [...ROLES.owner])
  await shown.type('每个项目额度', '0')
  await shown.click('断开 Codex')
  expect(shown.said()).toContain('断开 Codex')
  agentConnections.mockResolvedValueOnce({ codex: 'disconnected', 'claude-code': 'connected' })
  await shown.click('断开 Codex')
  expect(disconnectAgent.mock.calls).toEqual([['codex'], ['codex']])
  expect(shown.text()).toContain('保留了配置和 Skill')
  expect(shown.said()).not.toContain('断开 Codex')
  expect(shown.said()).toContain('断开 Claude Code')
  await shown.click('仅查看')
  installAgent.mockReset().mockResolvedValue({ state: 'installed', kept: [] })
  await shown.click('重新接入 Codex')
  expect(installAgent).toHaveBeenCalledExactlyOnceWith({ client: 'codex', scopes: ['view'] })
  expect(shown.said()).toContain('断开 Codex')
})

it('keeps Skill removal opt-in for each attempt and gives the backup path only after the native confirmation', async () => {
  const { agentConnections, removeAgent } = managed()
  removeAgent.mockResolvedValueOnce({ state: 'cancelled' }).mockResolvedValueOnce({
    state: 'removed',
    kept: [],
    backup: '~/.claude.json.before-picreation',
  })
  const shown = await section()
  await shown.click('移除 Codex 连接')
  await shown.click('同时移除 Skill')
  await shown.click('取消移除 Codex')
  expect(removeAgent).not.toHaveBeenCalled()
  await shown.click('移除 Claude Code 连接')
  await shown.click('同时移除 Skill')
  await shown.click('继续移除 Claude Code')
  expect(shown.text()).not.toContain('已移除')
  agentConnections.mockResolvedValue({ codex: 'connected', 'claude-code': 'absent' })
  await shown.click('移除 Claude Code 连接')
  await shown.click('继续移除 Claude Code')
  expect(removeAgent.mock.calls).toEqual([[{ client: 'claude-code', skills: true }], [{ client: 'claude-code', skills: false }]])
  expect(shown.text()).toContain('重启 Claude Code 后生效')
  expect(shown.text()).toContain('备份：~/.claude.json.before-picreation')
  expect(shown.said()).toContain('接入 Claude Code')
  expect(shown.said()).toContain('移除 Codex 连接')
})

it('names a modified Skill left in place and warns that removing the connection did not revoke the token', async () => {
  const { agentConnections, removeAgent } = managed()
  agentConnections.mockResolvedValueOnce({ codex: 'disconnected', 'claude-code': 'absent' })
  removeAgent.mockResolvedValue({ state: 'removed', kept: ['picreation-shot-list'], unrevoked: true })
  const shown = await section()
  agentConnections.mockResolvedValue({ codex: 'absent', 'claude-code': 'absent' })
  await shown.click('移除 Codex 连接')
  await shown.click('同时移除 Skill')
  await shown.click('继续移除 Codex')
  expect(shown.text()).toContain('已保留 Skill「picreation-shot-list」')
  expect(shown.text()).toContain('请在「已发出的令牌」中撤销')
  expect(shown.text()).not.toContain('备份：')
})

it('shows the path that blocked removal without suggesting that the person delete a different connection', async () => {
  const { removeAgent } = managed()
  removeAgent.mockResolvedValue({ state: 'conflict', kind: 'taken', path: 'work/config.toml' })
  const shown = await section()
  await shown.click('移除 Codex 连接')
  await shown.click('继续移除 Codex')
  expect(shown.text()).toContain('work/config.toml')
  expect(shown.text()).toContain('未改动')
  expect(shown.text()).not.toContain('删除它后重试')
  expect(shown.said()).toContain('断开 Codex')
})

it('offers to retry revocation even when the connection may already have been removed', async () => {
  const { agentConnections, disconnectAgent, removeAgent } = managed()
  removeAgent.mockResolvedValue({ state: 'conflict', kind: 'unconfirmed', path: 'work/config.toml' })
  const shown = await section()
  await shown.click('移除 Codex 连接')
  await shown.click('继续移除 Codex')
  expect(shown.text()).toContain('连接可能已移除')
  expect(shown.text()).toContain('可在「已发出的令牌」中撤销')
  expect(shown.text()).not.toContain('未改动')
  expect(shown.said()).toContain('断开 Codex')
  agentConnections.mockResolvedValueOnce({ codex: 'unrevoked', 'claude-code': 'absent' })
  await shown.settle(() => focused.forEach((read) => read()))
  expect(shown.text()).toContain('撤销未保存')
  expect(shown.said()).toContain('移除 Codex 连接')
  expect(shown.said()).toContain('重新接入 Codex')
  disconnectAgent.mockResolvedValue(true)
  agentConnections.mockResolvedValue({ codex: 'absent', 'claude-code': 'absent' })
  await shown.click('重试断开 Codex')
  expect(disconnectAgent).toHaveBeenCalledExactlyOnceWith('codex')
  expect(shown.said()).toContain('接入 Codex')
  expect(shown.text()).not.toContain('撤销未保存')
})

it('offers to keep the skills when they live behind a link, without calling it broken', async () => {
  const { removeAgent } = managed()
  removeAgent.mockResolvedValue({ state: 'conflict', kind: 'link', path: 'work/skills' })
  const shown = await section()
  await shown.click('移除 Codex 连接')
  await shown.click('同时移除 Skill')
  await shown.click('继续移除 Codex')
  expect(shown.text()).toContain('work/skills')
  expect(shown.text()).toContain('保留 Skill 后重试')
  expect(shown.text()).not.toContain('失效的链接')
})

it('offers no destructive controls for a conflicting configuration and never echoes a raw IPC failure', async () => {
  const { agentConnections, disconnectAgent } = managed()
  agentConnections.mockResolvedValue({ codex: 'conflict', 'claude-code': 'connected' })
  disconnectAgent.mockRejectedValue(new Error('private client configuration'))
  const shown = await section()
  expect(shown.said()).not.toContain('断开 Codex')
  expect(shown.said()).not.toContain('移除 Codex 连接')
  await shown.click('断开 Claude Code')
  expect(shown.text()).not.toContain('private client configuration')
  expect(shown.text()).toContain('断开未完成')
})

it('rechecks local connections on focus and never offers stale removal after a failed read', async () => {
  const { agentConnections } = managed()
  const first = Promise.withResolvers<Awaited<ReturnType<Management['agentConnections']>>>()
  agentConnections.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('unavailable'))
  const shown = await section()
  expect(shown.said()).not.toContain('移除 Codex 连接')
  await shown.settle(() => focused.forEach((read) => read()))
  await shown.settle(() => first.resolve({ codex: 'connected', 'claude-code': 'connected' }))
  expect(shown.text()).toContain('无法读取本机连接')
  expect(shown.said()).not.toContain('移除 Codex 连接')
  await shown.click('重新读取本机连接')
  expect(shown.said()).toContain('移除 Codex 连接')
})

it('never manages local installations from a browser or a server project', async () => {
  const { agentConnections } = managed()
  desk.browser = true
  const browser = await section()
  expect(browser.text()).toContain('picreation-kernel tokens create')
  desk.browser = false
  const server = await memberSection()
  expect(server.said()).toContain('创建访问令牌')
  expect(server.said()).not.toContain('接入 Codex')
  expect(agentConnections).not.toHaveBeenCalled()
})

it('lists a token that could not be revoked as it is from then on, and says why it was not', async () => {
  const token: Principal = { id: 't1', name: 'Codex', kind: 'agent', scopes: ['view'], createdAt: 1, expiresAt: null }
  vi.spyOn(api, 'devices')
    .mockResolvedValueOnce([token])
    .mockResolvedValueOnce([{ ...token, expiresAt: 0 }])
  vi.spyOn(console, 'error').mockReturnValue()
  vi.spyOn(api, 'revokeDevice').mockRejectedValue(new Error('磁盘已满'))
  const shown = await section()
  await shown.click('撤销')
  await shown.click('确认撤销')
  expect([toasted.mock.lastCall, shown.text()]).toEqual([['磁盘已满'], expect.stringContaining('已过期')])
})

it.each<[string, LocalPort | null, string]>([
  ['in a browser, nothing', null, ''],
  ['on the port asked for, nothing', { port: 47620, asked: 47620, listening: 47620 }, ''],
  [
    'on the next free port, that its port is this launch’s only',
    { port: 47620, asked: 47620, listening: 47621 },
    '端口配置里是临时端口 47621，应用恢复 47620 后需重新安装或改回。端口 47620 被占用',
  ],
  ['on the next free port the user just set as the port, nothing', { port: 47621, asked: 47620, listening: 47621 }, ''],
  [
    'once the user set another port, that the next launch moves there',
    { port: 47700, asked: 47620, listening: 47620 },
    '端口配置里是当前端口 47620。重新打开应用后改用 47700，需重新安装或改成新端口。',
  ],
])('says of an HTTP config’s port, %s', (_, local, words) => {
  expect(renderToStaticMarkup(<ConfigPort local={local} />).replaceAll(/<[^>]*>/g, '')).toBe(words)
})

/** 外部 Agent of a person on a server, whose gateway keeps `tokens`. */
async function memberSection(tokens: AgentTokenInfo[] = [], role: MemberInfo['role'] = 'member') {
  vi.spyOn(gateway, 'agentTokens.list').mockResolvedValue(tokens)
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    plugins: { plugins: [] },
    preferences: defaultPreferences('1.0.0'),
    app: { version: '1.0.0' },
    agents: [],
    principal: { scopes: [...ROLES[role]], account: MINE.account },
    server: { name: '机房', role },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const shown = mount(<ExternalAgents store={store} />)
  await shown.settle()
  return { ...shown, store }
}

const DAY = 24 * 60 * 60 * 1000
const MINE: AgentTokenInfo = {
  id: 't1',
  account: 'b'.repeat(16),
  name: '我的 Cursor',
  scopes: ['view', 'edit'],
  createdAt: 1,
  expiresAt: null,
}

async function offerToken(store: Store, request: TokenRequest) {
  const views = new Views({
    present: (_, account, scope) => (!account || account === MINE.account) && scope !== 'admin',
    emit: ({ target }) => {
      if (target.kind === 'place') jump(store, target)
    },
  })
  views.report('page', { viewport: { x: 0, y: 0, width: 620, height: 480, zoom: 1 }, selection: [], focused: true })
  await act(async () => {
    await pageAction(
      catalogue({}).find((entry) => entry.id === 'agentTokens.create')!,
      [request],
      pageCaller(MINE.account),
      views,
    )
  })
}

it('a member can review a draft, create it on their own page and see the token only until 完成', async () => {
  const made = vi.spyOn(gateway, 'agentTokens.create').mockResolvedValue({ token: 'shown-once', info: MINE, mcp: { projects: [] } })
  const shown = await memberSection()
  const request: TokenRequest = {
    name: 'Studio',
    kind: 'agent',
    scopes: ['view', 'edit', 'run'],
    ttlMs: 7 * DAY,
    limits: { allowance: { amount: 2, currency: 'USD' } },
  }
  await offerToken(shown.store, request)
  expect(shown.valueOf('令牌名称')).toBe('Studio')
  expect(shown.valueOf('每个项目额度')).toBe('2')
  await shown.click('创建访问令牌')
  expect(made).not.toHaveBeenCalled()
  await shown.click('创建')
  expect(made).toHaveBeenCalledExactlyOnceWith(request)
  expect(shown.text()).toContain('shown-once')
  await shown.click('完成')
  expect(shown.text()).not.toContain('shown-once')
  expect(JSON.stringify(shown.store.state)).not.toContain('shown-once')
})

it.each([false, true])('a desktop draft keeps custom scopes and the term the server permits (marked: %s)', async (marked) => {
  desk.marked = marked
  const made = vi.fn().mockResolvedValue(null)
  desk.server = { version: SERVER_RAISE_VERSION, createToken: made }
  const shown = await memberSection()
  const grant = { name: 'Studio', kind: 'agent' as const, scopes: ['view', 'own'] satisfies Scope[] }
  await offerToken(shown.store, { ...grant, ttlMs: 40 * DAY })
  expect(shown.text()).toContain('查看、个人')
  expect(made).not.toHaveBeenCalled()
  await shown.click('创建访问令牌')
  expect(made).toHaveBeenCalledExactlyOnceWith({ ...grant, ttlDays: marked ? 40 : PAGE_TOKEN_DAYS })
})

it('a member on a server in a browser sees their own tokens', async () => {
  const shown = await memberSection([MINE])
  expect(shown.text()).toContain('我的 Cursor')
})

it('a member on a server in a browser makes a token for 30 days once they confirm it in the page with 创建', async () => {
  const made = vi.spyOn(gateway, 'agentTokens.create').mockResolvedValue({ token: 'pa_shown_once', info: MINE, mcp: { projects: [] } })
  const shown = await memberSection()
  await shown.type('令牌名称', 'Claude Code')
  await shown.type('每个项目额度', '5')
  await shown.click('创建访问令牌')
  expect([made.mock.calls.length, shown.text().includes('创建访问令牌「Claude Code」')]).toEqual([0, true])
  expect(shown.text()).toContain('权限全部')
  await shown.click('创建')
  expect(made).toHaveBeenCalledWith(expect.objectContaining({ name: 'Claude Code', ttlMs: 30 * 24 * 60 * 60 * 1000 }))
  expect(shown.text()).toContain('pa_shown_once')
})

it('the tokens are read again as the window comes back into focus, so each says when it was last used', async () => {
  // The sections the tests before mounted stay, and would read too.
  focused.clear()
  const shown = await memberSection([MINE])
  const list = vi.mocked(gateway['agentTokens.list'])
  list.mockClear().mockResolvedValue([{ ...MINE, lastSeen: Date.now() }])
  await shown.settle(() => focused.forEach((listener) => listener()))
  expect(list).toHaveBeenCalledOnce()
  expect(shown.text()).not.toContain('尚未使用')
})

it('a member’s list follows the gateway’s news of their own tokens, made or revoked elsewhere, and of no one else’s', async () => {
  const shown = await memberSection([MINE])
  await shown.settle(() => tell('agentTokens', { account: 'c'.repeat(16), tokens: [] }))
  expect(shown.text()).toContain('我的 Cursor')
  await shown.settle(() => tell('agentTokens', { account: MINE.account, tokens: [{ ...MINE, id: 't2', name: '新的 Claude Code' }] }))
  expect([shown.text().includes('我的 Cursor'), shown.text().includes('新的 Claude Code')]).toEqual([false, true])
})

it('a token shown once that is revoked on another device gives way to 已在其他设备撤销 with 完成', async () => {
  const made = { ...MINE, id: 't9', name: 'Claude Code' }
  vi.spyOn(gateway, 'agentTokens.create').mockResolvedValue({ token: 'pa_shown_once', info: made, mcp: { projects: [] } })
  const shown = await memberSection()
  await shown.type('令牌名称', 'Claude Code')
  await shown.type('每个项目额度', '5')
  await shown.click('创建访问令牌')
  await shown.click('创建')
  await shown.settle(() => tell('agentTokens', { account: MINE.account, tokens: [made] }))
  const listed = shown.text().includes('pa_shown_once')
  await shown.settle(() => tell('agentTokens', { account: MINE.account, tokens: [] }))
  expect([listed, shown.text().includes('pa_shown_once'), shown.text().includes('已在其他设备撤销')]).toEqual([true, false, true])
  await shown.click('完成')
  expect(shown.text()).toContain('新建访问令牌')
})

it.each([
  ['without an allowance', '', '先填写额度'],
  ['with an allowance not above 0', '0', '额度需大于 0'],
])('in a browser, 创建访问令牌 for 可生成 %s is greyed with a tip, and says nothing more when pressed', async (_, typed, tip) => {
  const shown = await memberSection()
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('可生成')
  await shown.type('每个项目额度', typed)
  // Read as they are now: the page changes the same attributes in place.
  const state = () => ({
    tipped: shown.tagged('button').flatMap((b) => (b['data-tip'] === tip ? [b['aria-disabled']] : [])),
    invalid: shown.tagged('input').find((i) => i['aria-label'] === '每个项目额度')?.['aria-invalid'],
  })
  const before = state()
  toasted.mockClear()
  await shown.click('创建访问令牌')
  const pressed = [...toasted.mock.calls]
  await shown.type('每个项目额度', '5')
  expect([before, pressed, state()]).toEqual([{ tipped: ['true'], invalid: true }, [], { tipped: [], invalid: undefined }])
})

/** 外部 Agent of a member's page on a server in the desktop app, once a token is made there whose MCP starts at `origin`. */
async function madeOnServer(origin: string) {
  const made = vi.fn().mockResolvedValue({
    token: 'pa_shown_once',
    info: MINE,
    mcp: { origin, projects: [{ id: 'p1', name: '海报', path: '/p/0123456789abcdef/mcp' }] },
  })
  desk.server = { version: 2, createToken: made }
  createToken.mockClear()
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}')))
  const shown = await memberSection()
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('创建访问令牌')
  return { shown, made }
}

it('a member on a server in the desktop app makes a token through its shell, which shows the config of their project', async () => {
  const { shown, made } = await madeOnServer('https://gpu.example.com')
  expect(made).toHaveBeenCalledWith(expect.objectContaining({ name: 'Claude Code', kind: 'agent' }))
  expect(createToken).not.toHaveBeenCalled()
  expect(shown.text()).toContain('https://gpu.example.com/p/0123456789abcdef/mcp --header "Authorization: Bearer pa_shown_once"')
})

it('a desktop app the server has not marked says what it may before anything is typed, and asks for no more', async () => {
  desk.marked = false
  const made = vi.fn().mockResolvedValue(null)
  desk.server = { version: 6, createToken: made }
  const shown = await memberSection()
  expect(shown.text()).toContain('创建的访问令牌最长 30 天有效')
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('创建访问令牌')
  expect(made).not.toHaveBeenCalled()
  await shown.type('每个项目额度', '5')
  await shown.click('创建访问令牌')
  expect(made).toHaveBeenCalledWith(expect.objectContaining({ ttlDays: 30, limits: { allowance: { amount: 5, currency: 'CNY' } } }))
})

it.each([
  { server: 'on its loopback, reached through SSH', origin: 'http://127.0.0.1:47610', tunnel: true },
  { server: 'at an address of its own', origin: 'https://gpu.example.com:47610', tunnel: false },
])('the config of a server $server says whether its client needs its own SSH tunnel', async ({ origin, tunnel }) => {
  const { shown } = await madeOnServer(origin)
  expect(shown.text().includes('ssh -N -L 47610:127.0.0.1:47610 <服务器的 SSH 地址>')).toBe(tunnel)
})

/** An agent token that reaches less than 「全部」, as every one made before there was one. */
const OLD: Principal = { id: 't1', name: 'Codex', kind: 'agent', scopes: ['view', 'edit', 'run'], createdAt: 1, expiresAt: null }

it.each([
  ['raised once the person allowed it natively', true, 2],
  ['left as it is when they cancel', false, 1],
])('says that a token reaches less than 「全部」, which at one press is %s', async (_, allowed, reads) => {
  raiseToken.mockReset().mockResolvedValue(allowed)
  const shown = await section([], [...ROLES.owner])
  const list = vi.mocked(api.devices).mockClear().mockResolvedValue([OLD])
  await shown.settle(() => focused.forEach((read) => read()))
  await shown.click('改为「全部」')
  expect([raiseToken.mock.calls, list.mock.calls.length]).toEqual([[['t1']], reads])
})

const limits = { allowance: { amount: 5, currency: 'CNY' } }
type Grants = Pick<TokenRequest, 'scopes' | 'ttlMs' | 'limits'>

async function issued(grants: Grants, onPage = false) {
  const { tokens, close } = await keptAgentTokens((message) => expect.fail(message))
  onTestFinished(close)
  const { info } = await tokens.add(MINE.account, { name: 'Codex', kind: 'agent', ...grants }, onPage)
  return { tokens, info }
}

it.each<[string, Grants, string]>([
  ['a read-only token', { scopes: ['view'], ttlMs: DAY }, '要设额度'],
  ['an editing token', { scopes: ['view', 'edit'], ttlMs: DAY }, '要设额度'],
  ['a permanent token', { scopes: [...ROLES.editor], ttlMs: null, limits }, '最长'],
  ['a long-lived token', { scopes: [...ROLES.editor], ttlMs: (PAGE_TOKEN_DAYS + 1) * DAY, limits }, '最长'],
])('in a browser, offers a new token instead of a refused raise for %s', async (_, grants, reason) => {
  desk.browser = true
  desk.marked = false
  const { tokens, info } = await issued(grants, !grants.limits)
  await expect(tokens.raise(info.account, info.id, { kind: 'browser' })).rejects.toThrow(reason)
  const shown = await memberSection([info])
  expect(shown.said()).not.toContain('改为「全部」')
  expect(shown.text()).toContain(`请新建有额度、${PAGE_TOKEN_DAYS} 天内到期的令牌`)
  expect(shown.said()).toContain('创建访问令牌')
})

it('raises a funded token on a server’s page only after confirmation and refreshes its grant', async () => {
  desk.browser = true
  desk.marked = false
  const { tokens, info } = await issued({ scopes: [...ROLES.editor], ttlMs: PAGE_TOKEN_DAYS * DAY, limits }, true)
  const shown = await memberSection([info])
  vi.mocked(gateway['agentTokens.list']).mockImplementation(async () => tokens.of(info.account))
  const raise = vi.spyOn(gateway, 'agentTokens.raise').mockImplementation(async (id) => {
    await tokens.raise(info.account, id, { kind: 'browser' })
  })
  await shown.click('改为「全部」')
  expect(shown.text()).toContain('它将能以你的身份做你能做的所有事')
  await shown.click('取消')
  await shown.click('改为「全部」')
  expect(raise).not.toHaveBeenCalled()
  await shown.click('确认更改')
  expect(raise).toHaveBeenCalledWith(info.id)
  await act(async () => {
    await raise.mock.results[0]!.value
  })
  expect(shown.text()).toContain('Codex全部')
  expect(shown.said()).not.toContain('改为「全部」')
})

it.each([false, true])('only offers a permanent token to a trusted desktop dialog (marked: %s)', async (marked) => {
  desk.browser = true
  desk.marked = marked
  const native = vi.fn().mockResolvedValue(false)
  desk.server = { version: SERVER_RAISE_VERSION, raiseToken: native }
  const { info } = await issued({ scopes: [...ROLES.editor], ttlMs: null })
  const shown = await memberSection([info])
  expect(shown.said().includes('改为「全部」')).toBe(marked)
  if (marked) await shown.click('改为「全部」')
  expect(native.mock.calls).toEqual(marked ? [[info.id]] : [])
})

it.each<[MemberInfo['role'], string, boolean]>([
  ['member', '全部', false],
  ['owner', '自定义权限', true],
])('labels and offers to raise a token with own but not admin according to its %s account', async (role, label, canRaise) => {
  desk.browser = true
  desk.marked = false
  const { info } = await issued({ scopes: [...ROLES.member], ttlMs: DAY, limits })
  const shown = await memberSection([info], role)
  expect(shown.text()).toContain(`Codex${label}`)
  expect(shown.said().includes('改为「全部」')).toBe(canRaise)
})

it('has the mode new agents begin with set, never to 全部放行', async () => {
  const saved = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const shown = await section([], [...ROLES.owner])
  expect(shown.said()).not.toContain('全部放行')
  await shown.click('全部审核')
  expect(saved).toHaveBeenCalledWith({ newAgentMode: 'review' })
})

it('refuses a cap of 0 for a task where it was typed, and keeps the cap in force', async () => {
  const saved = vi.spyOn(api, 'savePreferences').mockClear().mockResolvedValue(undefined)
  const shown = await section([], [...ROLES.owner])
  await shown.type('每个任务最多', '0')
  await shown.press('每个任务最多', 'Enter')
  expect([shown.text(), saved.mock.calls]).toEqual([expect.stringContaining('需为大于 0 的金额，仍按 1 USD 计。'), []])
})

it('shows project overrides on both sides of the kernel’s limit for a single read', async () => {
  const tokens = Array.from({ length: 101 }, (_, i) => ({ ...OLD, id: `t${i}`, name: `Codex ${i}` }))
  const loose = inPlaceOf({ is: 'bypass' }, undefined)
  vi.mocked(api.agentModesHere).mockImplementation(async (ids) => {
    const [checked] = parseArgs(CALLS.agentModesHere, [ids])
    return Object.fromEntries(checked.filter((id) => id === 't0' || id === 't100').map((id) => [id, loose]))
  })
  const shown = await section([], [...ROLES.owner], tokens)
  expect(shown.text().match(/什么都直接做，不问你，花费也不设上限。/g)).toHaveLength(2)
})

it('offers no mode until a failed read is retried, and then shows the project’s instead of the global one', async () => {
  vi.mocked(api.agentModesHere)
    .mockRejectedValueOnce(new Error('连接已断开'))
    .mockResolvedValue({ t1: inPlaceOf({ is: 'review' }, undefined) })
  const shown = await section([], [...ROLES.owner], [OLD])
  expect(shown.said()).not.toContain('全部放行')
  expect(shown.text()).toContain('无法读取项目模式')
  await shown.click('重新读取')
  expect(shown.text()).toContain('改动先列成计划给你看')
})

it('does not offer the last mode after the token holding the global mode could not be refreshed', async () => {
  const shown = await section([], [...ROLES.owner], [OLD])
  expect(shown.said()).toContain('全部放行')
  vi.spyOn(console, 'error').mockReturnValue()
  vi.mocked(api.devices).mockRejectedValueOnce(new Error('连接已断开'))
  await shown.settle(() => focused.forEach((read) => read()))
  expect(shown.said()).not.toContain('全部放行')
  expect(shown.text()).toContain('无法读取项目模式')
})

it('keeps an idle agent’s new mode set in another window when an older read arrives last', async () => {
  const first = Promise.withResolvers<Record<string, ModeSet>>()
  vi.mocked(api.agentModesHere)
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ t1: inPlaceOf({ is: 'bypass' }, undefined) })
  const on = vi.spyOn(api, 'on').mockClear()
  const shown = await section([], [...ROLES.owner], [OLD])
  expect(shown.said()).not.toContain('全部放行')
  const activity = on.mock.calls.find(([channel]) => channel === 'activity')?.[1]
  await shown.settle(() => {
    activity?.({
      own: { account: 'owner' },
      entry: {
        id: 'changed',
        at: 1,
        actor: 'user',
        kind: 'setting',
        title: '切换「Codex」的模式',
        changes: [{ field: 'agentMode.t1' }],
        outcome: 'done',
      },
    })
  })
  await shown.settle(() => first.resolve({}))
  expect(shown.text()).toContain('什么都直接做，不问你，花费也不设上限。')
})
