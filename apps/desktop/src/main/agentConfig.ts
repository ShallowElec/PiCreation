/**
 * The text of a coding agent's configuration with PiCreation's MCP connection in it: added where there is none, its
 * address and token renewed in place where there is one to this computer. The file is the person's, so every other byte
 * stays as it was, and an edit that would say anything else than it should is never handed out.
 */
import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'smol-toml'
import { LOOPBACK_HOSTS } from '../shared/external'
import type { AgentConflict } from '../shared/shell'

/** What PiCreation's connection is called in a configuration. */
const NAME = 'picreation'

/** Where an agent reaches PiCreation on this computer, and the token it shows there. */
export interface Connection {
  url: string
  token: string
}

/**
 * A configuration's text with a connection in it, whether that was `added` rather than renewed, and `replaced`, the token
 * of the one it held before, if it did.
 */
export interface Edited {
  text: string
  added: boolean
  replaced?: string
}

/** Why the person's file or folder at `path` keeps an install out. */
export class Conflict extends Error {
  readonly kind: AgentConflict
  readonly path: string

  constructor(kind: AgentConflict, path: string) {
    super(`${kind}: ${path}`)
    this.name = 'Conflict'
    this.kind = kind
    this.path = path
  }
}

type Fields = Record<string, unknown>

const fields = (value: unknown): Fields | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : undefined

/** What `root` holds at `path`. */
const get = (root: unknown, path: readonly string[]) => path.reduce((at, key) => fields(at)?.[key], root)

/** `object` with `value` at `path`. */
const set = (object: Fields, [key = '', ...rest]: readonly string[], value: unknown): Fields => ({
  ...object,
  [key]: rest.length > 0 ? set(fields(object[key]) ?? {}, rest, value) : value,
})

/** What has an agent take a server's token or headers from the environment or a program. */
const ELSEWHERE = ['bearer_token_env_var', 'env_http_headers', 'headersHelper']

/**
 * Whether MCP server `entry` is PiCreation on this computer, at whatever port it had. Not one whose token or headers come
 * from elsewhere: the agent would send those, whatever token the entry holds.
 */
function isOurs(entry: unknown): boolean {
  const server = fields(entry)
  const url = server?.['url']
  const at = typeof url === 'string' ? URL.parse(url) : null
  const here = at?.protocol === 'http:' && LOOPBACK_HOSTS.includes(at.hostname) && at.pathname === '/mcp'
  return here && !ELSEWHERE.some((key) => server?.[key] !== undefined)
}

/** How an agent writes its configuration. */
interface Format {
  /** What `text` says; undefined when the agent could not read it. */
  read(text: string): Fields | undefined
  /** Its names for its MCP servers, and for the headers one is sent. */
  servers: string
  headers: string
  /** What else a server reached over HTTP has to say for the agent to use it, `entry` being what it says already. */
  also(entry: Fields | undefined): Fields
}

const readBy = (parsed: (text: string) => unknown) => (text: string) => {
  try {
    return fields(parsed(text))
  } catch {
    return undefined
  }
}

const CLAUDE: Format = {
  // Trimmed, as a byte order mark is no JSON.
  read: readBy((text) => JSON.parse(text.trim() || '{}')),
  servers: 'mcpServers',
  headers: 'headers',
  // Claude Code skips a server with an address and no type, which is how the configs of other agents have it.
  also: () => ({ type: 'http' }),
}

const CODEX: Format = {
  // Cloned into the plain objects `set` makes too; an integer too large for a number is refused unless asked for whole.
  read: readBy((text) => structuredClone(parse(text, { integersAsBigInt: true }))),
  servers: 'mcp_servers',
  headers: 'http_headers',
  // Whoever installs wants it to work, so a connection that was switched off is switched on.
  also: (entry) => (entry?.['enabled'] === false ? { enabled: true } : {}),
}

/** A change to a configuration: what it holds at `path` from then on. */
type Change = readonly [path: readonly string[], value: unknown]

/**
 * What configuration `file`, `current`, says, its `entry` of PiCreation's name, and what is to change: that entry whole
 * where there is none, or in one of ours only what it takes to work, the token it held being `replaced`.
 */
function planFor({ read, servers, headers, also }: Format, file: string, current: string, { url, token }: Connection) {
  const root = read(current)
  const all = fields(root?.[servers] ?? {})
  if (!root || !all) throw new Conflict('unreadable', file)
  const entry = all[NAME]
  if (entry !== undefined && !isOurs(entry)) throw new Conflict('taken', file)

  const at = [servers, NAME]
  const more = also(fields(entry))
  const bearer = `Bearer ${token}`
  const sent = fields(fields(entry)?.[headers]) ?? {}
  // A header's name is the same in any case, and two of one name would send two tokens.
  const header = Object.keys(sent).find((name) => name.toLowerCase() === 'authorization') ?? 'Authorization'
  const changes: Change[] =
    entry === undefined
      ? [[at, { ...more, url, [headers]: { Authorization: bearer } }]]
      : [
          ...Object.entries(more).map(([key, value]): Change => [[...at, key], value]),
          [[...at, 'url'], url],
          [[...at, headers, header], bearer],
        ]
  const held = sent[header]
  return { root, entry, changes, replaced: typeof held === 'string' ? /^Bearer (\S+)$/i.exec(held)?.[1] : undefined }
}

/**
 * TOML `text` with the string or boolean at `path`, `before`, turned into `after`. Other places may hold the same, a
 * comment for instance: with a number in each instead, the parser tells which is at `path`.
 */
function withValue(text: string, path: readonly string[], before: string, after: string): string {
  const parts = text.split(before)
  const numbered = parts.reduce((all, part, i) => `${all}${i}${part}`)
  const at = Number(get(CODEX.read(numbered), path))
  return parts.slice(0, at).join(before) + after + parts.slice(at).join(before)
}

/** TOML `text` with a table after all it holds that puts `value` at `path`, its lines ending as the others do. */
function withTable(text: string, path: readonly string[], value: unknown): string {
  const end = /\r?\n/.exec(text)?.[0] ?? '\n'
  const gap = text.trim() === '' ? '' : text.endsWith('\n') ? end : end + end
  return text + gap + stringify(set({}, path, value)).replaceAll('\n', end)
}

/** Codex's `config.toml`, `current`, blank when there is none yet. */
export function codexConfig(file: string, current: string, connection: Connection): Edited {
  const { root, entry, changes, replaced } = planFor(CODEX, file, current, connection)
  let text = current
  let wanted = root
  for (const [path, value] of changes) {
    const before = get(wanted, path)
    wanted = set(wanted, path, value)
    text = before === undefined ? withTable(text, path, value) : withValue(text, path, String(before), String(value))
    // An inline table takes nothing from outside it: the one of all servers, or an entry of ours that has no token.
    if (!isDeepStrictEqual(CODEX.read(text), wanted)) throw new Conflict(entry === undefined ? 'manual' : 'taken', file)
  }
  return { text, added: entry === undefined, replaced }
}

/** A member of an object in JSON source: the white space before it, its key, and where its value starts and ends. */
interface Member {
  lead: string
  key: string
  start: number
  end: number
}

/** The members of the object that opens at `open` in `source`, which is valid JSON. */
function membersOf(source: string, open: number): Member[] {
  const members: Member[] = []
  // A string, or one character of anything else.
  const tokens = /"(?:[^"\\]+|\\.)*"|[^\s"]/g
  tokens.lastIndex = open + 1
  let member: Member | undefined
  let depth = 0
  let end = open + 1
  for (const { 0: token, index } of source.matchAll(tokens)) {
    if (depth === 0 && (token === ',' || token === '}')) {
      if (member) members.push({ ...member, end })
      if (token === '}') break
      member = undefined
    } else if (!member) member = { lead: source.slice(end, index), key: JSON.parse(token) as string, start: 0, end: 0 }
    else if (member.start === 0 && token !== ':') member.start = index
    if (token === '{' || token === '[') depth++
    if (token === '}' || token === ']') depth--
    end = index + token.length
  }
  return members
}

/**
 * JSON `source` with `value` at `path` below the object that opens at `open` and has members: in place of what is there,
 * or as the last member of the last object on the way that has any, laid out as its neighbour is.
 */
function put(source: string, [key = '', ...rest]: readonly string[], value: unknown, open = source.indexOf('{')): string {
  const members = membersOf(source, open)
  const found = members.findLast((member) => member.key === key)
  if (found && rest.length > 0 && source[found.start] === '{' && membersOf(source, found.start).length > 0)
    return put(source, rest, value, found.start)
  const beside = found ?? members.at(-1)!
  const line = /\r?\n[^\n]*$/.exec(beside.lead)?.[0]
  const indent = /\n([ \t]+)/.exec(source)?.[1] ?? '  '
  const whole = rest.reduceRight((inside, name) => ({ [name]: inside }), value)
  const text = line === undefined ? JSON.stringify(whole) : JSON.stringify(whole, null, indent).replaceAll('\n', line)
  return found
    ? source.slice(0, found.start) + text + source.slice(found.end)
    : `${source.slice(0, beside.end)},${line ?? beside.lead}${JSON.stringify(key)}: ${text}${source.slice(beside.end)}`
}

/** Claude Code's `.claude.json`, `current`, blank when there is none yet. */
export function claudeConfig(file: string, current: string, connection: Connection): Edited {
  const { root, entry, changes, replaced } = planFor(CLAUDE, file, current, connection)
  const wanted = changes.reduce((all, [path, value]) => set(all, path, value), root)
  const text =
    Object.keys(root).length === 0
      ? `${JSON.stringify(wanted, null, 2)}\n`
      : changes.reduce((edited, [path, value]) => put(edited, path, value), current)
  if (!isDeepStrictEqual(CLAUDE.read(text), wanted)) throw new Error('Claude Code 的配置编辑后与预期不符，未写入')
  return { text, added: entry === undefined, replaced }
}
