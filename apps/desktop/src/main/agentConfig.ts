/**
 * The text of a coding agent's configuration with PiCreation's MCP connection in it: added where there is none, its
 * address and token renewed in place where there is one to this computer. The file is the person's, so every other byte
 * stays as it was, and an edit that would say anything else than it should is never handed out.
 */
import { isDeepStrictEqual } from 'node:util'
import { LOOPBACK_HOSTS } from '../shared/external'
import type { AgentConflict } from '../shared/shell'

/** What PiCreation's connection is called in a configuration. */
const NAME = 'picreation'

/** Where an agent reaches PiCreation on this computer, and the token it shows there. */
export interface Connection {
  url: string
  token: string
}

/** A configuration's text with a connection in it, and `replaced`, the token of the one it held before, if it did. */
export interface Edited {
  text: string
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

/** `object` with `value` at `path`. */
const set = (object: Fields, [key = '', ...rest]: readonly string[], value: unknown): Fields => ({
  ...object,
  [key]: rest.length > 0 ? set(fields(object[key]) ?? {}, rest, value) : value,
})

/**
 * Whether MCP server `entry` is PiCreation on this computer, at whatever port it had. Not one with a program that gives its
 * headers: whatever token the entry holds, Claude Code sends the program's.
 */
function isOurs(entry: unknown): boolean {
  const server = fields(entry)
  const url = server?.['url']
  const at = typeof url === 'string' ? URL.parse(url) : null
  const here = at?.protocol === 'http:' && LOOPBACK_HOSTS.includes(at.hostname) && at.pathname === '/mcp'
  return here && server?.['headersHelper'] === undefined
}

/** JSON string escaping is valid for TOML basic strings too, and keeps a token out of command arguments. */
const tomlEntry = (url: string, token: string) =>
  `[mcp_servers.${NAME}]\nurl = ${JSON.stringify(url)}\nhttp_headers = { "Authorization" = ${JSON.stringify(`Bearer ${token}`)} }`

/**
 * Codex's `config.toml`, `current`, with the connection in a table after all it holds. The file is not parsed, so one with
 * a server of PiCreation's name, however that is written, or servers where a table more would break it, is refused.
 */
export function codexConfig(file: string, current: string, { url, token }: Connection): Edited {
  // Not one that only begins so, as the names of a server's projects do (`projectServer`).
  if (/^\s*\[\[?\s*["']?mcp_servers["']?\s*\.\s*["']?picreation["']?\s*[\].]/m.test(current)) throw new Conflict('taken', file)
  // Servers in one inline table or by dotted keys, or this one by a key in the table of them all.
  if (/^\s*["']?(mcp_servers|picreation)["']?\s*[=.]/m.test(current)) throw new Conflict('manual', file)
  const entry = tomlEntry(url, token)
  return { text: current.trimEnd() ? `${current.trimEnd()}\n\n${entry}\n` : `${entry}\n` }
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

/** The object JSON `text` holds, an empty one when it is blank. Trimmed, as a byte order mark is no JSON. */
const objectOf = (text: string) => fields(JSON.parse(text.trim() || '{}'))

/** Claude Code's `.claude.json`, `current`, blank when there is none yet. */
export function claudeConfig(file: string, current: string, { url, token }: Connection): Edited {
  let root: Fields | undefined
  try {
    root = objectOf(current)
  } catch {
    throw new Conflict('unreadable', file)
  }
  const servers = fields(root?.['mcpServers'] ?? {})
  if (!root || !servers) throw new Conflict('unreadable', file)
  const entry = servers[NAME]
  if (entry !== undefined && !isOurs(entry)) throw new Conflict('taken', file)

  const at = ['mcpServers', NAME]
  const bearer = `Bearer ${token}`
  const headers = fields(fields(entry)?.['headers']) ?? {}
  // A header's name is the same in any case, and two of one name would send two tokens.
  const header = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization') ?? 'Authorization'
  const changes: [path: string[], value: unknown][] =
    entry === undefined
      ? [[at, { type: 'http', url, headers: { Authorization: bearer } }]]
      : [
          // Claude Code skips a server with an address and no type, which is how the configs of other agents have it.
          [[...at, 'type'], 'http'],
          [[...at, 'url'], url],
          [[...at, 'headers', header], bearer],
        ]

  const wanted = changes.reduce((all, [path, value]) => set(all, path, value), root)
  const text =
    Object.keys(root).length === 0
      ? `${JSON.stringify(wanted, null, 2)}\n`
      : changes.reduce((edited, [path, value]) => put(edited, path, value), current)
  if (!isDeepStrictEqual(objectOf(text), wanted)) throw new Error('Claude Code 的配置编辑后与预期不符，未写入')
  const held = headers[header]
  return { text, replaced: typeof held === 'string' ? /^Bearer (\S+)$/i.exec(held)?.[1] : undefined }
}
