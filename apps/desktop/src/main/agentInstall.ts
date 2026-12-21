/**
 * Installs PiCreation's HTTP MCP connection and its shipped creative skills into a user's existing coding-agent
 * configuration. The caller supplies only the OS-provided home folder and app-owned skills folder; no page-controlled
 * path, URL, or command is accepted here.
 */
import { cp, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentClient, AgentInstallResult } from '../shared/shell'

const SERVER = 'picreation'
const SKILLS = ['picreation', 'picreation-scene-draft', 'picreation-shot-list', 'picreation-continuity'] as const

interface Target {
  config: string
  configDir: string
  skillParent: string
  skills: string
}

export interface AgentInstallRequest {
  client: AgentClient
  /** The token was just made behind the desktop's native confirmation; it is never sent to a process or logged. */
  token: string
  /** Always derived by the desktop from its current loopback listener. */
  endpoint: string
  /** The OS-reported user home directory. */
  home: string
  /** The app-bundled skills root, never a page-provided location. */
  skillSource: string
  /** A native confirmation after preflight and before any file changes. */
  confirm(plan: AgentInstallPlan): Promise<boolean>
}

export interface AgentInstallPlan {
  client: AgentClient
  config: string
  skills: string
  skillNames: readonly string[]
}

type Conflict = Exclude<AgentInstallResult, { state: 'installed' }>

const targetFor = (client: AgentClient, home: string): Target => {
  switch (client) {
    case 'codex': {
      const configDir = join(home, '.codex')
      return { config: join(configDir, 'config.toml'), configDir, skillParent: configDir, skills: join(configDir, 'skills') }
    }
    case 'claude-code': {
      const skillParent = join(home, '.claude')
      return { config: join(home, '.claude.json'), configDir: home, skillParent, skills: join(skillParent, 'skills') }
    }
  }
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

async function text(path: string): Promise<string | null> {
  try {
    const state = await lstat(path)
    if (state.isSymbolicLink() || !state.isFile()) throw new Error('配置文件不是普通文件')
    return await readFile(path, 'utf8')
  } catch (error) {
    if (absent(error)) return null
    throw error
  }
}

/** Makes one app-owned target directory, refusing a symlink in the user configuration path. */
async function directory(path: string): Promise<void> {
  let missing = false
  try {
    const state = await lstat(path)
    if (!(state.isSymbolicLink() || !state.isDirectory())) return
  } catch (error) {
    if (!absent(error)) throw error
    missing = true
  }
  if (missing) await mkdir(path, { recursive: true, mode: 0o700 })
  const made = await lstat(path)
  if (made.isSymbolicLink() || !made.isDirectory()) throw new Error('配置目录不是普通目录')
}

async function existingSkills(root: string): Promise<string | undefined> {
  for (const name of SKILLS) {
    try {
      await lstat(join(root, name))
      return name
    } catch (error) {
      if (!absent(error)) throw error
    }
  }
}

const validToken = (token: string) => /^[A-Za-z0-9_-]{12,512}$/.test(token)

function endpoint(url: string) {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('MCP 地址无效')
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/mcp' || !parsed.port) {
    throw new Error('MCP 地址不是本机 PiCreation')
  }
}

/** JSON string escaping is valid for TOML basic strings too, and keeps a token out of command arguments. */
const tomlEntry = (url: string, token: string) =>
  `[mcp_servers.${SERVER}]\nurl = ${JSON.stringify(url)}\nhttp_headers = { "Authorization" = ${JSON.stringify(`Bearer ${token}`)} }`

/** A named Codex table cannot safely be merged when it already belongs to the user. */
function codexConfig(current: string | null, url: string, token: string): string | Conflict {
  if (current?.match(/^\s*\[mcp_servers\.picreation\]\s*$/m)) return { state: 'conflict', kind: 'mcp' }
  const entry = tomlEntry(url, token)
  return current?.trimEnd() ? `${current.trimEnd()}\n\n${entry}\n` : `${entry}\n`
}

interface JsonProperty {
  key: string
  start: number
  end: number
}

const whitespace = (source: string, at: number) => {
  while (/\s/.test(source[at] ?? '')) at++
  return at
}

function stringEnd(source: string, start: number): number {
  for (let at = start + 1; at < source.length; at++) {
    if (source[at] === '\\') at++
    else if (source[at] === '"') return at + 1
  }
  throw new Error('JSON 字符串未结束')
}

function valueEnd(source: string, start: number): number {
  const first = source[start]
  if (first === '"') return stringEnd(source, start)
  if (first !== '{' && first !== '[') {
    let at = start
    while (at < source.length && source[at] !== ',' && source[at] !== '}') at++
    return at
  }
  const close = first === '{' ? '}' : ']'
  const stack = [close]
  for (let at = start + 1; at < source.length; at++) {
    if (source[at] === '"') {
      at = stringEnd(source, at) - 1
      continue
    }
    if (source[at] === '{') stack.push('}')
    if (source[at] === '[') stack.push(']')
    if (source[at] === stack.at(-1)) {
      stack.pop()
      if (stack.length === 0) return at + 1
    }
  }
  throw new Error('JSON 对象未结束')
}

/** Lists root keys and their JSON value spans without reformatting the user's file. */
function rootProperties(source: string): JsonProperty[] {
  let at = whitespace(source, 0)
  if (source[at++] !== '{') throw new Error('Claude Code 配置不是对象')
  const properties: JsonProperty[] = []
  for (;;) {
    at = whitespace(source, at)
    if (source[at] === '}') return properties
    if (source[at] !== '"') throw new Error('Claude Code 配置无效')
    const keyEnd = stringEnd(source, at)
    const key = JSON.parse(source.slice(at, keyEnd)) as unknown
    if (typeof key !== 'string') throw new Error('Claude Code 配置无效')
    at = whitespace(source, keyEnd)
    if (source[at++] !== ':') throw new Error('Claude Code 配置无效')
    const start = whitespace(source, at)
    const end = valueEnd(source, start)
    properties.push({ key, start, end })
    at = whitespace(source, end)
    if (source[at] === '}') return properties
    if (source[at++] !== ',') throw new Error('Claude Code 配置无效')
  }
}

const indentAt = (source: string, at: number, fallback: string) => {
  const line = source.lastIndexOf('\n', at - 1) + 1
  const indent = /^\s*/.exec(source.slice(line))?.[0] ?? ''
  return indent.includes('\n') ? fallback : indent || fallback
}

/** Inserts a root property or an entry in an existing object, preserving all existing bytes. */
function insertJson(source: string, objectStart: number, objectEnd: number, key: string, value: string): string {
  const body = source.slice(objectStart + 1, objectEnd - 1)
  const multiline = body.includes('\n')
  if (!body.trim())
    return `${source.slice(0, objectStart + 1)}${multiline ? `\n  ` : ''}${JSON.stringify(key)}: ${value}${multiline ? '\n' : ''}${source.slice(objectEnd - 1)}`
  const indent = multiline ? indentAt(source, objectStart, '  ') : ''
  const addition = multiline
    ? `,\n${indent}${JSON.stringify(key)}: ${value}\n${indent.slice(0, Math.max(0, indent.length - 2))}`
    : `, ${JSON.stringify(key)}: ${value}`
  return `${source.slice(0, objectEnd - 1)}${addition}${source.slice(objectEnd - 1)}`
}

function claudeConfig(current: string | null, url: string, token: string): string | Conflict {
  const server = JSON.stringify({ type: 'http', url, headers: { Authorization: `Bearer ${token}` } })
  if (current === null || !current.trim()) return `{\n  "mcpServers": {\n    "${SERVER}": ${server}\n  }\n}\n`
  let parsed: unknown
  try {
    parsed = JSON.parse(current)
  } catch {
    return { state: 'conflict', kind: 'config' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: 'conflict', kind: 'config' }
  const root = rootProperties(current)
  const mcp = root.find((property) => property.key === 'mcpServers')
  if (!mcp) {
    const end = current.lastIndexOf('}') + 1
    return insertJson(current, current.indexOf('{'), end, 'mcpServers', `{ "${SERVER}": ${server} }`)
  }
  const existing = (parsed as { mcpServers?: unknown }).mcpServers
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return { state: 'conflict', kind: 'config' }
  if (SERVER in existing) return { state: 'conflict', kind: 'mcp' }
  return insertJson(current, mcp.start, mcp.end, SERVER, server)
}

async function atomic(path: string, contents: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  await rename(temporary, path)
}

/** Preflights first, so a user-owned entry or skill leaves every existing file untouched. */
export async function installAgent(request: AgentInstallRequest): Promise<AgentInstallResult> {
  if (!validToken(request.token)) throw new Error('访问令牌无效')
  endpoint(request.endpoint)
  const target = targetFor(request.client, request.home)
  await directory(target.configDir)
  await directory(target.skillParent)
  await directory(target.skills)
  const current = await text(target.config)
  const config =
    request.client === 'codex'
      ? codexConfig(current, request.endpoint, request.token)
      : claudeConfig(current, request.endpoint, request.token)
  if (typeof config !== 'string') return config
  const skill = await existingSkills(target.skills)
  if (skill) return { state: 'conflict', kind: 'skill', name: skill }
  for (const name of SKILLS) {
    const source = join(request.skillSource, name)
    const sourceState = await lstat(source)
    if (!sourceState.isDirectory() || sourceState.isSymbolicLink()) throw new Error('PiCreation 技能文件不完整')
  }
  const plan: AgentInstallPlan = { client: request.client, config: target.config, skills: target.skills, skillNames: SKILLS }
  if (!(await request.confirm(plan))) return { state: 'cancelled' }
  await atomic(target.config, config)
  for (const name of SKILLS)
    await cp(join(request.skillSource, name), join(target.skills, name), { recursive: true, force: false, errorOnExist: true })
  return { state: 'installed' }
}
