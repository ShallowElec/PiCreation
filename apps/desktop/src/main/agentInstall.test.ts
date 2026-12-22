import { writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AGENT_SKILLS, type AgentClient, type AgentInstallResult } from '../shared/shell'
import { installAgent, saveSkill, type AgentInstallation } from './agentInstall'

// Tells a test of each call to the disk just before it, to have the agent save meanwhile, or the disk refuse.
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

/** The skills as the app ships them. */
const SKILLS = join(import.meta.dirname, '../../../../packages/agent/skills')
const URL = 'http://127.0.0.1:47620/mcp'
const TOKEN = 'pc_made_for_this_install'
const CODEX = `[mcp_servers.picreation]\nurl = "${URL}"\nhttp_headers = { "Authorization" = "Bearer ${TOKEN}" }\n`

let root = ''
let home = ''
let shipped = ''
/** What was done with the token made for an install: taken back, or its forerunners. */
let token = { undo: vi.fn(() => Promise.resolve()), done: vi.fn(() => Promise.resolve()) }

/** Writes `text` at `path`, making its folders. */
async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'picreation-agent-')))
  home = join(root, 'home')
  shipped = join(root, 'shipped')
  token = { undo: vi.fn(() => Promise.resolve()), done: vi.fn(() => Promise.resolve()) }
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
  expect((await lstat(config)).mode & 0o777).toBe(0o600)
})

const HEADERS = `"headers": {\n        "Authorization": "Bearer ${TOKEN}"\n      }`
it.each([
  [
    'on several lines',
    '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "url": "https://a.example" }\n  }\n}\n',
    `{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "url": "https://a.example" },\n    "picreation": {\n      "type": "http",\n      "url": "${URL}",\n      ${HEADERS}\n    }\n  }\n}\n`,
  ],
  [
    'indented with tabs, with no servers yet',
    '{\n\t"mcpServers": {},\n\t"list": ["}", "\\""]\n}',
    `{\n\t"mcpServers": {\n\t\t"picreation": {\n\t\t\t"type": "http",\n\t\t\t"url": "${URL}",\n\t\t\t"headers": {\n\t\t\t\t"Authorization": "Bearer ${TOKEN}"\n\t\t\t}\n\t\t}\n\t},\n\t"list": ["}", "\\""]\n}`,
  ],
  [
    'on one line',
    '{ "theme": "dark" }',
    `{ "theme": "dark", "mcpServers": {"picreation":{"type":"http","url":"${URL}","headers":{"Authorization":"Bearer ${TOKEN}"}}} }`,
  ],
  [
    'that is blank',
    '\n',
    `{\n  "mcpServers": {\n    "picreation": {\n      "type": "http",\n      "url": "${URL}",\n      ${HEADERS}\n    }\n  }\n}\n`,
  ],
])('adds the connection to a Claude Code configuration %s in its own layout, every other byte as it was', async (_, before, after) => {
  await put(join(home, '.claude.json'), before)
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(join(home, '.claude.json'), 'utf8')).toBe(after)
})

it('installing again renews the address and token where they are, says the type Claude Code skips it without, and lets go of the token before', async () => {
  const config = join(home, '.claude.json')
  const mine = (url: string, bearer: string, type = '') =>
    `{"mcpServers": {"picreation": {"timeout": 9, "url": "${url}", "headers": {"X-Mine": "1", "authorization": "Bearer ${bearer}"}${type}}}, "a": 1}`
  await put(config, mine('http://localhost:47621/mcp', 'pc_before'))
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(config, 'utf8')).toBe(mine(URL, TOKEN, ', "type": "http"'))
  expect([token.done.mock.calls.length, token.undo.mock.calls.length]).toEqual([1, 0])
})

const claude = (config: string) => () => put(join(home, '.claude.json'), config)
const codex = (config: string) => () => put(join(home, '.codex/config.toml'), config)
it.each<[string, AgentClient, () => Promise<unknown>, string, string]>([
  ['another server of its name', 'codex', codex('[mcp_servers.picreation]\n'), 'taken', '.codex/config.toml'],
  ['its name in quotes', 'codex', codex('[mcp_servers."picreation"] # mine\n'), 'taken', '.codex/config.toml'],
  ['servers in one inline table', 'codex', codex('mcp_servers = { a = { command = "a" } }\n'), 'manual', '.codex/config.toml'],
  ['a key of its name', 'codex', codex('[mcp_servers]\npicreation.command = "a"\n'), 'manual', '.codex/config.toml'],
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
  ['a folder linked to nowhere', 'codex', () => symlink(join(root, 'gone'), join(home, '.codex')), 'link', '.codex'],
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

it('changes nothing and makes no token when the person says no', async () => {
  const connect = vi.fn()
  expect(await install('codex', { confirm: () => Promise.resolve(false), connect })).toEqual({ state: 'cancelled' })
  expect(connect).not.toHaveBeenCalled()
  expect(await tree(home)).toEqual({})
})

/** What the app calls all it makes on the way to its place. */
const OWN = /\/\.picreation-[0-9a-f-]{36}$/

/** Has the agent save its configuration, `text` first and one more line each time, just as the install writes its own. */
function savedMeanwhile(config: string, text: string, times: number): void {
  let saved = 0
  disk.before = (call, path) => {
    if (call === 'writeFile' && OWN.test(path) && saved < times) writeFileSync(config, `${text}\nn${++saved} = true\n`)
  }
}

it('keeps what the agent saves while the person decides', async () => {
  const config = join(home, '.codex', 'config.toml')
  await put(config, 'a = 1\n')
  const confirm = () => put(config, 'a = 1\nb = 2\n').then(() => true)
  expect(await install('codex', { confirm })).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(config, 'utf8')).toBe(`a = 1\nb = 2\n\n${CODEX}`)
})

it('keeps what the agent saves while the connection is being written', async () => {
  const config = join(home, '.codex', 'config.toml')
  await put(config, 'a = 1\n')
  savedMeanwhile(config, 'a = 2', 1)
  expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(config, 'utf8')).toBe(`a = 2\nn1 = true\n\n${CODEX}`)
})

it('gives up on a configuration that never holds still, leaving it as the agent last saved it', async () => {
  const config = join(home, '.codex', 'config.toml')
  await put(config, 'a = 1\n')
  savedMeanwhile(config, 'a = 2', Infinity)
  expect(await install('codex')).toEqual({ state: 'conflict', kind: 'busy', path: config })
  expect(await tree(home)).toEqual({ '.codex': null, '.codex/config.toml': expect.stringMatching(/^a = 2\nn\d+ = true\n$/) as string })
  expect(token.undo).toHaveBeenCalledOnce()
})

/** Whether a call puts what the app made on the way in the place of `name`. */
const places = (name: string) => (call: string, _: string, to?: string) => call === 'rename' && to?.endsWith(`/${name}`) === true

/** Has the disk refuse the first call that `when` picks. */
const refuse = (when: (call: string, path: string, to?: string) => boolean) => () => {
  disk.before = (...call) => {
    if (!when(...call)) return
    disk.before = undefined
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  }
}
it.each<[string, () => void, Partial<AgentInstallation>, number]>([
  ['a skill cannot be written', refuse((call, path) => call === 'writeFile' && path.includes('/new/references/')), {}, 0],
  ['a skill cannot be put in its place', refuse(places('picreation-shot-list')), {}, 0],
  ['the token cannot be made', () => undefined, { connect: () => Promise.reject(new Error('no kernel')) }, 0],
  ['the configuration cannot be written', refuse((call, path) => call === 'writeFile' && OWN.test(path)), {}, 1],
])('takes everything back, the token too, when %s', async (_, arrange, over, revoked) => {
  await put(join(home, '.claude.json'), '{ "theme": "dark" }')
  await install('claude-code')
  // The app has moved on since, so each skill is replaced before the step that fails.
  await put(join(shipped, 'picreation', 'SKILL.md'), '# newer\n')
  const before = await tree(home)
  arrange()
  await expect(install('claude-code', over)).rejects.toThrow()
  expect(await tree(home)).toEqual(before)
  expect(token.undo).toHaveBeenCalledTimes(revoked)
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

it.each([
  ['a skill', places('picreation-shot-list')],
  ['the configuration', places('.claude.json')],
])('killed while putting %s in place, it leaves nothing among the skills, and the next install clears the rest', async (_, when) => {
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
  const skills = await readdir(join(home, '.claude', 'skills'))
  expect(skills.filter((name) => !AGENT_SKILLS.some((skill) => skill === name))).toEqual([])
  expect(await install('claude-code')).toEqual({ state: 'installed', kept: [] })
  expect(Object.keys(await tree(home)).sort()).toEqual(whole.sort())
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
  expect(linked).toEqual(['references/domain.md', 'references/tools.md'])
  const read = (path: string) => readFile(join(home, 'picreation', path), 'utf8')
  expect(await Promise.all(linked.map(read))).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/)])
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
