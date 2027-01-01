/**
 * The kernel on HTTP, the one way shells and pages reach it: calls as `POST /rpc/<name>` with a JSON array of
 * arguments, pushed events as one Server-Sent Events stream at `GET /events` (event name = channel), pictures, videos
 * and sound at `GET /assets/<id>` (with byte ranges, so a video can be sought without loading it all) and small
 * pictures at `GET /thumbs/<width>/<id>` in the widths of `THUMB_WIDTHS`, a running picture's newest preview at
 * `GET /previews/<node>`, imports as `POST /assets`, and the web UI itself from `webRoot`. A project bundle for
 * `importProject` is posted to `POST /projects/import`, which answers `{ upload }`; a plugin archive from an owner's page
 * on a server, to `POST /plugin-archive`, which answers `{ source }` for `installPlugin` (`Kernel.uploadPluginArchive`).
 *
 * Downloads readied by `prepareDownload` are `GET /export/<id>/<file name>`, and the small pictures of a project in the
 * library `GET /library/<key>/thumbs/<width>/<id>`, by the key `listProjects` gave it. A file for 素材库 is posted to
 * `POST /materials`, which answers `{ upload }` for `addMaterials`; its files are `GET /materials/<hash>/file`, with byte
 * ranges, and small pictures of them `GET /materials/<hash>/thumbs/<width>`. A plugin's page module and the
 * files beside it are `GET /plugins/<id>[@<tag>]/ui/<path>`, the files `Kernel.pluginFile` allows. The skills
 * external agents are offered over MCP are also files, `GET /skills/<skill>/<path>`, and zips of a whole one,
 * `GET /skills/<skill>.zip`, for clients that install skills as files.
 *
 * A page names its browser tab with the same id in the `x-picreation-client` header of its calls and in
 * `GET /events?client=<id>`; it counts as there while that stream is open. `POST /events` is the same stream, for a page
 * behind a proxy that holds a GET's answer back until it ends, as Cloudflare's quick tunnels do, but streams a POST's.
 *
 * Everything but `GET /hello` and share links needs a token, the launch token or one made through the admin channel
 * (see `Principals`): as `Authorization: Bearer <token>` from programs, or as the cookie a page gets by opening
 * `/?token=<token>` once, so `<img>` and EventSource, which send no headers, carry it too. The cookie is HttpOnly and
 * SameSite=Strict: no script can read it and no other site can send it. What a token may do is its scopes: each call
 * and channel names the one it needs, pictures and events need `view`, uploads `edit`. A stream ends when its token is
 * revoked or expires.
 *
 * Behind a server's gateway (`ServeOptions.principalHeader`), a request with the launch token and the header
 * `x-picreation-principal` is served as the person it names, with no more than the launch token may do and kept to
 * their own folder (see `principalFor` and `jail.ts`); its `x-picreation-request` is the gateway's id of the request,
 * which the calls in it cite to act on the server's worker as its admin (`REQUEST_HEADER`).
 *
 * With `tls`, the server speaks HTTPS with the owner's certificate and the cookie is also Secure. Renewing the files in
 * place is picked up without a restart: a pair that does not load is logged, and the one before keeps being served.
 *
 * A browser that opens `/` without a working token is shown 输入配对码: the six digits of a code made at the kernel's
 * machine (`Principals.startPairing`) and a device name, posted as a form to `POST /pair`, which redeems the code, sets
 * the cookie for the device's token and sends the browser on to `/`. Each address may try 10 codes a minute. A program
 * posts `{ code, name }` as JSON instead and is answered `{ token, expiresAt }`: the browser extension pairs so, from
 * its own origin, which is let read `/pair` and the calls of the `sites` scope across origins, and nothing else.
 *
 * The admin channel, `POST /admin/<name>`, takes no token but the admin secret, and only from this machine (see
 * `admin.ts`). External agents' MCP, `/mcp`, takes an agent's token and nothing else, also only from this machine (see
 * `mcp/server.ts`), and an agent's token opens nothing else: every other route answers it 401. Behind a server's
 * gateway, the agent a principal header names is held so too.
 *
 * A share link, `/s/<id>?k=<key>`, opens the share page with the share's own key, which opens nothing else:
 * `GET /s/<id>/data` (the share as viewer `v` sees it), `GET /s/<id>/p/<n>` and `/t/<n>` (its pictures, full and small)
 * and `POST /s/<id>/like`, each with `k`, and the files the share page itself loads. A listener `sharesOnly` serves
 * these alone, as the one a desktop opens on its network for share links (`lanShare` in `shared/admin.ts`): it reads no
 * token or cookie, and answers every other route, `/hello`, the page, calls, events, pairing, the admin channel and MCP
 * among them, 404.
 *
 * A kernel with a `base` other than `/` serves all of this under it, `/p/x/rpc/<name>` for `/rpc/<name>` at base
 * `/p/x/`: a request outside it is 404, and the base without its trailing slash is redirected to it, as the page's
 * relative addresses resolve against the folder it is in. Share links the page makes stay at the root (`/s/…`); routing
 * them to the kernel is the server's.
 *
 * A `WorkerKernel` serves its clients alone: `GET /hello`, calls, events, the inputs of its jobs as
 * `PUT /files/<sha256>` with the bytes, and of each job (see `workerJobs.ts`) its events as Server-Sent Events from
 * number `from` on at `GET /jobs/<job>/events?from=<n>`, its newest preview at `GET /jobs/<job>/preview` and the files
 * it made at `GET /jobs/<job>/<index>`, all needing `run`, a job's only to the client that submitted it and the admin;
 * files are streamed. Every other route, the page, share
 * links, pairing, the admin channel and MCP among them, is 404.
 */
import { constants, createReadStream, watch } from 'node:fs'
import { open, readFile, stat, type FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSecureServer, type Server as SecureServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { acceptsAdmin, isLoopback } from './admin'
import { ownFolder, shownEvent } from './ownFolder'
import { isFor, isPersonChannel } from './personal'
import { BUNDLE_LIMIT } from './bundle'
import { projectMesh } from './project'
import { codePage } from './codePage'
import { accountOf, PRINCIPAL_HEADER, principalFor, refusal, REQUEST_HEADER } from './auth'
import type { FileStore } from './fileStore'
import type { Kernel, WorkerKernel } from './kernel'
import { Unreachable } from './machines/client'
import { checkAccount } from './worker'
import type { WorkerClients } from './workerClients'
import { callerOf, type WorkerJobs } from './workerJobs'
import { sendFetchResponse, toFetchRequest } from './mcp/fetch'
import { mcpRefusal } from './mcp/server'
import type { TlsFiles } from './shared/admin'
import { CALLS, CHANNELS, EVENTS, PROTOCOL, type Events, type Hello, type HistoryNews, type Update } from './shared/api'
import type { Principal, Scope } from './shared/auth'
import { ASSET_TYPES, assetType, MESH_ID } from './shared/mediaId'
import { ACCOUNT_HEADER } from './shared/calls/worker'
import { inWords, UNKNOWN } from './shared/reason'
import { CLIENT_HEADER, KernelError, STATUS, type ErrorCode } from './shared/rpc'
import { isThumbWidth } from './shared/thumbs'
import { told } from './told'

export interface ServeOptions {
  /** 127.0.0.1 to serve this machine only; another address or 0.0.0.0 to serve a network. */
  host: string
  /** 0 picks a free port. */
  port: number
  /**
   * When `port` is taken, listen on the next free one above it rather than fail, so a shell that starts its kernel on
   * a fixed port still starts while something else holds it.
   */
  nextFree?: boolean
  /** The secret the admin channel takes; without it there is no admin channel. */
  adminSecret?: string
  /** The built web UI; without it only the API is served. */
  webRoot?: string
  /** The certificate and key to serve HTTPS with; without them the server speaks plain HTTP. */
  tls?: TlsFiles
  /**
   * Serves a request with the launch token and `PRINCIPAL_HEADER` as the person the header names (`principalFor`), as
   * the gateway in front of a server's kernels sends them; a request with the header and any other token, or none, is
   * refused. Without it the header is ignored. Only a kernel whose listener the gateway alone reaches may be told so.
   * `people` is the folder each person's own is in, which the header must name as theirs.
   */
  principalHeader?: { people: string }
  /** Serves share links and the files of the share page, and nothing else (see above). */
  sharesOnly?: boolean
}

export interface Server {
  port: number
  /** The address to open, without a token: the kernel's base on the listener. */
  url: string
  close(): Promise<void>
}

/**
 * `given` as a kernel's base: a path that starts and ends with `/`, the end added when it lacks it; null for one that is
 * not a plain path, whose routes a browser would not reach as written (`..`, or characters it escapes).
 */
export function basePath(given: string): string | null {
  const base = given.endsWith('/') ? given : `${given}/`
  const plain = /^\/(?:[A-Za-z0-9._~-]+\/)*$/.test(base) && !base.split('/').some((part) => part === '.' || part === '..')
  return plain ? base : null
}

/** How many ports above a taken one `nextFree` tries; a run of taken ports that long means something else is wrong. */
const NEXT_FREE_TRIES = 100

/** Pictures are content-addressed, so a browser may keep them for good. */
const IMMUTABLE = 'private, max-age=31536000, immutable'
/** The largest call body taken, in bytes: well above any list of arguments, so only a broken or hostile client meets it. */
export const RPC_BODY_LIMIT = 32 * 1024 * 1024
/** A stream with nothing to say is still written to now and then, so a tunnel or proxy that drops idle connections keeps it. */
const KEEPALIVE_MS = 25_000
/**
 * How often open streams are looked at for a token that expired since, or a worker client's revoked by another process;
 * a call checks its token as it comes.
 */
const EXPIRY_SWEEP_MS = 60_000

/** How many codes one address may try at `/pair` in a minute, on top of the five wrong ones that void a code. */
const PAIR_TRIES = 10
const PAIR_WINDOW_MS = 60_000

/** A browser extension's own pages, in Chrome and Edge or in Firefox. */
export const EXTENSION_ORIGIN = /^(?:chrome|moz)-extension:\/\/[a-z0-9-]+$/
/** The calls the browser extension's token may make: those that take the `sites` scope. */
export const SITES_CALLS = new Set(
  Object.entries(CALLS)
    .filter(([, { scope }]) => (typeof scope === 'string' ? [scope] : scope).includes('sites'))
    .map(([name]) => name),
)
/**
 * How long the certificate files must stay unchanged before they are loaded: a renewal writes the certificate and the
 * key one after the other, and loading between the two would pair the new certificate with the old key.
 */
const TLS_SETTLE_MS = 1000
/** The longest a browser keeps a cookie, 400 days: what a device's token that never expires is kept for. */
const COOKIE_MAX_S = 400 * 24 * 60 * 60

const NO_TOKEN = '缺少访问令牌：用 PiCreation 启动时给出的完整地址打开'
const BAD_TOKEN = '访问链接已过期或无效：请向项目所有者重新获取。'
const WRONG_CODE = '配对码不对或已失效：在运行 PiCreation 的电脑上重新生成。'
const TOO_MANY = '尝试次数过多：一分钟后再试。'
export const TOO_LARGE_BUNDLE = '项目文件超过 4 GB'
/** Large video and sound uploads share the project's 4 GB import ceiling, but stream rather than buffer. */
const TOO_LARGE_MEDIA = '媒体文件超过 4 GB'
/** The most a plugin archive sent from a page may be: plugins bring code, not models. */
export const PLUGIN_ARCHIVE_LIMIT = 256 * 1024 * 1024
export const TOO_LARGE_PLUGIN = '插件包超过 256 MB'
const NO_AGENT_TOKEN = 'MCP 需要 Agent 令牌：Authorization: Bearer <令牌>'
const MCP_ONLY = 'Agent 令牌只能用于 /mcp'
const GATEWAY_ONLY = '只有网关能替别人访问内核'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  ...ASSET_TYPES,
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.zip': 'application/zip',
}

const json = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value ?? null))
const fail = (res: ServerResponse, status: number, error: string) => json(res, status, { error })
/** A failed call: the message, and the code a client acts on. */
const failCall = (res: ServerResponse, status: number, code: ErrorCode, error: string, detail?: string) =>
  json(res, status, { error, code, detail })

/**
 * Turns away a request without the token: a person who opened the address in a browser reads why on a page, a
 * program gets the same reason as JSON.
 */
function refuse(req: IncomingMessage, res: ServerResponse, reason: string, status = 401): void {
  if (req.method !== 'GET' || !req.headers.accept?.includes('text/html')) {
    fail(res, status, reason)
    return
  }
  const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>PiCreation</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0c0a;color:#e8e2d6;font:15px/1.7 system-ui,sans-serif">
<main style="max-width:420px;padding:24px"><h1 style="font-size:20px;font-weight:600;margin:0 0 8px">无法访问 PiCreation</h1>
<p style="margin:0;color:#a59f94">${reason}</p></main></body></html>`
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page)
}

/**
 * A device's name as a person will read it in the list of devices: its browser and the platform the browser names, as
 * 「Chrome（Linux）」. Edge and Opera also name Chrome, and Chrome names Safari, so each is tried before the one it names.
 */
const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]
const PLATFORMS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Macintosh/, 'Mac'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
]
export function platform(userAgent = ''): string {
  const [browser, system] = [BROWSERS, PLATFORMS].map((names) => names.find(([pattern]) => pattern.test(userAgent))?.[1])
  if (browser && system) return `${browser}（${system}）`
  return browser ?? system ?? '新设备'
}

/** The page a browser without a token is shown: six boxes for the code and the device's name. */
function pairingPage(req: IncomingMessage, res: ServerResponse, status = 200, problem?: string): void {
  codePage(res, {
    status,
    title: '连接 PiCreation',
    heading: '输入配对码',
    text: '在运行 PiCreation 的电脑上生成配对码，5 分钟内在这里输入。',
    action: 'pair',
    device: platform(req.headers['user-agent']),
    button: '连接',
    problem,
  })
}

/**
 * The code and device name a pairing posts: from a pairing page's form, a digit to a box, or as a program's JSON
 * `{ code, name? }`; null when the JSON is not that.
 */
function pairingOf(text: string, asJson: boolean): { code: string; name: string } | null {
  if (!asJson) {
    const form = new URLSearchParams(text)
    return { code: form.getAll('code').join(''), name: form.get('name') ?? '' }
  }
  let sent: { code?: unknown; name?: unknown } | null
  try {
    sent = JSON.parse(text) as typeof sent
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
  const { code, name = '' } = sent ?? {}
  return typeof code === 'string' && typeof name === 'string' ? { code, name } : null
}

/** Whether `address` may try one more code: each may try `limit` in every window of `windowMs`. */
export function attemptLimit(limit: number, windowMs: number): (address: string) => boolean {
  const tried = new Map<string, { since: number; count: number }>()
  return (address) => {
    const now = Date.now()
    for (const [known, { since }] of tried) if (now - since >= windowMs) tried.delete(known)
    const entry = tried.get(address) ?? { since: now, count: 0 }
    tried.set(address, entry)
    return ++entry.count <= limit
  }
}

export class TooLarge extends Error {}

/**
 * The request's body. One over `limit` is read to its end but not kept, then refused: stopping early would drop the
 * connection before the sender could read why.
 */
export async function body(req: IncomingMessage, limit = Infinity): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size <= limit) chunks.push(chunk as Buffer)
  }
  if (size > limit) throw new TooLarge(`the body is larger than ${limit} bytes`)
  return Buffer.concat(chunks)
}

/** The request's body as it comes, ending in an error once it passes `limit` bytes. */
async function* limited(req: IncomingMessage, limit: number, why = TOO_LARGE_BUNDLE): AsyncGenerator<Uint8Array> {
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new TooLarge(why)
    yield chunk as Buffer
  }
}

/** Writes to a response, waiting while its buffer is full, so a large download is not held in memory all at once. */
const writer = (res: ServerResponse) => (chunk: Uint8Array) =>
  new Promise<void>((resolve, reject) => {
    if (res.destroyed) return reject(new Error('the download was stopped'))
    if (res.write(chunk)) return resolve()
    res.once('drain', resolve)
    res.once('close', () => reject(new Error('the download was stopped')))
  })

/**
 * Sends a file, or the one byte range a `Range` header asks for, which is how a browser seeks in a video; false when
 * there is no such file. Several ranges in one request are answered with the whole file, which the standard allows.
 */
async function sendFile(req: IncomingMessage, res: ServerResponse, path: string | Buffer | FileHandle, type: string): Promise<boolean> {
  const preview = typeof path !== 'string' && !Buffer.isBuffer(path)
  const size = Buffer.isBuffer(path)
    ? path.length
    : await (typeof path === 'string' ? stat(path) : path.stat()).then(
        (s) => (s.isFile() && (!preview || s.nlink === 1) ? s.size : null),
        (error: unknown) => {
          if (missing(error)) return null
          throw error
        },
      )
  if (size === null) return false
  const headers = { 'content-type': type, 'cache-control': preview ? 'private, no-store' : IMMUTABLE, 'accept-ranges': 'bytes' }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  let [start, end] = [0, size - 1]
  if (range && (range[1] || range[2])) {
    // `bytes=-n` is the last n bytes.
    ;[start, end] = range[1]
      ? [Number(range[1]), range[2] ? Math.min(Number(range[2]), size - 1) : size - 1]
      : [Math.max(0, size - Number(range[2])), size - 1]
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` }).end()
      return true
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 })
  } else res.writeHead(200, { ...headers, 'content-length': size })
  if (size === 0) {
    res.end()
    return true
  }
  // A browser that seeks again drops the request it no longer needs; that is not a failure.
  const source =
    typeof path === 'string'
      ? createReadStream(path, { start, end })
      : Buffer.isBuffer(path)
        ? [path.subarray(start, end + 1)]
        : path.createReadStream({ start, end, autoClose: false })
  await pipeline(source, res).catch((error: unknown) => {
    if (!res.destroyed) throw error
  })
  return true
}

/** A workprint can disappear while the monitor seeks. Inspect and stream the same file, never a replacement link. */
async function sendPreview(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error: unknown) => {
    if (missing(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return null
    throw error
  })
  if (!file) return false
  try {
    return await sendFile(req, res, file, assetType(path))
  } finally {
    await file.close()
  }
}

const NOT_SHARED = '此分享链接无效或已被撤销。'
/** A share link's routes: the page at `/s/<id>`, and its data, likes, pictures (`p`) and small pictures (`t`). */
const SHARE_ROUTE = /^\/s\/([A-Za-z0-9_-]+)(?:\/(data|like|p|t)(?:\/(\d+))?)?$/

/** A path with its percent escapes decoded; null when they are malformed, as no file's name is. */
function decoded(path: string): string | null {
  try {
    return decodeURIComponent(path)
  } catch (error) {
    if (error instanceof URIError) return null
    throw error
  }
}

const missing = (error: unknown) => ['ENOENT', 'EISDIR', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

export const readTls = async ({ cert, key }: TlsFiles) => {
  const [certPem, keyPem] = await Promise.all([readFile(cert), readFile(key)])
  return { cert: certPem, key: keyPem }
}

/**
 * Sends the file of the built web UI in `root` at `path`, `/` separated; false when there is none, or `path` leads out
 * of `root`.
 */
export async function sendWebFile(res: ServerResponse, root: string, path: string): Promise<boolean> {
  const name = decoded(path)
  const file = name === null ? null : join(root, name)
  if (!file?.startsWith(root + sep)) return false
  const bytes = await readFile(file).catch((error: unknown) => {
    if (missing(error)) return null
    throw error
  })
  if (!bytes) return false
  // The page and its scripts change with every build, so the browser asks again rather than run an old one.
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }).end(bytes)
  return true
}

/**
 * Whether `path` is a file under `/static/` that the share page of the web UI in `root` loads, as its HTML names them:
 * the only part of the web UI served without a token.
 */
export async function sharePageFile(root: string | undefined, path: string): Promise<boolean> {
  if (!root || !path.startsWith('/static/')) return false
  const html = await readFile(join(root, 'share.html'), 'utf8').catch(() => null)
  // The page has <base href="/">, so the names in it are relative to the root.
  return !!html && [...html.matchAll(/(?:src|href)="([^"]+)"/g)].some((m) => m[1] && new URL(m[1], 'http://kernel/').pathname === path)
}

/**
 * Serves the certificate and key again once their files change, until the returned function is called. Their folders
 * are watched rather than the files: a renewal (certbot, `tailscale cert`) replaces a file by renaming another over it,
 * after which a watch on the old file hears nothing more.
 */
export function renewTls(server: SecureServer, tls: TlsFiles, failed: (message: string) => void): () => void {
  const names = new Set([basename(tls.cert), basename(tls.key)])
  let timer: NodeJS.Timeout | undefined
  const reload = () =>
    readTls(tls)
      .then((pair) => server.setSecureContext(pair))
      .catch((error: unknown) =>
        failed(
          `could not load the TLS certificate ${tls.cert} with ${tls.key}, still serving the one before: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
  const watchers = [...new Set([dirname(tls.cert), dirname(tls.key)])].flatMap((folder) => {
    // The pair is loaded already, so a folder that cannot be watched (not listable, or out of inotify watches) costs
    // only the renewal, and must not fail a listener that is already open.
    try {
      return [
        watch(folder, (_, name) => {
          // Some systems do not say which file changed.
          if (name !== null && !names.has(name)) return
          clearTimeout(timer)
          timer = setTimeout(() => void reload(), TLS_SETTLE_MS)
        }).on('error', (error) => failed(`stopped watching ${folder} for a renewed TLS certificate: ${error.message}`)),
      ]
    } catch (error) {
      failed(
        `cannot watch ${folder}, so a renewed TLS certificate there will not be loaded until restart: ${error instanceof Error ? error.message : String(error)}`,
      )
      return []
    }
  })
  return () => {
    clearTimeout(timer)
    for (const watcher of watchers) watcher.close()
  }
}

export async function serve(
  kernel: Kernel | WorkerKernel,
  { host, port, nextFree, adminSecret, webRoot, tls, principalHeader, sharesOnly }: ServeOptions,
): Promise<Server> {
  // First, so a certificate that does not load stops the server before anything else is set up, with OpenSSL's reason.
  const secure = tls && createSecureServer(await readTls(tls))
  const server = secure || createServer()
  const isProject = 'admin' in kernel
  // Workers have no project or pages. Only these person channels describe the machine to its clients.
  const channels = isProject
    ? CHANNELS
    : CHANNELS.filter(
        (channel) => EVENTS[channel].kind === 'machine' || channel === 'backend' || channel === 'plugins' || channel === 'server',
      )
  // Cookies are not kept apart by port, so two kernels on one host need a cookie each.
  let cookie = ''
  const { base } = kernel
  /** The token a request carries, from its header or else its cookie; undefined when it carries none. */
  const credential = (req: IncomingMessage) => {
    const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
    if (bearer !== undefined) return bearer
    const sent = req.headers.cookie
      ?.split(/;\s*/)
      .find((c) => c.startsWith(`${cookie}=`))
      ?.slice(cookie.length + 1)
    return sent === undefined ? undefined : decodeURIComponent(sent)
  }

  /** Sets the cookie that carries `token`; one with a lifetime outlives the browser's session for as long. */
  const setCookie = (token: string, maxAgeS?: number) =>
    `${cookie}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=${base}${tls ? '; Secure' : ''}${maxAgeS === undefined ? '' : `; Max-Age=${maxAgeS}`}`

  let mayTry: ReturnType<typeof attemptLimit> | undefined
  /**
   * Redeems a pairing code. A pairing page's form lets the browser in as the device it names, by the cookie; a program,
   * such as the browser extension, posts JSON and is given the token itself, as it calls with `Authorization` and keeps
   * no cookie of the kernel's.
   */
  async function pair(kernel: Kernel, req: IncomingMessage, res: ServerResponse) {
    const program = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json'
    const turnAway = (status: number, why: string) =>
      program ? failCall(res, status, status === 429 ? 'refused' : 'invalid', why) : pairingPage(req, res, status, why)
    mayTry ??= attemptLimit(PAIR_TRIES, PAIR_WINDOW_MS)
    if (!mayTry(req.socket.remoteAddress ?? '')) return turnAway(429, TOO_MANY)
    const sent = pairingOf((await body(req, 4096)).toString('utf8'), program)
    if (!sent) return failCall(res, 400, 'invalid', 'a pairing is { code, name? }')
    // Control characters would break the lines the device list is printed in.
    const name = sent.name.replace(/\p{C}/gu, ' ').trim().slice(0, 40) || platform(req.headers['user-agent'])
    // A code that is not six digits cannot be one, and is no guess at one either.
    const redeemed = /^\d{6}$/.test(sent.code) ? await kernel.redeem(sent.code, name) : null
    if (!redeemed) return turnAway(400, WRONG_CODE)
    const { expiresAt } = redeemed.principal
    if (program) return json(res, 200, { token: redeemed.token, expiresAt })
    const maxAgeS = expiresAt === null ? COOKIE_MAX_S : Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
    res.writeHead(303, { location: base, 'set-cookie': setCookie(redeemed.token, maxAgeS) }).end()
  }

  /**
   * The open event streams, MCP exchanges and requests by principal id, so a revoked or expired token's end; each removes
   * itself as it closes.
   */
  const streams = new Map<string, Set<{ principal: Principal; end(closed?: string): void }>>()
  const stopRevoke = kernel.onRevoke((id) => {
    for (const stream of streams.get(id) ?? []) stream.end()
  })
  // A person whose rights in the project a server's gateway changed: their pages hear why, if they lost it, then reconnect.
  const stopAccounts = isProject
    ? kernel.onAccountRevoked((account, closed) => {
        for (const set of streams.values()) for (const stream of set) if (stream.principal.account === account) stream.end(closed)
      })
    : undefined
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const set of streams.values())
      for (const stream of set) {
        const { principal } = stream
        if ((principal.expiresAt !== null && now >= principal.expiresAt) || kernel.workerClients?.revoked(principal)) stream.end()
      }
  }, EXPIRY_SWEEP_MS)
  sweep.unref()

  /**
   * Answers with what the person is told of `error`; on a server a full disk is one they cannot make room on, and only its
   * `owner` is told a folder of it.
   */
  const failed = (res: ServerResponse, { code, message, detail }: KernelError) => failCall(res, STATUS[code], code, message, detail)
  const failure = (error: unknown, owner = false) => told(error, principalHeader !== undefined, owner)

  /** Answers 403 with why, unless `principal` has `scope`. */
  const allowed = (res: ServerResponse, principal: Principal, scope: Scope) => {
    const why = refusal(principal, scope)
    if (why) failCall(res, STATUS.forbidden, 'forbidden', why)
    return !why
  }

  async function rpc(name: string, req: IncomingMessage, res: ServerResponse, principal: Principal, request: string | undefined) {
    let args: unknown
    try {
      args = JSON.parse((await body(req, RPC_BODY_LIMIT)).toString('utf8') || '[]')
    } catch (error) {
      if (error instanceof TooLarge) return failCall(res, 413, 'invalid', error.message)
      return failCall(res, 400, 'invalid', 'the body is not JSON')
    }
    const client = req.headers[CLIENT_HEADER]
    try {
      const ctx = {
        principal,
        ...(isLoopback(req.socket.remoteAddress) ? {} : { remote: true as const }),
        ...(typeof client === 'string' ? { client } : {}),
        ...(request === undefined ? {} : { request }),
      }
      json(res, 200, await kernel.dispatch(name, args, ctx))
    } catch (error) {
      const answer = failure(error, principal.scopes.includes('admin'))
      // Expected failures, such as a remote machine being away, are one line each; only a bug's stack helps. The line
      // gives the code and not the message, which may quote a machine's address and user, as an ssh failure does.
      if ((error instanceof KernelError && error.code !== 'internal') || error instanceof Unreachable)
        console.warn(`[rpc] ${name}: ${answer.code}`)
      else console.error('[rpc]', name, error)
      failed(res, answer)
    }
  }

  /** A call of the admin channel; the caller was let in by its peer address and the secret. */
  async function admin(kernel: Kernel, name: string, req: IncomingMessage, res: ServerResponse) {
    try {
      json(res, 200, await kernel.admin(name, JSON.parse((await body(req, RPC_BODY_LIMIT)).toString('utf8') || '[]')))
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TooLarge) return failCall(res, 400, 'invalid', error.message)
      if (!(error instanceof KernelError)) console.error('[admin]', name, error)
      failed(res, failure(error, true))
    }
  }

  /**
   * Counts `res` among what `principal` has open, until it closes; `end` is what the end of its token does to it, or with
   * `closed` that of its person's access to the project.
   */
  function track(res: ServerResponse, principal: Principal, end: (closed?: string) => void = () => res.destroy()) {
    const open = streams.get(principal.id) ?? new Set()
    streams.set(principal.id, open)
    const stream = { principal, end }
    open.add(stream)
    res.on('close', () => {
      open.delete(stream)
      if (!open.size) streams.delete(principal.id)
    })
  }

  /**
   * An external agent's MCP request. Only an agent's token opens it, never the cookie, the launch token or another
   * kind's: a page of this kernel, or a site posting from the person's browser, must not act as an agent. Behind a
   * server's gateway, the launch token with `PRINCIPAL_HEADER` naming an agent opens it too, never naming a person: the
   * gateway let the agent's token in, and checked where the request came from, at its own address, which is not this
   * machine's.
   */
  async function mcp(kernel: Kernel, req: IncomingMessage, res: ServerResponse) {
    const named = req.headers[PRINCIPAL_HEADER]
    const gated = principalHeader !== undefined && typeof named === 'string'
    const why = !gated && mcpRefusal(req.socket.remoteAddress, req.headers.host, req.headers.origin)
    if (why) return failCall(res, 403, 'forbidden', why)
    const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
    let principal = bearer === undefined ? null : kernel.authenticate(bearer)
    if (gated) {
      if (principal?.kind !== 'owner') return failCall(res, STATUS.forbidden, 'forbidden', GATEWAY_ONLY)
      try {
        principal = principalFor(named, principal, principalHeader.people)
        // Their budget and keys, which what the agent spends weighs on.
        await kernel.loadPerson(accountOf(principal))
      } catch (error) {
        if (error instanceof KernelError) return failed(res, failure(error))
        throw error
      }
    }
    if (principal?.kind !== 'agent') {
      res.setHeader('www-authenticate', 'Bearer')
      return failCall(res, 401, 'forbidden', NO_AGENT_TOKEN)
    }
    // Its client may have left while its person was read, as a page may (`events`).
    if (res.destroyed) return
    // A call can wait minutes on the person; its client leaving, or its token revoked, stops it there.
    const exchange = new AbortController()
    res.on('close', () => exchange.abort())
    track(res, principal)
    await sendFetchResponse(res, await kernel.mcp(toFetchRequest(req, exchange.signal), principal))
  }

  /**
   * The event stream, with the channels `principal` may hear; a page names its tab in `?client=`, and is there for the
   * kernel while the stream is open.
   */
  function events(req: IncomingMessage, res: ServerResponse, client: string | null, principal: Principal, request: string | undefined) {
    // Its page may have left, or a gateway ended it, while its person was read: its close, heard already, would never end it.
    if (res.destroyed) return
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    // A first line, so the page's EventSource opens now rather than at the first event.
    res.write(': connected\n\n')
    const hearer = { principal, client: client ?? undefined, remote: !isLoopback(req.socket.remoteAddress) }
    const own = ownFolder(principal)
    const stops = channels
      .filter((channel) => principal.scopes.includes(EVENTS[channel].scope))
      .map((channel) =>
        kernel.on(
          channel,
          (payload) => {
            if (!isFor(channel, payload, principal, hearer.client)) return
            // A person channel's news is made for this principal and page, questions included. A change names the steps
            // this principal's own undo and redo would take, which for anyone but the owner are only their own.
            const shown = isPersonChannel(channel)
              ? kernel.personal(channel, payload as Events[typeof channel], hearer)
              : isProject && (channel === 'update' || channel === 'history') && principal.kind !== 'owner'
                ? { ...(payload as Update | HistoryNews), history: kernel.historyOf(principal) }
                : payload
            res.write(`event: ${channel}\ndata: ${JSON.stringify(own ? shownEvent(own, channel, shown) : shown)}\n\n`)
          },
          principal,
          request,
        ),
      )
    const beat = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
    const disconnect = isProject && client ? kernel.connect(client, principal) : null
    track(res, principal, (closed) =>
      closed === undefined ? res.destroy() : res.end(`event: closed\ndata: ${JSON.stringify(closed)}\n\n`),
    )
    req.on('close', () => {
      clearInterval(beat)
      for (const stop of stops) stop()
      disconnect?.()
    })
  }

  /**
   * A worker's file by its SHA-256: `PUT` keeps the body, as long as its Content-Length says, streamed, as a video is
   * gigabytes. A file is sent back only as what a job made (`job`).
   */
  async function storeFile(
    req: IncomingMessage,
    res: ServerResponse,
    files: FileStore,
    clients: WorkerClients,
    key: string,
    principal: Principal,
  ) {
    if (!allowed(res, principal, 'run')) return
    if (req.method !== 'PUT') return fail(res, 405, 'not allowed')
    const length = req.headers['content-length']
    // The length is what the disk is checked for, before a byte is written.
    if (length === undefined) return failCall(res, 411, 'invalid', 'a file is sent with its Content-Length')
    const account = req.headers[ACCOUNT_HEADER]
    try {
      // A kernel client sends files only for an account it acts for, as it submits jobs.
      checkAccount(clients, { principal }, typeof account === 'string' ? account : undefined)
      await files.put(key, Number(length), req)
      return json(res, 200, null)
    } catch (error) {
      // A client that went away mid-file is not a failure of the worker's.
      if (res.destroyed) return
      if (error instanceof KernelError) return failed(res, failure(error))
      throw error
    }
  }

  /** A worker's job: its events from number `from` on, then as they happen, its newest preview, or a file it made. */
  async function job(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    jobs: WorkerJobs,
    files: FileStore,
    path: string,
    principal: Principal,
  ) {
    if (!allowed(res, principal, 'run')) return
    if (req.method !== 'GET') return fail(res, 405, 'not allowed')
    const [id = '', what = ''] = path.split('/')
    const caller = callerOf(principal)
    if (what === 'events') {
      const from = Number(url.searchParams.get('from') ?? 0)
      if (!Number.isSafeInteger(from) || from < 0)
        return failCall(res, 400, 'invalid', `from=${url.searchParams.get('from')} is not an event's number`)
      const start = () => {
        if (res.headersSent) return
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(': connected\n\n')
      }
      const stop = jobs.events(
        id,
        from,
        caller,
        (event) => {
          start()
          res.write(`event: job\ndata: ${JSON.stringify(event)}\n\n`)
        },
        // The client asks again from the next number for anything after the end, such as the job being acknowledged.
        () => {
          start()
          res.end()
        },
      )
      if (!stop) return failCall(res, 404, 'not-found', `no job ${id}`)
      start()
      if (res.writableEnded) return
      const beat = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
      track(res, principal)
      res.on('close', () => {
        clearInterval(beat)
        stop()
      })
      return
    }
    if (what === 'preview') {
      const png = jobs.preview(id, caller)
      if (!png) return fail(res, 404, 'no preview')
      return res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }).end(png)
    }
    const index = /^\d+$/.test(what) ? Number(what) : -1
    const key = jobs.output(id, index, caller)
    const file = key === null ? null : await files.get(key)
    if (!file) return failCall(res, 404, 'not-found', `job ${id} made no file ${what}`)
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': file.size, 'cache-control': IMMUTABLE })
    try {
      await pipeline(file.stream, res)
    } catch (error) {
      // A client that went away mid-file is not a failure of the worker's.
      if (!res.destroyed) throw error
    }
  }

  /** A thumbnail, or 404 when there is none yet; its address names its picture by hash, so it is kept for good if it is `lasting`. */
  function thumb(res: ServerResponse, bytes: Uint8Array | null | undefined, lasting = true) {
    if (!bytes) return fail(res.setHeader('cache-control', 'no-store'), 404, 'no such picture')
    res.writeHead(200, { 'content-type': TYPES['.webp'], 'cache-control': lasting ? IMMUTABLE : 'no-store' }).end(bytes)
  }

  async function picture(kernel: Kernel, req: IncomingMessage, res: ServerResponse, kind: string, id: string) {
    if (kind === 'thumbs') {
      const [, w, asset] = id.match(/^(\d+)\/([^/]+)$/) ?? []
      const width = Number(w)
      return thumb(res, asset && isThumbWidth(width) ? await kernel.thumbnail(asset, width) : null)
    }
    const path = kernel.assetPath(id)
    if (path && MESH_ID.test(id)) {
      // A GLB loader may follow embedded links. A project folder can change outside the app: serve only the bytes checked.
      const mesh = await projectMesh(path, id).catch((error: unknown) => {
        if (missing(error) || (error instanceof KernelError && error.code === 'invalid')) return null
        throw error
      })
      if (!mesh) return fail(res, 404, 'no such model')
      res.setHeader('x-content-type-options', 'nosniff')
      await sendFile(req, res, mesh.bytes, assetType(id))
      return
    }
    if (!path || !(await sendFile(req, res, path, assetType(id)))) fail(res, 404, 'no such picture')
  }

  /** A file of 素材库, or a small picture of it. */
  async function material(kernel: Kernel, req: IncomingMessage, res: ServerResponse, rest: string) {
    const [, hash = '', w] = rest.match(/^([0-9a-f]{64})\/(?:file|thumbs\/(\d+))$/) ?? []
    if (w !== undefined) {
      const width = Number(w)
      const shown = isThumbWidth(width) ? await kernel.materialThumbnail(hash, width) : null
      return thumb(res, shown?.bytes, shown?.lasting)
    }
    const file = await kernel.materialFile(hash)
    // Files come from any web page, and an SVG opened by itself would run its scripts with this page's token.
    res.setHeader('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox")
    res.setHeader('x-content-type-options', 'nosniff')
    if (!file || !(await sendFile(req, res, file.path, file.type))) fail(res, 404, 'no such material')
  }

  /** A share link's requests: the page, the share's data and pictures, and likes; all need the share's key. */
  async function shared(kernel: Kernel, req: IncomingMessage, res: ServerResponse, url: URL, id: string, part?: string, index?: string) {
    const access = kernel.share(id, url.searchParams.get('k') ?? '')
    if (!access) return refuse(req, res, NOT_SHARED, 404)
    const get = req.method === 'GET'
    if (!part && get) {
      const html = root && (await readFile(join(root, 'share.html')).catch(() => null))
      if (!html) return fail(res, 404, 'this kernel serves no share page')
      await access.visit()
      // The key is in the address; no request the page makes may pass it on.
      return res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end(html)
    }
    if (part === 'data' && get) return json(res, 200, access.view(url.searchParams.get('v') ?? ''))
    if ((part === 'p' || part === 't') && get && index) {
      const picture = access.picture(Number(index))
      if (!picture) return fail(res, 404, 'no such picture')
      // The share page's rows are about 300 px tall, so 512 px covers a picture in them and the full file waits for a click.
      if (part === 't') return thumb(res, await kernel.thumbnailAt(picture.asset, picture.path, 512))
      const bytes = await readFile(picture.path).catch((error: unknown) => {
        if (missing(error)) return null
        throw error
      })
      if (!bytes) return fail(res, 404, 'no such picture')
      const type = TYPES[extname(picture.asset)] ?? 'application/octet-stream'
      return res.writeHead(200, { 'content-type': type, 'cache-control': IMMUTABLE }).end(bytes)
    }
    if (part === 'like' && req.method === 'POST') {
      let like: { picture?: unknown; liked?: unknown; viewer?: unknown; name?: unknown }
      try {
        like = JSON.parse((await body(req, 4096)).toString('utf8')) as typeof like
      } catch {
        return fail(res, 400, 'the body is not JSON')
      }
      const { picture, liked, viewer, name } = like
      if (
        typeof picture !== 'number' ||
        typeof liked !== 'boolean' ||
        typeof viewer !== 'string' ||
        (name !== undefined && typeof name !== 'string')
      )
        return fail(res, 400, 'a like is { picture, liked, viewer, name? }')
      try {
        await access.like(picture, viewer, liked, name)
      } catch (error) {
        return fail(res, 400, inWords(error) ?? UNKNOWN)
      }
      return json(res, 200, access.view(viewer))
    }
    return fail(res, 405, 'not allowed')
  }

  /**
   * A file of a plugin's page module folder, `<id>[@<tag>]/ui/<path>`, or an icon file of its folder,
   * `<id>[@<tag>]/icons/<path>`; 404 for any the kernel does not allow.
   */
  async function pluginFile(kernel: Kernel, res: ServerResponse, rest: string) {
    // An id has no `@`; what follows it only gives the page an address of its own (`PluginInfo.ui`).
    const [, id, folder, path] = rest.match(/^([^/@]+)(?:@[^/]*)?\/(ui|icons)\/(.+)$/) ?? []
    const name = path === undefined ? null : decoded(path)
    const file = id && name !== null ? await (folder === 'icons' ? kernel.pluginIcon(id, name) : kernel.pluginFile(id, name)) : null
    const bytes =
      file &&
      (await readFile(file).catch((error: unknown) => {
        if (missing(error)) return null
        throw error
      }))
    if (!file || !bytes) return fail(res, 404, 'not found')
    // A plugin being developed changes its files without changing its version, so the browser asks again; nosniff keeps
    // it from running as a script what was not sent as one.
    res
      .writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      })
      .end(bytes)
  }

  const root = isProject && webRoot ? resolve(webRoot) : undefined
  async function page(path: string, res: ServerResponse) {
    if (!root) return fail(res, 404, 'this kernel serves no web UI')
    if (!(await sendWebFile(res, root, path === '/' ? '/index.html' : path))) fail(res, 404, 'not found')
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://kernel')
    if (base !== '/') {
      // Without the slash, the page's relative addresses would resolve against the base's parent.
      if (url.pathname === base.slice(0, -1)) return res.writeHead(308, { location: `${base}${url.search}` }).end()
      if (!url.pathname.startsWith(base)) return fail(res, 404, 'not found')
      // Every route below is matched as at a kernel served at the root.
      url.pathname = url.pathname.slice(base.length - 1)
    }
    const { pathname } = url
    const get = req.method === 'GET'
    if (!sharesOnly && get && pathname === '/hello')
      return json(res, 200, { app: 'PiCreation', version: kernel.version, protocol: PROTOCOL } satisfies Hello)
    const [, first, rest] = pathname.match(/^\/([^/]+)(?:\/(.*))?$/) ?? []
    if (isProject) {
      const share = pathname.match(SHARE_ROUTE)
      if (share?.[1]) return shared(kernel, req, res, url, share[1], share[2], share[3])
      if (sharesOnly) {
        if (get && (await sharePageFile(root, pathname))) return page(pathname, res)
        return fail(res, 404, 'not found')
      }
      // The browser extension calls from its own origin. With the host permission it asks for, the browser lets it read
      // the answers anyway; without it, these headers do, for pairing and the calls its token may make and nothing else.
      // No site's page is let in: the origin must be an extension's, and no cookie is ever allowed along.
      const origin = req.headers.origin
      if (origin && EXTENSION_ORIGIN.test(origin) && (pathname === '/pair' || (first === 'rpc' && SITES_CALLS.has(rest ?? '')))) {
        res.setHeader('access-control-allow-origin', origin)
        res.setHeader('vary', 'origin')
        if (req.method === 'OPTIONS')
          return res
            .writeHead(204, {
              'access-control-allow-methods': 'POST',
              'access-control-allow-headers': 'authorization, content-type',
              'access-control-max-age': '600',
            })
            .end()
      }
      if (first === 'admin') {
        if (!adminSecret || req.method !== 'POST' || !rest) return fail(res, 404, 'not found')
        if (!acceptsAdmin(req.socket.remoteAddress, req.headers.authorization, adminSecret))
          return failCall(res, 403, 'forbidden', '管理通道只接受本机带管理密钥的请求')
        return admin(kernel, rest, req, res)
      }
      if (pathname === '/mcp') return mcp(kernel, req, res)
      const given = url.searchParams.get('token')
      if (get && pathname === '/' && given !== null) {
        const principal = kernel.authenticate(given)
        if (!principal) return refuse(req, res, BAD_TOKEN)
        if (principal.kind === 'agent') return refuse(req, res, MCP_ONLY)
        res.writeHead(302, { location: base, 'set-cookie': setCookie(given) }).end()
        return
      }
      if (req.method === 'POST' && pathname === '/pair') return pair(kernel, req, res)
    } else if (sharesOnly || !['rpc', 'events', 'files', 'jobs'].includes(first ?? '')) return fail(res, 404, 'not found')
    const token = credential(req)
    let principal = token === undefined ? null : kernel.authenticate(token)
    const named = req.headers[PRINCIPAL_HEADER]
    /** The gateway's id of this request, trusted as far as the person it names is. */
    let request: string | undefined
    if (isProject && principalHeader && typeof named === 'string') {
      // Anyone else could name themselves anyone with it.
      if (principal?.kind !== 'owner') return failCall(res, STATUS.forbidden, 'forbidden', GATEWAY_ONLY)
      const id = req.headers[REQUEST_HEADER]
      if (typeof id === 'string') request = id
      try {
        principal = principalFor(named, principal, principalHeader.people)
        // What is theirs is the gateway's, and read before anything of theirs is answered or pushed to them.
        await kernel.loadPerson(accountOf(principal))
      } catch (error) {
        if (error instanceof KernelError) return failed(res, failure(error))
        throw error
      }
    }
    if (!principal) {
      if (isProject && get && (await sharePageFile(root, pathname))) return page(pathname, res)
      if (isProject && get && pathname === '/' && req.headers.accept?.includes('text/html'))
        return pairingPage(req, res, 200, token === undefined ? undefined : BAD_TOKEN)
      return refuse(req, res, token === undefined ? NO_TOKEN : BAD_TOKEN)
    }
    // Past the dispatcher an agent could run commands it would be asked about, answer its own questions on the `asks`
    // channel, and do so from any machine the kernel listens to.
    if (principal.kind === 'agent') return refuse(req, res, MCP_ONLY)
    // What a token may do is looked up before all of the request came, which its sender can hold back for minutes: it ends
    // with the token until then, and what came whole runs on. A gateway ends those of its people itself (`gateway/serve.ts`).
    if (!get && principal.account === undefined) track(res, principal, () => void (req.complete || res.destroy()))
    if (req.method === 'POST' && first === 'rpc' && rest) return rpc(rest, req, res, principal, request)
    if (pathname === '/events' && (get || req.method === 'POST')) {
      if (!allowed(res, principal, 'view')) return
      return events(req, res, url.searchParams.get('client'), principal, request)
    }
    if (!isProject) {
      if (first === 'files') return storeFile(req, res, kernel.files, kernel.workerClients, rest ?? '', principal)
      if (first === 'jobs') return job(req, res, url, kernel.jobs, kernel.files, rest ?? '', principal)
      return get ? fail(res, 404, 'not found') : fail(res, 405, 'not allowed')
    }
    if (req.method === 'POST' && pathname === '/assets') {
      if (!allowed(res, principal, 'edit')) return
      return json(res, 200, { id: await kernel.importImage(new Uint8Array(await body(req))) })
    }
    if (req.method === 'POST' && (pathname === '/media' || pathname === '/materials')) {
      const forProject = pathname === '/media'
      if (!allowed(res, principal, forProject ? 'edit' : 'own')) return
      if (Number(req.headers['content-length']) > BUNDLE_LIMIT) return failCall(res, 413, 'invalid', TOO_LARGE_MEDIA)
      const file = limited(req, BUNDLE_LIMIT, TOO_LARGE_MEDIA)
      try {
        return json(res, 200, forProject ? { id: await kernel.importMedia(file) } : { upload: await kernel.uploadMaterial(file) })
      } catch (error) {
        if (error instanceof KernelError) return failed(res, failure(error))
        if (error instanceof TooLarge) return failCall(res, 413, 'invalid', error.message)
        throw error
      }
    }
    if (req.method === 'POST' && pathname === '/projects/import') {
      if (!allowed(res, principal, 'own')) return
      // Refused before it is sent when the sender says how large it is. One that turns out larger is cut off at the
      // limit, which drops the connection: reading gigabytes more only to say no is worse.
      if (Number(req.headers['content-length']) > BUNDLE_LIMIT) return failCall(res, 413, 'invalid', TOO_LARGE_BUNDLE)
      return json(res, 200, { upload: await kernel.uploadProject(limited(req, BUNDLE_LIMIT)) })
    }
    if (req.method === 'POST' && pathname === '/plugin-archive') {
      if (!allowed(res, principal, 'admin')) return
      if (Number(req.headers['content-length']) > PLUGIN_ARCHIVE_LIMIT) return failCall(res, 413, 'invalid', TOO_LARGE_PLUGIN)
      const archive = limited(req, PLUGIN_ARCHIVE_LIMIT, TOO_LARGE_PLUGIN)
      return json(res, 200, {
        source: await kernel.uploadPluginArchive(archive, { principal, ...(request === undefined ? {} : { request }) }),
      })
    }
    if (!get) return fail(res, 405, 'not allowed')
    // The project library's thumbnails are by the keys `listProjects` gives, so they need what it needs, as 素材库's do.
    const scope =
      first === 'library' || first === 'materials'
        ? 'own'
        : ['events', 'assets', 'thumbs', 'export', 'previews', 'film-cache', 'plugins', 'skills'].includes(first ?? '')
          ? 'view'
          : null
    if (scope && !allowed(res, principal, scope)) return
    if ((first === 'assets' || first === 'thumbs') && rest) return picture(kernel, req, res, first, rest)
    if (first === 'film-cache' && rest) {
      const path = await kernel.filmPreview(rest)
      if (!path || !(await sendPreview(req, res, path))) fail(res, 404, '预览已过期')
      return
    }
    if (first === 'export' && rest) {
      const download = kernel.download(rest.split('/')[0] ?? '')
      if (!download) return fail(res, 404, '下载已过期：重新导出')
      if (download.account !== undefined) {
        if (!allowed(res, principal, 'own')) return
        if (download.account !== accountOf(principal)) return fail(res, 404, '下载已过期：重新导出')
      }
      res.writeHead(200, {
        'content-type': download.type,
        'cache-control': 'no-store',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(download.name)}`,
      })
      await download.send(writer(res))
      return res.end()
    }
    if (first === 'library' && rest) {
      const [, key, w, asset] = rest.match(/^([0-9a-f]{16})\/thumbs\/(\d+)\/([^/]+)$/) ?? []
      const width = Number(w)
      return thumb(res, key && asset && isThumbWidth(width) ? await kernel.libraryThumbnail(key, asset, width) : null)
    }
    if (first === 'materials' && rest) return material(kernel, req, res, rest)
    if (first === 'plugins' && rest) return pluginFile(kernel, res, rest)
    // The skills MCP offers, as files to install into an agent's client by hand.
    if (first === 'skills' && rest) {
      const bytes = await kernel.skillFile(rest)
      if (!bytes) return fail(res, 404, 'no such skill file')
      return res
        .writeHead(200, { 'content-type': TYPES[extname(rest)] ?? 'application/octet-stream', 'cache-control': 'no-cache' })
        .end(bytes)
    }
    if (first === 'previews' && rest) {
      const png = kernel.preview(decodeURIComponent(rest))
      if (!png) return fail(res, 404, 'no preview')
      // A preview is replaced within seconds and gone when its run ends.
      return res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }).end(png)
    }
    return page(pathname, res)
  }

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      console.error('[http]', req.method, req.url, error)
      if (!res.headersSent) failed(res, failure(error))
      else res.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    // A listener that does not open leaves nothing running, as the caller has no handle to stop it with.
    const failed = (error: Error) => {
      clearInterval(sweep)
      stopRevoke()
      stopAccounts?.()
      reject(error)
    }
    let tried = port
    const taken = (error: NodeJS.ErrnoException) => {
      // Windows refuses a port it keeps for another program with the latter.
      const isTaken = error.code === 'EADDRINUSE' || error.code === 'EACCES'
      if (!isTaken || !nextFree || tried >= Math.min(port + NEXT_FREE_TRIES, 65535)) return failed(error)
      server.once('error', taken)
      server.listen(++tried, host)
    }
    server.once('error', taken)
    server.once('listening', () => {
      server.off('error', taken)
      resolve()
    })
    server.listen(port, host)
  })
  const stopRenewing = secure ? renewTls(secure, tls, (message) => kernel.log('error', message)) : () => undefined
  const bound = (server.address() as AddressInfo).port
  cookie = `picreation-${bound}`
  const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host
  return {
    port: bound,
    url: `${tls ? 'https' : 'http'}://${shown}:${bound}${base}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        clearInterval(sweep)
        stopRenewing()
        stopRevoke()
        stopAccounts?.()
        server.close((error) => {
          // A process that ends for a fault closes it at once, and a stop asked for meanwhile still has its last save to make.
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
          else resolve()
        })
        // The event streams never end on their own.
        server.closeAllConnections()
      }),
  }
}
