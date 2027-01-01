import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AGENT_SKILLS, type AgentClient, type AgentInstallResult } from '../shared/shell'
import { agentConfigPath, inspectAgent, installAgent, removeAgent, saveSkill, type AgentInstallation } from './agentInstall'

// Tells a test of each call to the disk just before it, and of each pause, which takes no time here: to have the agent
// save meanwhile, or the disk refuse.
const disk = vi.hoisted(() => ({ before: undefined as ((call: string, path: string, to?: string) => void) | undefined }))
vi.mock(import('node:fs/promises'), async (original) => {
  const calls: Record<string, unknown> = { ...(await original()) }
  for (const [name, call] of Object.entries(calls))
    if (typeof call === 'function')
      calls[name] = async (...args: unknown[]) => {
        disk.before?.(name, String(args[0]), String(args[1]))
        return (await (call as (...args: unknown[]) => unknown)(...args)) as unknown
      }
  return calls as Awaited<ReturnType<typeof original>>
})
vi.mock(import('node:fs'), async (original) => {
  const actual = await original()
  const renameSync: typeof actual.renameSync = (from, to) => {
    disk.before?.('rename', String(from), String(to))
    actual.renameSync(from, to)
  }
  return { ...actual, renameSync }
})
vi.mock(import('node:timers/promises'), async (original) => {
  const actual = await original()
  const setTimeout = async (ms?: number) => disk.before?.('pause', String(ms))
  return { ...actual, setTimeout: setTimeout as typeof actual.setTimeout }
})

/** The skills as the app ships them. */
const SKILLS = join(import.meta.dirname, '../../../../packages/agent/skills')
const URL = 'http://127.0.0.1:47620/mcp'
const TOKEN = 'pc_made_for_this_install'
const SENT = `\n[mcp_servers.picreation.http_headers]\nAuthorization = "Bearer ${TOKEN}"\n`
const CODEX = `[mcp_servers.picreation]\nurl = "${URL}"\n${SENT}`
/** Each agent's configuration in the test's home folder. */
const CONFIG = { codex: '.codex/config.toml', 'claude-code': '.claude.json' }

let root = ''
let home = ''
let shipped = ''
/** What an install does with the token made for it: takes it back, or says that it is in place of one before. */
const made = () => ({ undo: vi.fn(() => Promise.resolve()), done: vi.fn((_replaced?: string) => Promise.resolve()) })
let token = made()

/** What the app calls all it makes on the way to its place. */
const OWN = /\/\.picreation-install-[0-9a-f-]{36}$/

/** Writes `text` at `path`, making its folders. */
async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'picreation-agent-')))
  home = join(root, 'home')
  shipped = join(root, 'shipped')
  token = made()
  await mkdir(home)
  await put(join(shipped, 'picreation', 'references', 'tools.md'), 'tools\n')
  for (const name of AGENT_SKILLS) await put(join(shipped, name, 'SKILL.md'), `# ${name}\n`)
})

afterEach(async () => {
  disk.before = undefined
  await rm(root, { recursive: true, force: true })
})

/** Installs into `client` in the test's home folder; the person agrees unless `over` says otherwise. */
const install = (client: AgentClient, over: Partial<AgentInstallation> = {}) =>
  installAgent({
    client,
    home,
    env: {},
    skillSource: shipped,
    confirm: () => Promise.resolve(true),
    connect: () => Promise.resolve({ url: URL, token: TOKEN, ...token }),
    ...over,
  })

/** All that is under `folder`, hidden or not: each file by its text, each link by where it leads, each folder by none. */
async function tree(folder: string): Promise<Record<string, string | null>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true })
  const all = entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name)
    const held = entry.isSymbolicLink() ? `-> ${await readlink(path)}` : entry.isFile() ? await readFile(path, 'utf8') : null
    return [relative(folder, path), held] as const
  })
  return Object.fromEntries(await Promise.all(all))
}

it('installs every skill whole and the connection into Codex, keeping what its configuration held', async () => {
  const config = join(home, '.codex', 'config.toml')
  // A project on a PiCreation server, whose name begins as this connection's does.
  const held = '# mine\nmodel = "gpt-5"\n\n[mcp_servers.picreation-film-1a2b3c]\nurl = "https://a.example/mcp"\n'
  await put(config, held)
  expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(config, 'utf8')).toBe(`${held}\n${CODEX}`)
  expect(await tree(join(home, '.codex', 'skills'))).toMatchObject(await tree(shipped))
})

it.each<AgentClient>(['codex', 'claude-code'])(
  'keeps a private copy of the %s configuration from before its first change',
  async (client) => {
    const config = join(home, CONFIG[client])
    const copy = `${config}.before-picreation`
    const held = client === 'codex' ? '# mine\na = 1\n' : '{ "a": 1 }'
    await put(config, held)
    const asked: unknown[] = []
    const confirm: AgentInstallation['confirm'] = (plan) => Promise.resolve(asked.push(plan.copy) > 0)
    await install(client, { confirm })
    await install(client, { confirm })
    // The person took the connection out, and installs once more.
    await put(config, held.replace('1', '2'))
    await install(client, { confirm })
    expect([await readFile(copy, 'utf8'), statSync(copy).mode & 0o777]).toEqual([held, 0o600])
    const since = statSync(copy).mtime
    expect(asked).toEqual([{ path: copy }, { path: copy, since }, { path: copy, since }])
  },
)

it('killed while it copies the configuration, leaves nothing that the next install takes for the copy', async () => {
  const logged = vi.spyOn(console, 'error').mockReturnValue()
  const config = join(home, CONFIG.codex)
  const held = 'a = 1\nb = 2\n'
  await put(config, held)
  let killed = false
  disk.before = (call, path, data) => {
    if (call === 'writeFile' && data === held) {
      writeFileSync(path, 'a =')
      killed = true
    }
    if (killed) throw new Error('killed')
  }
  await expect(install('codex')).rejects.toThrow('killed')
  disk.before = undefined
  logged.mockRestore()
  expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(`${config}.before-picreation`, 'utf8')).toBe(held)
  expect((await readdir(dirname(config))).sort()).toEqual(['config.toml', 'config.toml.before-picreation', 'skills'])
})

it.each<[string, (path: string) => Promise<unknown>]>([
  ['a file', (path) => put(path, 'mine')],
  ['a link to nowhere', (path) => symlink(join(root, 'gone'), path)],
])('stops at %s that takes the name of the copy after the person agreed, and leaves it as it is', async (_, appear) => {
  const config = join(home, CONFIG.codex)
  const copy = `${config}.before-picreation`
  await put(config, 'a = 1\n')
  let there = {}
  const confirm = async () => {
    await appear(copy)
    there = await tree(home)
    return true
  }
  expect(await install('codex', { confirm })).toEqual({ state: 'conflict', kind: 'busy', path: copy })
  expect(await tree(home)).toEqual(there)
  expect(existsSync(join(root, 'gone'))).toBe(false)
  expect(token.undo).toHaveBeenCalledOnce()
})

it('writes the token for the person alone to read, on its way to the configuration too', async () => {
  const config = join(home, '.codex', 'config.toml')
  await put(config, 'a = 1\n')
  const modes = new Set<number>()
  disk.before = (_, path) => {
    const written = OWN.test(path) ? statSync(path, { throwIfNoEntry: false }) : undefined
    if (written?.isFile()) modes.add(written.mode & 0o777)
  }
  await install('codex')
  expect([...modes, statSync(config).mode & 0o777]).toEqual([0o600, 0o600])
})

const HEADERS = `"headers": {\n        "Authorization": "Bearer ${TOKEN}"\n      }`
it.each<[AgentClient, string, string, string]>([
  [
    'claude-code',
    'on several lines',
    '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "url": "https://a.example" }\n  }\n}\n',
    `{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "url": "https://a.example" },\n    "picreation": {\n      "type": "http",\n      "url": "${URL}",\n      ${HEADERS}\n    }\n  }\n}\n`,
  ],
  [
    'claude-code',
    'indented with tabs, with no servers yet',
    '{\n\t"mcpServers": {},\n\t"list": ["}", "\\""]\n}',
    `{\n\t"mcpServers": {\n\t\t"picreation": {\n\t\t\t"type": "http",\n\t\t\t"url": "${URL}",\n\t\t\t"headers": {\n\t\t\t\t"Authorization": "Bearer ${TOKEN}"\n\t\t\t}\n\t\t}\n\t},\n\t"list": ["}", "\\""]\n}`,
  ],
  [
    'claude-code',
    'on one line',
    '{ "theme": "dark" }',
    `{ "theme": "dark", "mcpServers": {"picreation":{"type":"http","url":"${URL}","headers":{"Authorization":"Bearer ${TOKEN}"}}} }`,
  ],
  [
    'claude-code',
    'that is blank',
    '\n',
    `{\n  "mcpServers": {\n    "picreation": {\n      "type": "http",\n      "url": "${URL}",\n      ${HEADERS}\n    }\n  }\n}\n`,
  ],
  [
    'codex',
    'with no line end after its last value, too large for a number',
    'a = 9223372036854775807',
    `a = 9223372036854775807\n\n${CODEX}`,
  ],
  ['codex', 'with the line ends of Windows', '[a]\r\nb = 1\r\n', `[a]\r\nb = 1\r\n\r\n${CODEX.replaceAll('\n', '\r\n')}`],
])('adds the connection to a %s configuration %s in its own layout, every other byte as it was', async (client, _, before, after) => {
  await put(join(home, CONFIG[client]), before)
  expect(await install(client)).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(join(home, CONFIG[client]), 'utf8')).toBe(after)
})

const OLD = 'http://localhost:47621/mcp'
it.each<[AgentClient, string, (url: string, bearer: string, again?: boolean) => string]>([
  [
    'claude-code',
    'says the type it skips it without',
    (url, bearer, again) =>
      `{"mcpServers": {"picreation": {"timeout": 9, "url": "${url}", "headers": {"X-Mine": "1", "authorization": "Bearer ${bearer}"}${again ? ', "type": "http"' : ''}}}, "a": 1}`,
  ],
  [
    'codex',
    'switches it on',
    (url, bearer, again = false) =>
      `# was "${OLD}", false\n[mcp_servers]\nother = { url = "${OLD}", enabled = false }\npicreation = { url = '${url}', enabled = ${again}, http_headers = { X-Mine = "1", authorization = "Bearer ${bearer}" } } # mine\n`,
  ],
])('installing into %s again renews its connection in place, %s, and only then lets go of the token before', async (client, _, mine) => {
  const config = join(home, CONFIG[client])
  await put(config, mine(OLD, 'pc_before'))
  const letGo: unknown[] = []
  token.done.mockImplementation(async (replaced) => void letGo.push(replaced, await readFile(config, 'utf8')))
  expect(await install(client)).toEqual({ state: 'installed', kept: [] })
  expect(letGo).toEqual(['pc_before', mine(URL, TOKEN, true)])
  expect(token.undo).not.toHaveBeenCalled()
})

it.each<AgentClient>(['codex', 'claude-code'])('installing into %s twice leaves one connection, with the last token', async (client) => {
  await install(client)
  const once = await readFile(join(home, CONFIG[client]), 'utf8')
  await install(client, { connect: () => Promise.resolve({ url: URL, token: 'pc_again', ...token }) })
  expect(await readFile(join(home, CONFIG[client]), 'utf8')).toBe(once.replace(TOKEN, 'pc_again'))
})

it.each([
  ['a quoted name', `[mcp_servers."picreation"]\nurl = "${OLD}"\n`],
  ['a comment after its header', `[mcp_servers.picreation] # mine\nurl = "${OLD}"\n`],
  ['spaces in its header', `[ mcp_servers . picreation ]\nurl = "${OLD}"\n`],
  ['dotted keys', `[mcp_servers]\npicreation.url = "${OLD}"\n`],
])('knows its own connection in Codex by any way to write it, as with %s, and adds no second one', async (_, before) => {
  await put(join(home, CONFIG.codex), before)
  expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(join(home, CONFIG.codex), 'utf8')).toBe(before.replace(OLD, URL) + SENT)
})

const claude = (config: string) => () => put(join(home, '.claude.json'), config)
const codex = (config: string) => () => put(join(home, '.codex/config.toml'), config)
/** PiCreation's connection in Codex, which says `more` too. */
const ours = (more: string) => codex(`[mcp_servers.picreation]\nurl = "${OLD}"\n${more}\n`)
it.each<[string, AgentClient, () => Promise<unknown>, string, string]>([
  ['another server of its name', 'codex', codex('[mcp_servers.picreation]\nenabled = false\n'), 'taken', '.codex/config.toml'],
  ['headers alone under its name', 'codex', codex('[mcp_servers.picreation.http_headers]\nA = "1"\n'), 'taken', '.codex/config.toml'],
  ['its name inline, without a token', 'codex', codex(`mcp_servers.picreation = { url = "${OLD}" }\n`), 'taken', '.codex/config.toml'],
  ['its token in the environment', 'codex', ours('bearer_token_env_var = "MINE"'), 'taken', '.codex/config.toml'],
  ['its headers in the environment', 'codex', ours('env_http_headers = { Authorization = "MINE" }'), 'taken', '.codex/config.toml'],
  ['servers in one inline table', 'codex', codex('mcp_servers = { a = { command = "a" } }\n'), 'manual', '.codex/config.toml'],
  ['a configuration that is no TOML', 'codex', codex('[a]\n[a]\n'), 'unreadable', '.codex/config.toml'],
  [
    'a server of its name elsewhere',
    'claude-code',
    claude('{"mcpServers":{"picreation":{"url":"https://a.example/mcp"}}}'),
    'taken',
    '.claude.json',
  ],
  ['a program of its name', 'claude-code', claude('{"mcpServers":{"picreation":{"command":"picreation"}}}'), 'taken', '.claude.json'],
  [
    'its own connection, once a program gives the token',
    'claude-code',
    claude(`{"mcpServers":{"picreation":{"type":"http","url":"${URL}","headersHelper":"token.sh"}}}`),
    'taken',
    '.claude.json',
  ],
  ['a configuration that does not parse', 'claude-code', claude('{"theme": "dark",}'), 'unreadable', '.claude.json'],
  ['servers in a list', 'claude-code', claude('{"mcpServers":[]}'), 'unreadable', '.claude.json'],
  [
    'a configuration linked to nowhere',
    'claude-code',
    () => symlink(join(root, 'gone.json'), join(home, '.claude.json')),
    'link',
    '.claude.json',
  ],
  [
    'a link to nowhere where its copy goes',
    'codex',
    () => codex('a = 1\n')().then(() => symlink(join(root, 'gone'), join(home, '.codex/config.toml.before-picreation'))),
    'link',
    '.codex/config.toml.before-picreation',
  ],
  ['a folder linked to nowhere', 'codex', () => symlink(join(root, 'gone'), join(home, '.codex')), 'link', '.codex'],
  ['a file where its folder goes', 'codex', () => put(join(home, '.codex'), ''), 'denied', '.codex/config.toml'],
  ['a folder where its configuration goes', 'codex', () => put(join(home, '.codex/config.toml/a'), ''), 'denied', '.codex/config.toml'],
  [
    'a configuration made read-only',
    'claude-code',
    () => claude('{}')().then(() => chmod(join(home, '.claude.json'), 0o400)),
    'denied',
    '.claude.json',
  ],
])('stops at %s before asking, with nothing changed', async (_, client, arrange, kind, path) => {
  await arrange()
  const before = await tree(home)
  const confirm = vi.fn(() => Promise.resolve(true))
  expect(await install(client, { confirm })).toEqual({ state: 'conflict', kind, path: join(home, path) })
  expect(confirm).not.toHaveBeenCalled()
  expect(await tree(home)).toEqual(before)
})

it('stops at a file where the skills go, naming it, with nothing changed and no token made', async () => {
  await put(join(home, '.claude', 'skills'), '')
  const connect = vi.fn()
  expect(await install('claude-code', { connect })).toEqual({ state: 'conflict', kind: 'denied', path: join(home, '.claude', 'skills') })
  expect(connect).not.toHaveBeenCalled()
  expect(await tree(home)).toEqual({ '.claude': null, '.claude/skills': '' })
})

it('changes nothing and makes no token when the person says no', async () => {
  const connect = vi.fn()
  expect(await install('codex', { confirm: () => Promise.resolve(false), connect })).toEqual({ state: 'cancelled' })
  expect(connect).not.toHaveBeenCalled()
  expect(await tree(home)).toEqual({})
})

it('keeps what the agent saves while the person decides', async () => {
  const config = join(home, '.codex', 'config.toml')
  await put(config, 'a = 1\n')
  const confirm = () => put(config, 'a = 1\nb = 2\n').then(() => true)
  expect(await install('codex', { confirm })).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(config, 'utf8')).toBe(`a = 1\nb = 2\n\n${CODEX}`)
})

it('leaves alone a project on its way into the folder of the configuration', async () => {
  const exported = join(home, `.picreation-${randomUUID()}`)
  await put(exported, 'half a project')
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(exported, 'utf8')).toBe('half a project')
})

/** Has the agent save its configuration at each call that `when` picks, `times` at most, with one more line each time. */
function saves(config: string, times: number, when: (call: string, path: string) => boolean): void {
  let saved = 0
  disk.before = (call, path) => {
    if (saved < times && when(call, path)) writeFileSync(config, `a = 2\nn${++saved} = true\n`)
  }
}

/** When it may: just as the install writes the file, or right after, with what it had read of it before. */
const SAVES: [string, (call: string, path: string) => boolean][] = [
  ['while the connection is being written', (call, path) => call === 'writeFile' && OWN.test(path)],
  ['over the connection', (call) => call === 'pause'],
]

it.each(SAVES)('keeps what the agent saves %s', async (_, when) => {
  const config = join(home, '.codex', 'config.toml')
  await put(config, 'a = 1\n')
  saves(config, 1, when)
  expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(config, 'utf8')).toBe(`a = 2\nn1 = true\n\n${CODEX}`)
})

it.each(SAVES)('gives up on an agent that goes on saving %s, leaving its configuration as it last saved that', async (_, when) => {
  const config = join(home, '.codex', 'config.toml')
  await put(config, 'a = 1\n')
  saves(config, Infinity, when)
  expect(await install('codex')).toEqual({ state: 'conflict', kind: 'busy', path: config })
  expect(await tree(home)).toEqual({ '.codex': null, '.codex/config.toml': expect.stringMatching(/^a = 2\nn\d+ = true\n$/) as string })
  expect([token.undo.mock.calls.length, token.done.mock.calls.length]).toEqual([1, 0])
})

/** What Claude Code's configuration holds, once the connection is in it, next to `held`. */
const connected = (held: object) => ({
  ...held,
  mcpServers: { picreation: { type: 'http', url: URL, headers: { Authorization: `Bearer ${TOKEN}` } } },
})

it('takes turns with Claude Code by its own lock, so that each keeps what the other saved', async () => {
  const config = join(home, '.claude.json')
  await put(config, '{}')
  let saved = 0
  // It is hard at work, and saves whenever it finds its lock free.
  disk.before = () => {
    if (!existsSync(`${config}.lock`))
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), saved: ++saved }))
  }
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  disk.before = undefined
  expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(connected({ saved }))
  expect(existsSync(`${config}.lock`)).toBe(false)
})

it.each([
  ['until Claude Code has saved and let go of it', 3, 60, 2],
  ['2 s when it was left behind, and leaves it there', Infinity, 2000, 1],
])('waits for a lock %s', async (_, last, waited, a) => {
  const config = join(home, '.claude.json')
  const lock = `${config}.lock`
  await put(config, '{"a":1}')
  await mkdir(lock)
  const pauses: number[] = []
  disk.before = (call, ms) => {
    if (call !== 'pause') return
    if (pauses.push(Number(ms)) !== last) return
    writeFileSync(config, '{"a":2}')
    rmdirSync(lock)
  }
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(connected({ a }))
  // The last pause comes after the file is written.
  expect(pauses.slice(0, -1).reduce((sum, ms) => sum + ms, 0)).toBe(waited)
  expect(existsSync(lock)).toBe(a === 1)
})

/** Whether a call puts what the app made on the way in the place of `name`. */
const places = (name: string) => (call: string, _: string, to?: string) => call === 'rename' && to?.endsWith(`/${name}`) === true

it('has all in place or nothing at all, the token too, whichever call fails', async () => {
  const logged = vi.spyOn(console, 'error').mockReturnValue()
  const connect = (bearer: string) => async () => {
    disk.before?.('connect', '')
    return { url: URL, token: bearer, undo: token.undo, done: async () => disk.before?.('done', '') }
  }
  await install('claude-code', { connect: connect('pc_before') })
  // The app has moved on since, so each skill is replaced.
  for (const name of AGENT_SKILLS) await put(join(shipped, name, 'SKILL.md'), '# newer\n')
  const start = join(root, 'start')
  await cp(home, start, { recursive: true })
  const calls: string[] = []
  let placed = 0
  disk.before = (...call) => {
    if (places('.claude.json')(...call)) placed = calls.length
    calls.push(call.join(' ').replaceAll(/\/\.?picreation[^/ ]*/g, '/*'))
  }
  await install('claude-code', { connect: connect(TOKEN) })
  disk.before = undefined
  const [before, after] = [await tree(start), await tree(home)]

  // Each call that can fail, and of those it makes for each skill the last one's.
  for (const [call, at] of new Map(calls.map((call, at) => [call, at]))) {
    if (call.startsWith('pause')) continue
    await rm(home, { recursive: true })
    await cp(start, home, { recursive: true })
    token = made()
    let count = 0
    disk.before = () => {
      if (count++ === at) throw new Error(`refused: ${call}`)
    }
    const result = await install('claude-code', { connect: connect(TOKEN) }).catch(() => undefined)
    disk.before = undefined
    // What could not be tidied up goes with the next install, and the agent's lock once that is old.
    const left = Object.fromEntries(Object.entries(await tree(home)).filter(([path]) => !/\.picreation-install-|\.lock$/.test(path)))
    const stands = at > placed || result !== undefined
    const installed = { state: 'installed', kept: [], ...(call === 'done ' && { unrevoked: true }) }
    expect(result, call).toEqual(stands ? installed : undefined)
    expect(left, call).toEqual(stands ? after : before)
    expect(token.undo.mock.calls.length, call).toBe(!stands && at > calls.indexOf('connect ') ? 1 : 0)
  }
  logged.mockRestore()
})

it('takes back even the folders it made when the name is taken after the person agreed', async () => {
  const config = join(home, '.claude.json')
  const taken = '{"mcpServers":{"picreation":{"command":"mine"}}}'
  expect(await install('claude-code', { confirm: () => put(config, taken).then(() => true) })).toEqual({
    state: 'conflict',
    kind: 'taken',
    path: config,
  })
  expect(await tree(home)).toEqual({ '.claude.json': taken })
  expect(token.undo).toHaveBeenCalledOnce()
})

it.each<[string, (skill: string) => Promise<unknown>]>([
  ['edited', (skill) => put(join(skill, 'SKILL.md'), '# mine\n')],
  ['added a file to', (skill) => put(join(skill, 'references', 'mine.md'), 'mine\n')],
  ['took a file out of', (skill) => rm(join(skill, 'references', 'tools.md'))],
])('a later install brings the skills up to the app’s, but for one the person %s, which it names', async (_, change) => {
  await install('claude-code')
  const skills = join(home, '.claude', 'skills')
  await change(join(skills, 'picreation'))
  const mine = await tree(join(skills, 'picreation'))
  // Seen in Finder, a folder holds a file of the system's: no change of the person's.
  await put(join(skills, 'picreation-shot-list', '.DS_Store'), 'finder')
  await put(join(shipped, 'picreation-shot-list', 'SKILL.md'), '# newer\n')
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: ['picreation'] })
  expect(await tree(join(skills, 'picreation'))).toEqual(mine)
  expect(await readFile(join(skills, 'picreation-shot-list', 'SKILL.md'), 'utf8')).toBe('# newer\n')
  expect((await readdir(skills)).length).toBe(4)
})

/** The skills an agent finds in `folder`: Claude Code looks one folder deep, hidden or not, and Codex deeper but in no hidden one. */
const found = async (folder: string) =>
  Object.keys(await tree(folder)).flatMap((path) => /^([^/]+|[^.].*)\/SKILL\.md$/.exec(path)?.[1] ?? [])

it.each([
  ['a skill', places('picreation-shot-list')],
  ['the configuration', places('.claude.json')],
])('killed while putting %s in place, it leaves nothing an agent takes for a skill, and the next install clears that', async (_, when) => {
  const logged = vi.spyOn(console, 'error').mockReturnValue()
  await install('claude-code')
  const whole = Object.keys(await tree(home))
  await put(join(shipped, 'picreation-shot-list', 'SKILL.md'), '# newer\n')
  let killed = false
  disk.before = (...call) => {
    if ((killed ||= when(...call))) throw new Error('killed')
  }
  await expect(install('claude-code')).rejects.toThrow('killed')
  disk.before = undefined
  logged.mockRestore()
  expect(Object.keys(await tree(home)).length).toBeGreaterThan(whole.length)
  expect(AGENT_SKILLS).toEqual(expect.arrayContaining(await found(join(home, '.claude', 'skills'))))
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  // But for the agent's lock, which it takes itself once that is old.
  const left = Object.keys(await tree(home)).filter((path) => path !== '.claude.json.lock')
  expect(left.sort()).toEqual(whole.sort())
})

/** Lets nobody, or with `mode` 0o700 the person again, write in skill `folder` and the folder in it. */
const lock = (folder: string, mode = 0o500) => Promise.all([folder, join(folder, 'references')].map((path) => chmod(path, mode)))

it('installs skills it can replace later from an app whose own files are read-only', async () => {
  const skills = join(home, '.codex', 'skills')
  await lock(join(shipped, 'picreation'))
  try {
    expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
    expect(await saveSkill(shipped, 'picreation', skills)).toEqual({ state: 'installed', kept: [] })
  } finally {
    await lock(join(shipped, 'picreation'), 0o700)
  }
  expect((await readdir(skills)).sort()).toEqual([...AGENT_SKILLS].sort())
})

it('stops at a skill the person made read-only, with nothing changed', async () => {
  await saveSkill(shipped, 'picreation', home)
  const skill = join(home, 'picreation')
  await lock(skill)
  try {
    const before = await tree(home)
    expect(await saveSkill(shipped, 'picreation', home)).toEqual({ state: 'conflict', kind: 'denied', path: skill })
    expect(await tree(home)).toEqual(before)
  } finally {
    await lock(skill, 0o700)
  }
})

it.each<[string, AgentClient, string, string, string]>([
  ['its configuration', 'claude-code', '.claude.json', 'claude.json', 'claude.json'],
  ['its whole folder', 'codex', '.codex', 'codex', 'codex/config.toml'],
])('writes where %s is linked to, names that file to the person, and leaves the link', async (_, client, link, kept, config) => {
  const dotfiles = join(root, 'dotfiles')
  await put(join(dotfiles, config), '')
  await symlink(join(dotfiles, kept), join(home, link))
  const confirm = vi.fn(() => Promise.resolve(true))
  expect(await install(client, { confirm })).toEqual({ state: 'installed', kept: [] })
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ config: join(dotfiles, config) }))
  expect(await readFile(join(dotfiles, config), 'utf8')).toContain(TOKEN)
  expect(await readlink(join(home, link))).toBe(join(dotfiles, kept))
})

it('installs the skills into a folder that is linked to, though nothing may be written beside that one', async () => {
  const team = join(root, 'team')
  await mkdir(join(team, 'skills'), { recursive: true })
  await mkdir(join(home, '.codex'))
  await symlink(join(team, 'skills'), join(home, '.codex', 'skills'))
  await chmod(team, 0o500)
  try {
    expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
  } finally {
    await chmod(team, 0o700)
  }
  expect((await readdir(join(team, 'skills'))).sort()).toEqual([...AGENT_SKILLS].sort())
})

it.each<[AgentClient, string, string]>([
  ['codex', 'CODEX_HOME', 'config.toml'],
  ['claude-code', 'CLAUDE_CONFIG_DIR', '.claude.json'],
])('installs into %s where %s says it keeps its things', async (client, variable, config) => {
  const elsewhere = join(root, 'elsewhere')
  expect(await install(client, { env: { [variable]: elsewhere } })).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(join(elsewhere, config), 'utf8')).toContain(TOKEN)
  expect(await tree(join(elsewhere, 'skills'))).toMatchObject(await tree(shipped))
  expect(await tree(home)).toEqual({})
})

it('installs into the configuration an early Claude Code left in its folder, the only one it then reads', async () => {
  await claude('{}')()
  await put(join(home, '.claude', '.config.json'), '{}')
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(join(home, '.claude', '.config.json'), 'utf8')).toContain(TOKEN)
  expect(await readFile(join(home, '.claude.json'), 'utf8')).toBe('{}')
})

it('offers every skill the app ships', async () => {
  expect([...AGENT_SKILLS].sort()).toEqual((await readdir(SKILLS)).sort())
})

it('saves a skill by hand as its whole folder, with every file its SKILL.md links to', async () => {
  expect(await saveSkill(SKILLS, 'picreation', home)).toEqual({ state: 'installed', kept: [] })
  const links = (await readFile(join(home, 'picreation', 'SKILL.md'), 'utf8')).matchAll(/\]\((references\/[^)]+)\)/g)
  const linked = [...links].map(([, path = '']) => path)
  expect(linked).toEqual(['references/domain.md', 'references/tools.md', 'references/prompts.md', 'references/talk.md'])
  const read = (path: string) => readFile(join(home, 'picreation', path), 'utf8')
  expect(await Promise.all(linked.map(read))).toEqual(linked.map(() => expect.stringMatching(/\S/)))
})

it.each<[string, string, AgentInstallResult]>([
  ['projects', 'film/clip.mp4', { state: 'conflict', kind: 'occupied', path: 'picreation' }],
  ['a skill of the person’s', 'SKILL.md', { state: 'installed', kept: ['picreation'] }],
])('leaves a folder of %s that has the name of the skill saved, reading none of its files', async (_, file, result) => {
  await put(join(home, 'picreation', file), 'mine')
  await put(join(home, 'picreation', 'film', 'clip.mp4'), 'mine')
  const before = await tree(home)
  const read: string[] = []
  disk.before = (call, path) => {
    if (call === 'readFile') read.push(relative(home, path))
  }
  const said = await saveSkill(shipped, 'picreation', home)
  disk.before = undefined
  expect(said).toEqual(result.state === 'conflict' ? { ...result, path: join(home, result.path) } : result)
  expect(read.filter((path) => path in before)).toEqual([])
  expect(await tree(home)).toEqual(before)
})

it('saves no folder but a skill’s, whatever the page names', async () => {
  await expect(saveSkill(shipped, '../home', join(root, 'picked'))).rejects.toThrow()
  expect((await readdir(root)).sort()).toEqual(['home', 'shipped'])
})

const removal = (client: AgentClient) => ({
  client,
  home,
  env: {},
  skillSource: shipped,
  skills: true,
  confirm: vi.fn(() => Promise.resolve(true)),
  revoke: vi.fn((_config: string) => Promise.resolve()),
})

it.each<AgentClient>(['codex', 'claude-code'])(
  'takes only the local connection out of the linked %s configuration, keeping later edits, skills and the original backup',
  async (client) => {
    const link = join(home, CONFIG[client])
    const config = join(root, 'dotfiles', 'config')
    const backup = `${config}.before-picreation`
    const skills = join(home, client === 'codex' ? '.codex' : '.claude', 'skills')
    const original = client === 'codex' ? '# mine\na = 1\n' : '{"a":1}'
    await put(config, original)
    await mkdir(dirname(link), { recursive: true })
    await symlink(config, link)
    await install(client)
    const installed = await tree(skills)
    const request = removal(client)
    const plan = { config, backup, found: true }
    expect(await inspectAgent(request)).toEqual(plan)
    request.confirm.mockImplementation(async () => {
      const content = await readFile(config, 'utf8')
      await put(config, content.replace(client === 'codex' ? 'a = 1' : '"a":1', client === 'codex' ? 'a = 2' : '"a":2'))
      return true
    })
    expect(await removeAgent({ ...request, skills: false })).toEqual({ state: 'removed', kept: [], backup })
    expect(request.confirm).toHaveBeenCalledWith({ ...plan, skills })
    expect(request.revoke.mock.calls).toEqual([[config]])
    const left = await readFile(config, 'utf8')
    expect(left).not.toContain(TOKEN)
    expect(left).toContain(client === 'codex' ? '# mine\na = 2' : '"a":2')
    expect(await readlink(link)).toBe(config)
    expect(await readFile(backup, 'utf8')).toBe(original)
    expect(await tree(skills)).toEqual(installed)
    expect(await inspectAgent(request)).toEqual({ ...plan, found: false })
  },
)

it('does not back up the token or claim it was revoked when the kernel failed after removal', async () => {
  await install('codex')
  const request = removal('codex')
  request.revoke.mockImplementation(async (config) => {
    if ((await readFile(config, 'utf8')).includes(TOKEN)) return
    throw new Error('offline')
  })
  expect(await removeAgent(request)).toEqual({ state: 'removed', kept: [], unrevoked: true })
  expect((await readdir(join(home, '.codex'))).sort()).toEqual(['config.toml', 'skills'])
  expect(await readdir(join(home, '.codex', 'skills'))).toEqual([])
})

it('finds the configuration a token belongs to even when it is linked, malformed and unreadable', async () => {
  const config = join(root, 'bad.json')
  await put(config, '{')
  await symlink(config, join(home, CONFIG['claude-code']))
  await chmod(config, 0)
  expect(await agentConfigPath(removal('claude-code'))).toBe(config)
})

it('can identify a read-only connection for disconnection but cannot remove it or its skills', async () => {
  await install('codex')
  const config = join(home, CONFIG.codex)
  const request = removal('codex')
  await chmod(config, 0o400)
  const before = await tree(home)
  expect(await inspectAgent(request)).toEqual({ config, found: true })
  expect(await removeAgent(request)).toEqual({ state: 'conflict', kind: 'denied', path: config })
  expect(request.revoke).not.toHaveBeenCalled()
  expect(await tree(home)).toEqual(before)
})

it('cancels removal before changing files or revoking access', async () => {
  await install('claude-code')
  const before = await tree(home)
  const request = removal('claude-code')
  request.confirm.mockImplementation(() => Promise.resolve(false))
  expect(await removeAgent(request)).toEqual({ state: 'cancelled' })
  expect(request.revoke).not.toHaveBeenCalled()
  expect(await tree(home)).toEqual(before)
})

it('leaves a different server that takes the name while the person decides and puts the skills back', async () => {
  await install('claude-code')
  const request = removal('claude-code')
  const config = join(home, CONFIG['claude-code'])
  const other = '{"mcpServers":{"picreation":{"url":"https://elsewhere.example/mcp"}}}'
  const before = await tree(home)
  request.confirm.mockImplementation(() => put(config, other).then(() => true))
  expect(await removeAgent(request)).toEqual({ state: 'conflict', kind: 'taken', path: config })
  expect(await tree(home)).toEqual({ ...before, '.claude.json': other })
  expect(request.revoke).not.toHaveBeenCalled()
})

it.each(SAVES)('does not claim removal or revoke the token when Codex saves %s', async (_, when) => {
  await install('codex')
  const config = join(home, CONFIG.codex)
  const request = removal('codex')
  const before = await tree(home)
  const later = `a = 2\n${CODEX}`
  disk.before = (call, path) => {
    if (when(call, path)) writeFileSync(config, later)
  }
  expect(await removeAgent(request)).toEqual({ state: 'conflict', kind: 'busy', path: config })
  disk.before = undefined
  expect(await tree(home)).toEqual({ ...before, [CONFIG.codex]: later })
  expect(request.revoke).not.toHaveBeenCalled()
})

it('cannot confirm removal when Claude Code switches to its older configuration after the write', async () => {
  await install('claude-code')
  const config = join(home, CONFIG['claude-code'])
  const early = join(home, '.claude', '.config.json')
  const original = await readFile(config, 'utf8')
  const skills = join(home, '.claude', 'skills')
  const before = await tree(skills)
  const request = removal('claude-code')
  disk.before = (call) => {
    if (call === 'pause') writeFileSync(early, original)
  }
  expect(await removeAgent(request)).toEqual({ state: 'conflict', kind: 'unconfirmed', path: config })
  disk.before = undefined
  expect(await readFile(config, 'utf8')).not.toContain(TOKEN)
  expect(await readFile(early, 'utf8')).toBe(original)
  expect(await tree(skills)).toEqual(before)
  expect(request.revoke).not.toHaveBeenCalled()
})

it.each([true, false])('reports an inconclusive final read only if the configuration was written (%s)', async (written) => {
  await install('codex')
  const config = join(home, CONFIG.codex)
  const skills = join(home, '.codex', 'skills')
  const before = await tree(skills)
  if (!written) await put(config, 'a = 1\n')
  const request = removal('codex')
  request.confirm.mockImplementation(async () => {
    let denied = !written
    disk.before = (call, path) => {
      if (call === 'pause') denied = true
      if (denied && call === 'readFile' && path === config) throw Object.assign(new Error('denied'), { code: 'EACCES' })
    }
    return true
  })
  expect(await removeAgent(request)).toEqual({ state: 'conflict', kind: written ? 'unconfirmed' : 'denied', path: config })
  disk.before = undefined
  expect(await readFile(config, 'utf8')).not.toContain(TOKEN)
  expect(await tree(skills)).toEqual(before)
  expect(request.revoke).not.toHaveBeenCalled()
})

it('can remove just the installed skills without a configuration, keeping edits, unmarked copies and links', async () => {
  await install('codex')
  await install('claude-code')
  const config = join(home, CONFIG.codex)
  await rm(config)
  const skills = join(home, '.codex', 'skills')
  const other = join(home, '.claude', 'skills')
  const untouched = await tree(other)
  const linked = join(skills, 'picreation-shot-list')
  await rm(linked, { recursive: true })
  await symlink(join(other, 'picreation-shot-list'), linked)
  await rm(join(skills, 'picreation-scene-draft', '.picreation'))
  await put(join(skills, 'picreation', 'SKILL.md'), 'mine')
  const request = removal('codex')
  const kept = ['picreation', 'picreation-scene-draft', 'picreation-shot-list']
  expect(await removeAgent(request)).toEqual({ state: 'removed', kept })
  expect(request.confirm).toHaveBeenCalledWith({ config, found: false, skills })
  expect(existsSync(config)).toBe(false)
  expect((await readdir(skills)).sort()).toEqual(kept)
  expect(await readFile(join(skills, 'picreation', 'SKILL.md'), 'utf8')).toBe('mine')
  expect(await readlink(linked)).toBe(join(other, 'picreation-shot-list'))
  expect(await tree(other)).toEqual(untouched)
})

it('keeps folders the person added and never takes a link for an install mark', async () => {
  await install('codex')
  const skills = join(home, '.codex', 'skills')
  await mkdir(join(skills, 'picreation', 'mine'))
  const mark = join(skills, 'picreation-continuity', '.picreation')
  await rename(mark, join(root, 'mark'))
  await symlink(join(root, 'mark'), mark)
  const kept = ['picreation', 'picreation-continuity']
  expect(await removeAgent(removal('codex'))).toEqual({ state: 'removed', kept })
  expect((await readdir(skills)).sort()).toEqual(kept)
})

it('does not remove another client’s skills through a link put in place during confirmation', async () => {
  await install('codex')
  await install('claude-code')
  const request = removal('codex')
  const skills = join(home, '.codex', 'skills')
  const other = join(home, '.claude', 'skills')
  const before = await tree(other)
  request.confirm.mockImplementation(async () => {
    await rename(skills, join(root, 'kept'))
    await symlink(other, skills)
    return true
  })
  expect(await removeAgent(request)).toEqual({ state: 'conflict', kind: 'link', path: skills })
  expect(request.revoke).not.toHaveBeenCalled()
  expect(await tree(other)).toEqual(before)
})
