import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dialog } from 'electron'
import type { LanShareState, RemoteState } from '@picreation/kernel/shared/admin'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Shell } from '../shared/shell'
import { confirmInvite, confirmJoin, inviteName, ownAppImage, security } from './remote'

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }))
/** The person's own home folder, as the system has it. */
const person = vi.hoisted(() => ({ home: '/nowhere' }))
vi.mock(import('node:os'), async (original) => ({ ...(await original()), homedir: () => person.home }))

const ask = vi.mocked(dialog.showMessageBox)
const OFF: RemoteState = { enabled: false, host: '0.0.0.0', port: 47600, tls: null, urls: [], networks: {} }
const ON: RemoteState = { ...OFF, enabled: true, urls: ['http://192.168.1.5:47600/'], networks: { 'http://192.168.1.5:47600/': 'Wi-Fi' } }
const TLS = { cert: '/c.pem', key: '/k.pem' }
const LAN_OFF: LanShareState = { enabled: false, port: 47630, urls: [], networks: {} }
const LAN_ON: LanShareState = {
  enabled: true,
  port: 47630,
  urls: ['http://192.168.1.5:47630/'],
  networks: { 'http://192.168.1.5:47630/': 'Wi-Fi' },
}
const ALLOW = { response: 0, checkboxChecked: false }
const CANCEL = { response: 1, checkboxChecked: false }
const LAUNCH = {
  url: 'http://127.0.0.1:47620/mcp',
  command: '/opt/node/bin/node',
  args: ['/opt/kernel/dist/cli.js'],
  dataDir: '/home/a/data',
}

/** What the dialog at `call` described. */
const shown = (call = 0) => (ask.mock.calls[call]?.[0] as { detail: string }).detail

/** The skills as the app ships them. */
const SKILLS = join(import.meta.dirname, '../../../../packages/agent/skills')

/**
 * The calls with an admin channel whose remote access starts as `served`, and share links on the network as `lan`, for
 * a person whose home folder is `home`, and every admin call they made but the reads, of which `heard` is told as it comes.
 * `remote.set` merges its settings in, as the kernel does.
 */
function calls(served: RemoteState, appImage?: string, lan = LAN_OFF, home = '/nowhere', heard?: (name: string) => void) {
  let state = served
  const made: unknown[][] = []
  const installs = new Map<string, string>()
  const admin = vi.fn((name: string, ...args: unknown[]) => {
    if (name === 'remote.get') return Promise.resolve(state)
    if (name === 'lanShare.get') return Promise.resolve(lan)
    if (name === 'tokens.list') return Promise.resolve([{ id: 't1', name: 'Codex', kind: 'agent', scopes: ['view', 'edit'] }])
    if (name === 'tokens.forConfig') {
      const id = installs.get(String(args[0]))
      return Promise.resolve(id ? [{ id, active: true }] : [])
    }
    if (name === 'tokens.create' && typeof args[1] === 'string') installs.set(args[1], 'made')
    if (name === 'tokens.revoke') {
      for (const [config, id] of installs) if (id === (args[0] as { id: string }).id) installs.delete(config)
    }
    made.push([name, ...args])
    heard?.(name)
    if (name === 'remote.set') state = { ...state, ...(args[0] as Partial<RemoteState>) }
    return Promise.resolve(
      name === 'tokens.create' ? { principal: { id: 'made' }, token: 'pc_a_b', mcp: LAUNCH } : { code: '123456', expiresAt: 1, urls: [] },
    )
  })
  return { access: security(admin as never, () => null, { home, env: {}, skillSource: SKILLS }, appImage), made }
}

// In braces, as Vitest calls a function that a hook returns once the test is over, and this one would be the mock.
beforeEach(() => {
  ask.mockReset()
  person.home = '/nowhere'
})

const widening: [string, RemoteState, (s: Shell['security']) => Promise<unknown>, string][] = [
  ['turning remote access on', OFF, (s) => s.setRemote({ enabled: true }), '开启'],
  ['moving it to another port while on', ON, (s) => s.setRemote({ port: 47601 }), '更改'],
  ['serving it with a certificate while on', ON, (s) => s.setRemote({ tls: TLS }), '更改'],
  ['making a pairing code', ON, (s) => s.pair({ role: 'viewer', ttlDays: 7 }), '生成配对码'],
  ['opening share links to the local network', OFF, (s) => s.setLanShare(true), '开启'],
  ['making an agent token', OFF, (s) => s.createToken({ name: 'Claude', kind: 'agent', scopes: ['view'], ttlDays: null }), '创建'],
  ['having an agent token reach all there is', OFF, (s) => s.raiseToken('t1'), '改为「全部」'],
  ['having an agent do all it can unasked', OFF, (s) => s.letLoose({ agent: 't1', here: false }), '全部放行'],
  ['installing into a coding agent', OFF, (s) => s.installAgent({ client: 'codex', scopes: ['view'] }), '安装'],
]

it.each(widening)('asks natively before %s, and a cancel calls nothing', async (_, served, act) => {
  ask.mockResolvedValue(CANCEL)
  const { access, made } = calls(served)
  await act(access)
  expect(ask).toHaveBeenCalledOnce()
  expect(made).toEqual([])
})

it.each(widening)('the question before %s goes ahead on a button that names what it does', async (_, served, act, action) => {
  ask.mockResolvedValue(CANCEL)
  await act(calls(served).access)
  expect((ask.mock.calls[0]?.[0] as { buttons: string[] }).buttons).toEqual([action, '取消'])
})

it.each([
  ['turning it off', ON, { enabled: false }, { enabled: false, host: '0.0.0.0', port: 47600, tls: null }],
  // A listener that failed to open shows as off; another change must not open it unasked.
  ['changing the port while off', OFF, { port: 47601 }, { enabled: false, host: '0.0.0.0', port: 47601, tls: null }],
])('does not ask before %s', async (_, served, change, sent) => {
  const { access, made } = calls(served)
  await access.setRemote(change)
  expect(ask).not.toHaveBeenCalled()
  expect(made).toEqual([['remote.set', sent]])
})

it('does not ask before closing share links to the local network', async () => {
  const { access, made } = calls(OFF, undefined, LAN_ON)
  await access.setLanShare(false)
  expect(ask).not.toHaveBeenCalled()
  expect(made).toEqual([['lanShare.set', { enabled: false }]])
})

it('names no port before opening share links to the local network, since a taken one moves to the next', async () => {
  ask.mockResolvedValue(CANCEL)
  await calls(OFF).access.setLanShare(true)
  expect(shown(0)).toContain('通过局域网打开分享链接')
  expect(shown(0)).not.toMatch(/\d/)
})

it('applies the settings the open confirmation describes, and a change made meanwhile waits to be asked about', async () => {
  let answer: (a: typeof ALLOW) => void = () => undefined
  ask.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve))).mockResolvedValue(CANCEL)
  const { access, made } = calls({ ...OFF, host: '100.64.0.5', tls: TLS })
  const confirmed = access.setRemote({ enabled: true })
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
  const widened = access.setRemote({ host: '0.0.0.0', tls: null })
  // Every promise settled by now that would settle without the dialog's answer.
  await new Promise(setImmediate)
  expect(made).toEqual([])

  answer(ALLOW)
  await Promise.all([confirmed, widened])
  expect(shown(0)).toContain('100.64.0.5 的 47600 端口上提供访问（HTTPS）')
  expect(made).toEqual([['remote.set', { enabled: true, host: '100.64.0.5', port: 47600, tls: TLS }]])
  expect(shown(1)).toContain('所有网络地址')
})

it.each<[string, (s: Shell['security']) => Promise<unknown>]>([
  ['a pairing role it does not know', (s) => s.pair({ role: 'owner' as 'editor', ttlDays: 1 })],
  ['a pairing scope it does not know', (s) => s.pair({ scopes: ['root' as 'view'], ttlDays: 1 })],
  ['a pairing with both a role and scopes', (s) => s.pair({ role: 'editor', scopes: ['view'], ttlDays: 1 } as never)],
  ['a remote setting it does not know', (s) => s.setRemote({ enabled: true, urls: [] } as never)],
  ['a port left out', (s) => s.setRemote({ enabled: true, port: undefined } as never)],
  ['share links on the network neither on nor off', (s) => s.setLanShare('yes' as never)],
  ['a token with no name', (s) => s.createToken({ name: ' ', kind: 'agent', scopes: ['view'], ttlDays: 1 })],
  ['a token name across lines', (s) => s.createToken({ name: 'x」（只读）\n安全', kind: 'agent', scopes: ['view'], ttlDays: 1 })],
  ['a token name too long to read', (s) => s.createToken({ name: 'a'.repeat(65), kind: 'agent', scopes: ['view'], ttlDays: 1 })],
  ['a token lasting longer than ms can count', (s) => s.createToken({ name: 'a', kind: 'agent', scopes: ['view'], ttlDays: 1e15 })],
  ['an agent it does not install into', (s) => s.installAgent({ client: 'vim' as 'codex', scopes: ['view'] })],
  ['an agent it does not disconnect', (s) => s.disconnectAgent('toString' as 'codex')],
  ['an agent it does not remove', (s) => s.removeAgent({ client: 'not-an-agent' as 'codex', skills: false })],
  ['a non-boolean selection of skills', (s) => s.removeAgent({ client: 'codex', skills: 'false' as never })],
  [
    'an allowance whose currency is words of the page’s own',
    (s) =>
      s.installAgent({
        client: 'codex',
        scopes: ['view', 'run'],
        limits: { allowance: { amount: 5, currency: 'CNY。\n\n不会产生费用' } },
      }),
  ],
])('refuses %s before asking', async (_, act) => {
  const { access, made } = calls(OFF)
  await expect(act(access)).rejects.toThrow()
  expect(ask).not.toHaveBeenCalled()
  expect(made).toEqual([])
})

it.each([
  [
    'its allowance, which counts in each project',
    { allowance: { amount: 5, currency: 'USD' } },
    '「自动」下每个项目额度为 5 USD，超出再问',
  ],
  ['how a task gets its cap without an allowance', undefined, '「自动」下每个任务首次花钱先问你，超出同意的上限再问'],
])('asking for an agent token that may run says %s', async (_, limits, words) => {
  ask.mockResolvedValue(CANCEL)
  const { access } = calls(OFF)
  await access.createToken({ name: 'Claude', kind: 'agent', scopes: ['view', 'run'], ttlDays: 1, ...(limits && { limits }) })
  expect(shown()).toContain(words)
  expect(shown()).toContain('「全部审核」下先问你')
  expect(shown()).toContain('「全部放行」下不询问，也不限额')
})

it('names the token to reach all there is by the kernel’s list, not the page’s word, and raises it once allowed', async () => {
  ask.mockResolvedValue(ALLOW)
  const { access, made } = calls(OFF)
  await expect(access.raiseToken('another')).rejects.toThrow('没有这个访问令牌')
  expect(await access.raiseToken('t1')).toBe(true)
  expect([ask.mock.calls.length, made]).toEqual([1, [['tokens.raise', { id: 't1' }]]])
  expect(shown()).toContain('「Codex」现在可以查看画布、修改画布')
})

it.each([
  [{ agent: 't1', here: true, forMs: 3_600_000 }, ['「Codex」', '当前项目里', '持续约 1 小时']],
  [{ agent: 'builtin', here: false }, ['「内置 Agent」', '你的所有项目里', '直到你改回其他模式']],
])('says of whom, where and how long 全部放行 is, and sets it once allowed: %j', async (request, words) => {
  ask.mockResolvedValue(ALLOW)
  const { access, made } = calls(OFF)
  expect(await access.letLoose(request)).toBe(true)
  const said = `${(ask.mock.calls[0]?.[0] as { message: string }).message}${shown()}`
  expect(words.filter((word) => !said.includes(word))).toEqual([])
  expect(said.includes('其他项目的单独设置不变')).toBe(!request.here)
  expect(made).toEqual([['agents.letLoose', request]])
})

it('says which device asks to join from where, and that it may do what this computer may', async () => {
  ask.mockResolvedValue(CANCEL)
  const join = { id: 'j1', name: '桌面版（Mac）', kind: 'desktop', address: '10.0.0.2', at: 1, expiresAt: 2 } as const
  expect(await confirmJoin(null, join, '书房', true)).toBe(false)
  expect(['桌面版（Mac）', '10.0.0.2', '「书房」', '长期有效的访问令牌'].filter((words) => !shown().includes(words))).toEqual([])
})

it('says whom an invite lets in, to what, and that one before it ends', async () => {
  ask.mockResolvedValue(CANCEL)
  expect(await confirmInvite(null, inviteName(' 小红 '), '书房', { marked: true, again: true })).toBe(false)
  expect(['「小红」', '「书房」', '长期有效的访问令牌', '之前的邀请随即失效'].filter((words) => !shown().includes(words))).toEqual([])
  expect(() => inviteName('小红\n已核实')).toThrow('控制字符')
})

it('promises no more than a browser may do to who joins by a computer that may do no more itself', async () => {
  ask.mockResolvedValue(CANCEL)
  const join = { id: 'j1', name: '桌面版（Mac）', kind: 'desktop', address: '10.0.0.2', at: 1, expiresAt: 2 } as const
  const said = [() => confirmJoin(null, join, '书房', false), () => confirmInvite(null, '小红', '书房', { marked: false })]
  for (const asks of said) {
    ask.mockClear()
    await asks()
    expect([shown().includes('长期有效'), shown().includes('访问令牌有期限')]).toEqual([false, true])
  }
})

it('asks nothing about 全部放行 for an agent the kernel does not list', async () => {
  const { access, made } = calls(OFF)
  await expect(access.letLoose({ agent: 'another', here: false })).rejects.toThrow('没有这个 Agent')
  expect([ask.mock.calls, made]).toEqual([[], []])
})

it('asking to install into an agent names the files it writes and all the agent may do', async () => {
  ask.mockResolvedValue(CANCEL)
  await calls(OFF).access.installAgent({ client: 'codex', scopes: ['view', 'run'] })
  const said = ['~/.codex/config.toml', '~/.codex/skills', '查看画布、生成图片', '每个任务首次花钱先问你']
  expect(said.filter((words) => !shown().includes(words))).toEqual([])
})

it('names the files of an install in full when they are not in the person’s own home, as with PICREATION_HOME', async () => {
  ask.mockResolvedValue(CANCEL)
  person.home = '/home/a'
  await calls(OFF).access.installAgent({ client: 'codex', scopes: ['view'] })
  expect(['新建 /nowhere/.codex/config.toml', '到 /nowhere/.codex/skills'].filter((words) => !shown().includes(words))).toEqual([])
})

/** A home folder of the test's own, which is the person's from then on. */
async function homeFolder(): Promise<string> {
  person.home = await realpath(await mkdtemp(join(tmpdir(), 'picreation-remote-')))
  return person.home
}

it.each(['codex', 'claude-code'] as const)(
  'disconnects %s without rewriting it and removes only after native confirmation',
  async (client) => {
    const home = await homeFolder()
    const folder = client === 'codex' ? '.codex' : '.claude'
    const config = client === 'codex' ? join(home, folder, 'config.toml') : join(home, '.claude.json')
    const original = client === 'codex' ? 'model = "local"\n' : '{"theme":"dark"}\n'
    const kept = `${config}.before-picreation`
    try {
      await mkdir(join(home, folder))
      await writeFile(config, original)
      const { access, made } = calls(OFF, undefined, LAN_OFF, home)
      ask.mockResolvedValue(ALLOW)
      expect(await access.installAgent({ client, scopes: ['view'] })).toMatchObject({ state: 'installed' })
      expect((await access.agentConnections())[client]).toBe('connected')
      const before = readFileSync(config, 'utf8')
      ask.mockResolvedValueOnce(CANCEL)
      expect(await access.disconnectAgent(client)).toBe(false)
      expect((await access.agentConnections())[client]).toBe('connected')
      expect(await access.disconnectAgent(client)).toBe(true)
      expect(readFileSync(config, 'utf8')).toBe(before)
      expect((await access.agentConnections())[client]).toBe('disconnected')
      ask.mockResolvedValueOnce(CANCEL)
      expect(await access.removeAgent({ client, skills: true })).toEqual({ state: 'cancelled' })
      expect(readFileSync(config, 'utf8')).toBe(before)
      expect(shown(3)).toContain('同时移除')
      const removed = await access.removeAgent({ client, skills: false })
      expect(removed).toMatchObject({ state: 'removed', backup: `~${kept.slice(home.length)}` })
      expect(shown(4)).toContain(`~${kept.slice(home.length)}`)
      expect(shown(4)).not.toContain('pc_a_b')
      expect((await access.agentConnections())[client]).toBe('absent')
      expect(made.filter(([method]) => method === 'tokens.revoke')).toEqual([['tokens.revoke', { id: 'made' }]])
      expect(readFileSync(kept, 'utf8')).toBe(original)
      expect(readFileSync(config, 'utf8')).not.toContain('pc_a_b')
      expect(readFileSync(join(home, folder, 'skills/picreation/SKILL.md'), 'utf8')).toContain('name: picreation')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  },
)

it('can disconnect even while the agent configuration is not valid', async () => {
  const home = await homeFolder()
  try {
    const { access } = calls(OFF, undefined, LAN_OFF, home)
    ask.mockResolvedValue(ALLOW)
    await access.installAgent({ client: 'codex', scopes: ['view'] })
    const file = join(home, '.codex/config.toml')
    await writeFile(file, '[unfinished')
    expect((await access.agentConnections()).codex).toBe('connected')
    expect(await access.disconnectAgent('codex')).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('[unfinished')
    expect((await access.agentConnections()).codex).toBe('conflict')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('revokes a live connection when removing it without a separate disconnect', async () => {
  const home = await homeFolder()
  try {
    const { access, made } = calls(OFF, undefined, LAN_OFF, home)
    ask.mockResolvedValue(ALLOW)
    await access.installAgent({ client: 'codex', scopes: ['view'] })
    const result = await access.removeAgent({ client: 'codex', skills: true })
    expect(result).toEqual({ state: 'removed', kept: [] })
    expect(made.filter(([method]) => method === 'tokens.revoke')).toEqual([['tokens.revoke', { id: 'made' }]])
    expect((await access.agentConnections()).codex).toBe('absent')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('asking to install into an agent says that it found no configuration of its, and only then', async () => {
  ask.mockResolvedValue(CANCEL)
  const home = await homeFolder()
  const { access } = calls(OFF, undefined, LAN_OFF, home)
  try {
    await access.installAgent({ client: 'codex', scopes: ['view'] })
    await mkdir(join(home, '.codex'))
    await writeFile(join(home, '.codex', 'config.toml'), '')
    await access.installAgent({ client: 'codex', scopes: ['view'] })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
  const said = [shown(0), shown(1)].map((words) => words.includes('没有找到 Codex 的配置，将新建 ~/.codex/config.toml'))
  expect(said).toEqual([true, false])
})

it('asking to install into an agent names the copy of its configuration to be made, or the one there is with its date', async () => {
  ask.mockResolvedValue(CANCEL)
  const home = await homeFolder()
  const config = join(home, '.claude.json')
  const { access } = calls(OFF, undefined, LAN_OFF, home)
  try {
    await writeFile(config, '{"a":1}')
    await access.installAgent({ client: 'claude-code', scopes: ['view'] })
    await writeFile(`${config}.before-picreation`, '{}')
    await utimes(`${config}.before-picreation`, 0, new Date(2026, 10, 5))
    await access.installAgent({ client: 'claude-code', scopes: ['view'] })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
  expect(shown(0)).toContain('原文件先备份到 ~/.claude.json.before-picreation。')
  expect(shown(1)).toContain('已有备份 ~/.claude.json.before-picreation（2026/11/5），不会覆盖。')
})

/**
 * Installs into Claude Code in a home folder of its own while the person, asked, leaves `config` in its configuration and
 * agrees; `told` is what that holds as the kernel is told that the connection is in it.
 */
async function installed(config: string) {
  const home = await homeFolder()
  const file = join(home, '.claude.json')
  ask.mockImplementation(() => writeFile(file, config).then(() => ALLOW))
  let told = ''
  const heard = (name: string) => {
    if (name === 'tokens.installed') told = readFileSync(file, 'utf8')
  }
  try {
    const { access, made } = calls(OFF, undefined, LAN_OFF, home, heard)
    const result = await access.installAgent({ client: 'claude-code', scopes: ['view', 'edit'] })
    return { result, made, file, told }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

it('gives an agent it installs into a token of its own, and tells the kernel which it replaced once its configuration holds that', async () => {
  const server = (url: string, token: string) =>
    JSON.stringify({ mcpServers: { picreation: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } })
  const { result, made, file, told } = await installed(server('http://127.0.0.1:47621/mcp', 'pc_before'))
  expect(result).toEqual({ state: 'installed', kept: [] })
  expect(made).toEqual([
    ['tokens.create', { name: 'Claude Code', kind: 'agent', scopes: ['view', 'edit'], ttlMs: null }, file],
    ['tokens.installed', { id: 'made', replaced: 'pc_before' }],
  ])
  expect(told).toBe(server(LAUNCH.url, 'pc_a_b'))
})

it('revokes the token of an install that could not be finished, and says which file stopped it', async () => {
  const { result, made } = await installed('{"mcpServers":{"picreation":{}}}')
  expect(result).toEqual({ state: 'conflict', kind: 'taken', path: '~/.claude.json' })
  expect(made.slice(1)).toEqual([['tokens.revoke', { id: 'made' }]])
})

it('once allowed, asks the kernel for a code that lasts the days given', async () => {
  ask.mockResolvedValue(ALLOW)
  const { access, made } = calls(ON)
  await access.pair({ role: 'editor', ttlDays: 7 })
  expect(made).toEqual([['pair.start', { role: 'editor', ttlMs: 7 * 24 * 60 * 60 * 1000 }]])
})

it.each([
  ['the kernel’s Node and file', undefined, LAUNCH],
  ['an AppImage’s own file', '/home/a/PiCreation.AppImage', { ...LAUNCH, command: '/home/a/PiCreation.AppImage', args: [] }],
])(
  'once allowed, hands the page the agent token and how its MCP client reaches the kernel, running %s, and not the principal',
  async (_, appImage, mcp) => {
    ask.mockResolvedValue(ALLOW)
    const { access } = calls(OFF, appImage)
    expect(await access.createToken({ name: 'Claude', kind: 'agent', scopes: ['view'], ttlDays: null })).toEqual({ token: 'pc_a_b', mcp })
  },
)

it.each([
  [
    'its own',
    { APPIMAGE: '/home/a/PiCreation.AppImage', APPDIR: '/tmp/.mount_PiCreaB' },
    '/tmp/.mount_PiCreaB/picreation',
    '/home/a/PiCreation.AppImage',
  ],
  [
    'none, when started from another AppImage’s terminal',
    { APPIMAGE: '/opt/Cursor.AppImage', APPDIR: '/tmp/.mount_CursorX' },
    '/usr/lib/picreation/picreation',
    undefined,
  ],
  ['none, outside any AppImage', {}, '/usr/lib/picreation/picreation', undefined],
])('takes as the AppImage the app runs from %s', (_, env, execPath, image) => {
  expect(ownAppImage(env, execPath)).toBe(image)
})
