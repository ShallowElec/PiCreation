/**
 * Both ends of the admin channel. The kernel answers `POST /admin/<name>` (`ADMIN_CALLS`) only from this machine and
 * only with `Authorization: Admin <secret>`, the secret being made new at each start and kept in `<data>/admin.secret`,
 * readable by this user alone, beside `<data>/kernel.json` with the port. Holding the launch token is not enough: a
 * page and a plugin's page code have it, and neither may make tokens or allow a plugin. The CLI's `tokens`, `pair` and
 * `plugins` subcommands are the other end.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { writeAtomic } from './project'
import { consentText, type ADMIN_CALLS, type TokenRequest } from './shared/admin'
import { ROLES, SCOPES, type Principal, type Scope } from './shared/auth'
import type { ClientCalls } from './shared/rpc'

const SECRET_FILE = 'admin.secret'
const KERNEL_FILE = 'kernel.json'

/** A loopback peer, IPv4 (also as an IPv4-mapped IPv6 address) or IPv6. */
const LOOPBACK = /^(?:(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1)$/

/** Whether `peer`, a socket's remote address, is this machine. */
export const isLoopback = (peer: string | undefined): boolean => peer !== undefined && LOOPBACK.test(peer)

export const adminSecret = () => randomBytes(32).toString('base64url')

/** Whether a request from `peer` with the header `authorization` may use the admin channel whose secret is `secret`. */
export function acceptsAdmin(peer: string | undefined, authorization: string | undefined, secret: string): boolean {
  if (!isLoopback(peer)) return false
  const given = Buffer.from(authorization?.match(/^Admin (.+)$/)?.[1] ?? '')
  const expected = Buffer.from(secret)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * Writes where the CLI finds the running kernel, on `port` and over HTTPS when `https`; the function returned removes
 * both files again, at a clean exit.
 */
export async function publishAdmin(dataDir: string, port: number, https: boolean, secret: string): Promise<() => Promise<void>> {
  await writeAtomic(join(dataDir, SECRET_FILE), secret, 0o600)
  await writeAtomic(join(dataDir, KERNEL_FILE), JSON.stringify({ port, https, pid: process.pid }), 0o600)
  return async () => {
    await rm(join(dataDir, SECRET_FILE), { force: true })
    await rm(join(dataDir, KERNEL_FILE), { force: true })
  }
}

type AdminCalls = ClientCalls<typeof ADMIN_CALLS>

/**
 * Posts `body` to the kernel on this machine and reads the answer. Over HTTPS the certificate is not checked: it names
 * the machine on its network, never 127.0.0.1, and on loopback the port from `kernel.json`, which only this user can
 * read, is what says the kernel is there, as it is over HTTP.
 */
const post = (url: string, authorization: string, body: string) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const send = url.startsWith('https:') ? httpsRequest : httpRequest
    send(url, { method: 'POST', headers: { authorization }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res
        .on('data', (chunk: Buffer) => chunks.push(chunk))
        .on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
        .on('error', reject)
    })
      .on('error', reject)
      .end(body)
  })

/** Calls the admin channel of the kernel running on `dataDir`. */
async function adminCall<N extends keyof AdminCalls>(
  dataDir: string,
  name: N,
  ...args: Parameters<AdminCalls[N]>
): Promise<Awaited<ReturnType<AdminCalls[N]>>> {
  const read = (file: string) =>
    readFile(join(dataDir, file), 'utf8').catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`no kernel is running on ${dataDir}`)
      throw error
    })
  const { port, https } = JSON.parse(await read(KERNEL_FILE)) as { port: number; https?: boolean }
  const url = `${https ? 'https' : 'http'}://127.0.0.1:${port}/admin/${name}`
  const res = await post(url, `Admin ${await read(SECRET_FILE)}`, JSON.stringify(args))
  const body = JSON.parse(res.text) as unknown
  if (res.status !== 200) throw new Error((body as { error?: string }).error ?? `the kernel answered ${res.status}`)
  return body as Awaited<ReturnType<AdminCalls[N]>>
}

const DAY_MS = 24 * 60 * 60 * 1000

/** `7d`, `12h` or `never`, as ms or null. */
function expiry(text: string): number | null {
  if (text === 'never') return null
  const [, n, unit] = /^(\d+)([hd])$/.exec(text) ?? []
  if (!n || Number(n) === 0) throw new Error(`--expires takes a count of hours or days, such as 12h or 7d, or never; not ${text}`)
  return Number(n) * (unit === 'h' ? DAY_MS / 24 : DAY_MS)
}

const line = (p: Principal) =>
  [
    p.id,
    p.name,
    p.kind,
    p.scopes.join(','),
    p.expiresAt === null ? 'never expires' : `expires ${new Date(p.expiresAt).toISOString()}`,
    p.lastUsedAt === undefined ? 'never used' : `last used ${new Date(p.lastUsedAt).toISOString()}`,
  ].join('\t')

const TOKENS_USAGE = `picreation-kernel tokens create --data <dir> --name <name> --role editor|viewer --expires <n>d|<n>h|never
picreation-kernel tokens create --data <dir> --name <name> --kind agent --scopes view[,edit[,run]] [--allowance <amount><currency>] --expires <n>d|<n>h|never
picreation-kernel tokens list --data <dir>
picreation-kernel tokens revoke --data <dir> <id>`

/** The scopes of an agent's three tiers, reading, editing and running too: a token with others has no tier at `/mcp`. */
const AGENT_SCOPES = ['view', 'view,edit', 'view,edit,run']

/** `5CNY` or `0.5USD`, what an agent may spend without asking, as a cost. */
function allowance(text: string): NonNullable<TokenRequest['limits']>['allowance'] {
  const [, amount, currency] = /^(\d+(?:\.\d+)?)([A-Z]{3})$/.exec(text) ?? []
  if (!amount || !currency) throw new Error(`--allowance takes an amount and a currency code, such as 5CNY or 0.5USD; not ${text}`)
  return { amount: Number(amount), currency }
}

/**
 * `picreation-kernel tokens …` against the kernel running on `--data`; `print` gets each line of output. `create`
 * prints the token, which is shown this once.
 */
export async function tokensCommand(argv: string[], print: (line: string) => void): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      data: { type: 'string' },
      name: { type: 'string' },
      role: { type: 'string' },
      kind: { type: 'string' },
      scopes: { type: 'string' },
      allowance: { type: 'string' },
      expires: { type: 'string' },
    },
  })
  const [command, id, ...extra] = positionals
  const { data, name, role, kind, scopes, expires } = values
  if (!data || extra.length) throw new Error(TOKENS_USAGE)
  if (command === 'create') {
    if (!name || !expires || id !== undefined) throw new Error(TOKENS_USAGE)
    const ttlMs = expiry(expires)
    let request: TokenRequest
    if (kind === 'agent') {
      if (role !== undefined || scopes === undefined || !AGENT_SCOPES.includes(scopes)) throw new Error(TOKENS_USAGE)
      const cap = values.allowance === undefined ? undefined : allowance(values.allowance)
      request = { name, kind, scopes: scopes.split(',') as Scope[], ttlMs, ...(cap ? { limits: { allowance: cap } } : {}) }
    } else {
      if (kind !== undefined || scopes !== undefined || values.allowance !== undefined || (role !== 'editor' && role !== 'viewer'))
        throw new Error(TOKENS_USAGE)
      request = { name, kind: 'person', scopes: [...ROLES[role]], ttlMs }
    }
    const { token } = await adminCall(data, 'tokens.create', request)
    return print(token)
  }
  if (command === 'list' && id === undefined) {
    for (const principal of await adminCall(data, 'tokens.list')) print(line(principal))
    return
  }
  if (command !== 'revoke' || id === undefined) throw new Error(TOKENS_USAGE)
  await adminCall(data, 'tokens.revoke', { id })
}

const PAIR_USAGE = `picreation-kernel pair --data <dir> --role editor|viewer --expires <n>d|<n>h|never
picreation-kernel pair --data <dir> --scopes <scope>[,<scope>...] --expires <n>d|<n>h|never`

/**
 * `picreation-kernel pair …` against the kernel running on `--data`: prints a pairing code, then each address a device
 * opens to type it at.
 */
export async function pairCommand(argv: string[], print: (line: string) => void): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { data: { type: 'string' }, role: { type: 'string' }, scopes: { type: 'string' }, expires: { type: 'string' } },
  })
  const { data, role, scopes, expires } = values
  if (!data || !expires || positionals.length || (role === undefined) === (scopes === undefined)) throw new Error(PAIR_USAGE)
  const ttlMs = expiry(expires)
  let request: { role: 'editor' | 'viewer'; ttlMs: number | null } | { scopes: Scope[]; ttlMs: number | null }
  if (role !== undefined) {
    if (role !== 'editor' && role !== 'viewer') throw new Error(PAIR_USAGE)
    request = { role, ttlMs }
  } else {
    const named = (scopes ?? '').split(',')
    const unknown = named.filter((scope) => !(SCOPES as readonly string[]).includes(scope))
    if (unknown.length) throw new Error(`--scopes takes ${SCOPES.join(', ')}; not ${unknown.join(', ')}`)
    request = { scopes: named as Scope[], ttlMs }
  }
  const { code, urls } = await adminCall(data, 'pair.start', request)
  print(code)
  for (const url of urls) print(url)
}

const PLUGINS_USAGE = 'picreation-kernel plugins consent --data <dir> <id>'

/**
 * `picreation-kernel plugins consent …` against the kernel running on `--data`: prints what installed plugin `<id>`
 * waits for the user to allow, asks with `ask`, and allows it only when the answer is y.
 */
export async function pluginsCommand(
  argv: string[],
  print: (line: string) => void,
  ask: (question: string) => Promise<string>,
): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { data: { type: 'string' } } })
  const [command, id, ...extra] = positionals
  if (command !== 'consent' || !id || extra.length || !values.data) throw new Error(PLUGINS_USAGE)
  const pending = await adminCall(values.data, 'plugins.pending', { id })
  const { question, lines } = consentText(pending)
  print(question)
  for (const text of lines) print(`  ${text}`)
  if ((await ask('输入 y 允许，其他任何输入取消：')).trim().toLowerCase() !== 'y')
    return print(pending.update ? '已取消，继续使用现在的版本。' : '已取消，插件保持停用。')
  await adminCall(values.data, 'plugins.consent', { id, version: pending.plugin.version })
  print('已允许，插件正在启动。')
}
