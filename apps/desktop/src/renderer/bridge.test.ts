import { afterEach, expect, it, vi } from 'vitest'
import { PROTOCOL } from '@picreation/kernel/shared/api'
import { UPLOAD_PART } from '@picreation/kernel/shared/gateway'
import { watchFailures } from './diagnostics'
import { api, start, uploadPluginArchive, uploadProject } from './bridge'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('leaves out an optional argument the call was not given, which JSON would send as a refused null', async () => {
  const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json({ ok: true })))
  vi.stubGlobal('fetch', fetch)
  await api.check('n1', undefined)
  expect(fetch.mock.calls[0]?.[1].body).toBe('["n1"]')
})

it('carries a page’s call to a plugin to the kernel’s pluginCall', async () => {
  const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json(5)))
  vi.stubGlobal('fetch', fetch)
  expect(await api.pluginCall('test.ui', 'add', [2, 3])).toBe(5)
  expect(fetch.mock.calls[0]?.[0]).toBe('rpc/pluginCall')
  expect(fetch.mock.calls[0]?.[1].body).toBe('["test.ui","add",[2,3]]')
})

/** Where a page served at `/p/x/` sends `address`: the browser resolves it against the page's base. */
const underBase = (address: string) => new URL(address, 'http://kernel/p/x/').pathname

it.each([
  ['a call', () => api.session(), '/p/x/rpc/session'],
  ['a picture upload', () => api.importImage(new Uint8Array([1])), '/p/x/assets'],
  ['a media upload', () => api.importMedia(new Blob(['media'])), '/p/x/media'],
  ['a project upload', () => uploadProject(new Blob(['zip'])), '/p/x/projects/import'],
])('sends %s to the kernel under the page’s base', async (_, send, path) => {
  const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json({ id: 'a', upload: 'u' })))
  vi.stubGlobal('fetch', fetch)
  await send()
  expect(underBase(fetch.mock.calls[0]?.[0] ?? '')).toBe(path)
})

it('checks the protocol and opens the event stream under the page’s base', async () => {
  const fetch = vi.fn((_url: string) => Promise.resolve(Response.json({ app: 'PiCreation', version: '1', protocol: PROTOCOL })))
  vi.stubGlobal('fetch', fetch)
  const streams: string[] = []
  vi.stubGlobal(
    'EventSource',
    class {
      constructor(url: string) {
        streams.push(url)
      }
      addEventListener(type: string, listener: () => void) {
        if (type === 'open') queueMicrotask(listener)
      }
    },
  )
  await start()
  expect([underBase(fetch.mock.calls[0]?.[0] ?? ''), underBase(streams[0] ?? '')]).toEqual(['/p/x/hello', '/p/x/events'])
})

const STARTING = { error: '正在准备这个项目', code: 'unavailable' }

/**
 * A started page whose event stream dropped, after which the server answers every call `said` with `status`: the
 * streams the page opened, by their listeners, and the connection states it told.
 */
async function dropped(status: number, said: object) {
  vi.resetModules()
  const bridge = await import('./bridge')
  let down = false
  // Signed out, the device still has `hello` answered by a desktop's kernel, which answers it to anyone.
  const refused = (url: string) => down && (url !== 'hello' || status !== 401)
  const answer = (url: string) => (refused(url) ? Response.json(said, { status }) : Response.json({ protocol: PROTOCOL }))
  vi.stubGlobal('fetch', (url: string) => Promise.resolve(answer(url)))
  const opened: Record<string, () => void>[] = []
  vi.stubGlobal(
    'EventSource',
    class {
      on: Record<string, () => void> = {}
      constructor() {
        opened.push(this.on)
      }
      addEventListener(type: string, listener: () => void) {
        this.on[type] = listener
        if (type === 'open' && opened.length === 1) queueMicrotask(listener)
      }
      close() {}
    },
  )
  const states: string[] = []
  bridge.onConnection((state, why) => states.push(state === 'signedOut' ? `${state}:${why}` : state))
  await bridge.start()
  vi.useFakeTimers()
  down = true
  opened[0]?.['error']?.()
  return { bridge, opened, states }
}

it.each([
  ['paused, and stops trying', 503, { error: '这个项目已暂停：重新打开页面', code: 'paused' }, ['offline', 'paused'], 1],
  ['lost, and tries again while the kernel starts', 503, STARTING, ['offline'], 2],
  ['the device is signed out, and stops trying', 401, { error: '还没有登录', code: 'forbidden' }, ['offline', 'signedOut:removed'], 1],
  [
    'the device’s account is disabled, saying so, and stops trying',
    401,
    { error: '联系所有者重新邀请。', code: 'forbidden', signedOut: 'disabled' },
    ['offline', 'signedOut:disabled'],
    1,
  ],
])('when the event stream drops and the server answers %s', async (_, status, said, heard, streams) => {
  const { opened, states } = await dropped(status, said)
  await vi.advanceTimersByTimeAsync(1000)
  expect([states, opened.length]).toEqual([heard, streams])
})

it('opens the dropped event stream again at once when asked to, not after the wait', async () => {
  const { bridge, opened } = await dropped(503, STARTING)
  // The answer to why it dropped comes before the wait starts.
  await vi.advanceTimersByTimeAsync(0)
  bridge.reconnect()
  expect(opened.length).toBe(2)
  await vi.advanceTimersByTimeAsync(1000)
  expect(opened.length).toBe(2)
})

it('asks for the event stream as a POST when the GET has not opened in 5 s, and hears its events', async () => {
  vi.resetModules()
  const bridge = await import('./bridge')
  const posted: string[] = []
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Promise.resolve(Response.json({ protocol: PROTOCOL }))
    posted.push(underBase(url))
    const text = ': connected\n\nevent: log\ndata: {"entries":[]}\n\n'
    return Promise.resolve(new Response(new Blob([text]).stream(), { headers: { 'content-type': 'text/event-stream' } }))
  })
  // A GET a proxy holds back until it ends neither opens nor fails.
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  )
  const heard: unknown[] = []
  bridge.api.on('log', (batch) => heard.push(batch))
  vi.useFakeTimers()
  const started = bridge.start()
  await vi.advanceTimersByTimeAsync(5000)
  await started
  await vi.waitFor(() => expect([posted, heard]).toEqual([['/p/x/events'], [{ entries: [] }]]))
})

/** A file of `parts` whole parts and one byte more, which the page only slices. */
const largeFile = (parts: number) =>
  ({ size: parts * UPLOAD_PART + 1, slice: (start: number) => `part ${start / UPLOAD_PART}` }) as unknown as Blob

/** The part `url` sends, `of=4` to the page's `projects/import`, if it sends one. */
const partOf = (url: string) =>
  new RegExp(`^\\.\\./\\.\\./uploads/[0-9a-f]{32}/(\\d)\\?of=4&to=%2Fp%2Fx%2Fprojects%2Fimport$`).exec(url)?.[1]

/** A request cut off: the connection lost, or a proxy answering in the gateway's place. */
const lostConnection = () => Promise.reject(new TypeError('network error'))
const timedOut = () => Promise.resolve(new Response('<html>A timeout occurred</html>', { status: 524 }))

it.each([
  [
    'on a server in parts, again from the part the gateway lacks after a request failed',
    { name: 'GPU' },
    { 'PUT 2': [lostConnection] },
    ['PUT 0', 'PUT 1', 'PUT 2', 'GET', 'PUT 2', 'PUT 3'],
  ],
  [
    'on a server in parts, again from the part the gateway lacks after a proxy answered 524',
    { name: 'GPU' },
    { 'PUT 2': [timedOut] },
    ['PUT 0', 'PUT 1', 'PUT 2', 'GET', 'PUT 2', 'PUT 3'],
  ],
  [
    'on a server in parts, asking again which parts the gateway has when asking failed too',
    { name: 'GPU' },
    { 'PUT 2': [lostConnection], GET: [lostConnection] },
    ['PUT 0', 'PUT 1', 'PUT 2', 'GET', 'GET', 'PUT 2', 'PUT 3'],
  ],
  ['to a kernel on no server whole', undefined, {}, ['POST']],
])('sends a project file larger than a part %s', async (_, server, cuts: Record<string, (() => Promise<Response>)[]>, sent) => {
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/x/' })
  const requests: string[] = []
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url === 'rpc/session') return Promise.resolve(Response.json({ server }))
    const part = partOf(url)
    const request = part === undefined ? (init?.method ?? 'GET') : `PUT ${part}`
    requests.push(request)
    // Each request in `cuts` is cut off the first time it is made; the gateway has parts 0 and 1.
    const cut = cuts[request]?.shift()
    if (cut) return cut()
    return Promise.resolve(url.includes('/uploads/') && part === undefined ? Response.json([0, 1]) : Response.json({ upload: 'u1' }))
  })
  const report = vi.fn()
  watchFailures('current', report)
  try {
    expect(await uploadProject(largeFile(3))).toBe('u1')
    expect(report).not.toHaveBeenCalled()
  } finally {
    watchFailures(undefined, report)
  }
  expect(requests).toEqual(sent)
})

it('sends a 150 MB plugin archive to a server in parts, for its plugin-archive', async () => {
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/x/' })
  const sent: string[] = []
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url === 'rpc/session') return Promise.resolve(Response.json({ server: { name: 'GPU' } }))
    sent.push(`${init?.method ?? 'GET'} ${url.replace(/[0-9a-f]{32}/, '<id>')}`)
    return Promise.resolve(Response.json({ source: 'upload:p1' }))
  })
  const archive = { size: 150 * 1024 * 1024, slice: () => 'part' } as unknown as Blob
  expect(await uploadPluginArchive(archive)).toBe('upload:p1')
  expect(sent).toEqual([0, 1, 2].map((n) => `PUT ../../uploads/<id>/${n}?of=3&to=%2Fp%2Fx%2Fplugin-archive`))
})

it('hears the rest of a POST event stream when a listener throws or a payload does not parse, and reports both', async () => {
  vi.resetModules()
  const bridge = await import('./bridge')
  const reported: unknown[] = []
  vi.stubGlobal('reportError', (error: unknown) => reported.push(error))
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Promise.resolve(Response.json({ protocol: PROTOCOL }))
    const text = 'event: log\ndata: {"entries":[1]}\n\nevent: log\ndata: {\n\nevent: log\ndata: {"entries":[2]}\n\n'
    return Promise.resolve(new Response(new Blob([text]).stream(), { headers: { 'content-type': 'text/event-stream' } }))
  })
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  )
  const heard: unknown[] = []
  bridge.api.on('log', () => {
    throw new Error('a bug in a listener')
  })
  bridge.api.on('log', (batch) => heard.push(batch))
  vi.useFakeTimers()
  const started = bridge.start()
  await vi.advanceTimersByTimeAsync(5000)
  await started
  await vi.waitFor(() => expect(heard).toEqual([{ entries: [1] }, { entries: [2] }]))
  // A stream an earlier test's page opened may report here too, so which kinds, not how many.
  expect(new Set(reported.map((error) => (error as Error).constructor.name))).toEqual(new Set(['Error', 'SyntaxError']))
})

it('distinguishes a kernel error message from a lost event stream while saving', async () => {
  vi.resetModules()
  const bridge = await import('./bridge')
  const reported = vi.fn()
  vi.stubGlobal('reportError', reported)
  vi.stubGlobal('fetch', async () => Response.json({ protocol: PROTOCOL }))
  const stream = new EventTarget()
  const close = vi.fn()
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener = stream.addEventListener.bind(stream)
      close = close
      constructor() {
        queueMicrotask(() => stream.dispatchEvent(new Event('open')))
      }
    },
  )
  const messages: string[] = []
  const connections: string[] = []
  bridge.api.on('error', (message) => messages.push(message))
  await bridge.start()
  bridge.onConnection((state) => connections.push(state))
  vi.useFakeTimers()
  stream.dispatchEvent(new MessageEvent('error', { data: JSON.stringify('无法保存') }))
  expect(messages).toEqual(['无法保存'])
  expect(close).not.toHaveBeenCalled()
  stream.dispatchEvent(new Event('error'))
  expect(connections).toEqual(['offline'])
  expect(reported).not.toHaveBeenCalled()
})

it('captures only the terminal upload failure, without filenames or requests, and ignores an old grant', async () => {
  const reached = Promise.withResolvers<void>()
  const report = vi.fn()
  const lost = Promise.withResolvers<Response>()
  let calls = 0
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/private/' })
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'rpc/session') return Response.json({ server: { name: 'private' } })
    if (!url.includes('/uploads/')) return Response.json({})
    if (++calls === 3) {
      reached.resolve()
      return lost.promise
    }
    return timedOut()
  })
  try {
    watchFailures('old', report)
    const first = uploadProject(largeFile(3))
    await reached.promise
    watchFailures(undefined, report)
    watchFailures('current', report)
    lost.resolve(await timedOut())
    await expect(first).rejects.toThrow('524')
    expect(report).not.toHaveBeenCalled()
    await expect(uploadProject(largeFile(3))).rejects.toThrow('524')
    expect(report.mock.calls).toEqual([[{ action: 'failure', lease: 'current', kind: 'upload_failed', duration: expect.any(Number) }]])
    expect(calls).toBe(6)
  } finally {
    watchFailures(undefined, report)
  }
})

it.each([400, 500])('distinguishes a rejected chunk from an unrecoverable gateway failure (%i)', async (status) => {
  const report = vi.fn()
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/private/' })
  vi.stubGlobal('fetch', async (url: string) =>
    url === 'rpc/session' ? Response.json({ server: {} }) : Response.json({ error: '无法上传' }, { status }),
  )
  watchFailures('grant', report)
  try {
    await expect(uploadProject(largeFile(3))).rejects.toThrow('无法上传')
    expect(report).toHaveBeenCalledTimes(status === 500 ? 1 : 0)
  } finally {
    watchFailures(undefined, report)
  }
})

it('keeps a pending server lookup bound to the grant at upload start', async () => {
  const report = vi.fn()
  const server = Promise.withResolvers<Response>()
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/private/' })
  vi.stubGlobal('fetch', async (url: string) => (url === 'rpc/session' ? server.promise : timedOut()))
  watchFailures('old', report)
  try {
    const pending = uploadProject(largeFile(3))
    watchFailures(undefined, report)
    watchFailures('new', report)
    server.resolve(Response.json({ server: {} }))
    await expect(pending).rejects.toThrow('524')
    expect(report).not.toHaveBeenCalled()
  } finally {
    watchFailures(undefined, report)
  }
})

it('reports a final part failure once without sending the import twice', async () => {
  const report = vi.fn()
  const parts: string[] = []
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/private/' })
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'rpc/session') return Response.json({ server: {} })
    const part = /uploads\/[0-9a-f]{32}\/(\d)\?/.exec(url)?.[1]
    if (part === undefined) throw new Error(`unexpected request ${url}`)
    parts.push(part)
    return part === '3' ? Response.json({ error: '上传服务暂不可用' }, { status: 503 }) : Response.json({})
  })
  watchFailures('grant', report)
  try {
    await expect(uploadProject(largeFile(3))).rejects.toThrow('上传服务暂不可用')
    expect(parts).toEqual(['0', '1', '2', '3'])
    expect(report).toHaveBeenCalledWith({ action: 'failure', lease: 'grant', kind: 'upload_terminal', duration: undefined })
  } finally {
    watchFailures(undefined, report)
  }
})

it('reports a terminal whole-upload network failure', async () => {
  const report = vi.fn()
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'rpc/session') return Response.json({ server: undefined })
    throw new TypeError('network error')
  })
  watchFailures('grant', report)
  try {
    await expect(uploadProject(largeFile(3))).rejects.toThrow('network error')
    expect(report).toHaveBeenCalledWith({ action: 'failure', lease: 'grant', kind: 'upload_terminal', duration: undefined })
  } finally {
    watchFailures(undefined, report)
  }
})

it('keeps a cancelled upload out of automatic diagnostics', async () => {
  const report = vi.fn()
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/private/' })
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'rpc/session') return Response.json({ server: {} })
    throw new DOMException('cancelled', 'AbortError')
  })
  watchFailures('grant', report)
  try {
    await expect(uploadProject(largeFile(3))).rejects.toMatchObject({ name: 'AbortError' })
    expect(report).not.toHaveBeenCalled()
  } finally {
    watchFailures(undefined, report)
  }
})
