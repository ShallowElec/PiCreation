import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AGENT_SKILLS, type AgentClient } from '../shared/shell'
import { installAgent, saveSkill, type AgentInstallation } from './agentInstall'

// Lets a test have something happen just as a file is written: the agent saving its configuration, or the disk refusing.
const disk = vi.hoisted(() => ({ writing: undefined as ((path: string) => Promise<void> | void) | undefined }))
vi.mock(import('node:fs/promises'), async (original) => {
  const actual = await original()
  const write = async (...args: Parameters<typeof actual.writeFile>) => {
    await disk.writing?.(String(args[0]))
    return actual.writeFile(...args)
  }
  return { ...actual, writeFile: write }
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
  disk.writing = undefined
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
  await put(config, '# mine\nmodel = "gpt-5"\n')
  expect(await install('codex')).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(config, 'utf8')).toBe(`# mine\nmodel = "gpt-5"\n\n${CODEX}`)
  expect(await tree(join(home, '.codex', 'skills'))).toMatchObject(await tree(shipped))
  expect((await lstat(config)).mode & 0o777).toBe(0o600)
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
it.each<[AgentClient, (url: string, bearer: string) => string]>([
  [
    'claude-code',
    (url, bearer) =>
      `{"mcpServers": {"picreation": {"timeout": 9, "url": "${url}", "headers": {"X-Mine": "1", "authorization": "Bearer ${bearer}"}}}, "a": 1}`,
  ],
  [
    'codex',
    (url, bearer) =>
      `# was "${OLD}"\n[mcp_servers]\nother = { url = "${OLD}" }\npicreation = { url = '${url}', http_headers = { X-Mine = "1", authorization = "Bearer ${bearer}" } } # mine\n`,
  ],
])('installing into %s again renews the address and token where they are, and lets go of the token before', async (client, mine) => {
  await put(join(home, CONFIG[client]), mine(OLD, 'pc_before'))
  expect(await install(client)).toEqual({ state: 'installed', kept: [] })
  expect(await readFile(join(home, CONFIG[client]), 'utf8')).toBe(mine(URL, TOKEN))
  expect([token.done.mock.calls.length, token.undo.mock.calls.length]).toEqual([1, 0])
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

const claude = (config: string) => () => put(join(home, CONFIG['claude-code']), config)
const codex = (config: string) => () => put(join(home, CONFIG.codex), config)
it.each<[string, AgentClient, () => Promise<unknown>, string, string]>([
  ['another server of its name', 'codex', codex('[mcp_servers.picreation]\n'), 'taken', CONFIG.codex],
  ['headers alone under its name', 'codex', codex('[mcp_servers.picreation.http_headers]\nA = "1"\n'), 'taken', CONFIG.codex],
  ['its name inline, without a token', 'codex', codex(`[mcp_servers]\npicreation = { url = "${OLD}" }\n`), 'taken', CONFIG.codex],
  [
    'its name with a token from the environment',
    'codex',
    codex(`[mcp_servers.picreation]\nurl = "${OLD}"\nbearer_token_env_var = "MINE"\n`),
    'taken',
    CONFIG.codex,
  ],
  ['servers in one inline table', 'codex', codex('mcp_servers = { other = { command = "other" } }\n'), 'inline', CONFIG.codex],
  ['a configuration that is no TOML', 'codex', codex('[a]\n[a]\n'), 'unreadable', CONFIG.codex],
  [
    'a server of its name elsewhere',
    'claude-code',
    claude('{"mcpServers":{"picreation":{"url":"https://a.example/mcp"}}}'),
    'taken',
    '.claude.json',
  ],
  ['a program of its name', 'claude-code', claude('{"mcpServers":{"picreation":{"command":"picreation"}}}'), 'taken', '.claude.json'],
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

/** Has the agent save its configuration, `text` first and one more line each time, just as the install writes its own. */
function savedMeanwhile(config: string, text: string, times: number): void {
  let saved = 0
  disk.writing = async (path) => {
    if (path.endsWith('.tmp') && saved < times) await put(config, `${text}\nn${++saved} = true\n`)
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

const refuse = (part: string) => () => {
  disk.writing = (path) => {
    if (path.includes(part)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  }
}
it.each<[string, () => void, Partial<AgentInstallation>, number]>([
  ['a skill cannot be written', refuse('picreation-shot-list'), {}, 0],
  ['the token cannot be made', () => undefined, { connect: () => Promise.reject(new Error('no kernel')) }, 0],
  ['the configuration cannot be written', refuse('.tmp'), {}, 1],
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

it('saves no folder but a skill’s, whatever the page names', async () => {
  await expect(saveSkill(shipped, '../home', join(root, 'picked'))).rejects.toThrow()
  expect((await readdir(root)).sort()).toEqual(['home', 'shipped'])
})
