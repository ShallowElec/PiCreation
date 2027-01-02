import { afterEach, expect, it, vi } from 'vitest'
import { PROTOCOL } from '@picreation/kernel/shared/api'
import { UPLOAD_PART } from '@picreation/kernel/shared/gateway'
import type * as bridge from './bridge'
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

it('fails a call with the kernel’s sentence, and what the system said beside it', async () => {
  const answer = {
    error: '无法移动项目：这个位置只能读，不能写入',
    code: 'unavailable',
    detail: "EROFS: read-only file system, rename '/a'",
  }
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json(answer, { status: 503 })))
  await expect(api.session()).rejects.toMatchObject({ message: answer.error, code: answer.code, detail: answer.detail })
})

/** Where a page served at `/p/x/` sends `address`: the browser resolves it against the page's base. */
const underBase = (address: string) => new URL(address, 'http://kernel/p/x/').pathname

const REQUESTS: [string, (page: Pick<typeof bridge, 'api' | 'uploadProject'>) => Promise<unknown>, string][] = [
  ['a call', ({ api }) => api.session(), '/p/x/rpc/session'],
  ['a picture upload', ({ api }) => api.importImage(new Uint8Array([1])), '/p/x/assets'],
  ['a media upload', ({ api }) => api.importMedia(new Blob(['media'])), '/p/x/media'],
  ['a project upload', ({ uploadProject }) => uploadProject(new Blob(['zip'])), '/p/x/projects/import'],
]

it.each(REQUESTS)('sends %s to the kernel under the page’s base', async (_, send, path) => {
  const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json({ id: 'a', upload: 'u' })))
  vi.stubGlobal('fetch', fetch)
  await send({ api, uploadProject })
  expect(underBase(fetch.mock.calls[0]?.[0] ?? '')).toBe(path)
})

it.each(REQUESTS)('refuses %s of a page that stands still, as a paused project does, and sends nothing', async (_, send) => {
  vi.resetModules()
  const bridge = await import('./bridge')
  const fetch = vi.fn(() => Promise.resolve(Response.json({})))
  vi.stubGlobal('fetch', fetch)
  bridge.standStill()
  await expect(send(bridge)).rejects.toMatchObject({ code: 'unavailable', message: '这个项目已暂停：重新打开页面' })
  expect(fetch).not.toHaveBeenCalled()
})

it.each(REQUESTS)('refuses %s that waited for a kernel gone once the page stands still, and never sends it', async (_, send, path) => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  const refused = expect(send(bridge)).rejects.toMatchObject({ code: 'unavailable', message: '这个项目已暂停：重新打开页面' })
  await vi.advanceTimersByTimeAsync(4000)
  bridge.standStill()
  up()
  opened.at(-1)?.['open']?.()
  await refused
  expect(asked.filter((call) => underBase(call.split(' ')[0]!) === path)).toEqual([])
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
 * A started page whose event stream dropped, after which the server answers every call `said` with `status` until it is
 * `up` again: the streams the page opened, by their listeners, the connection states it told, and what it asked for.
 */
async function dropped(status: number, said: object) {
  vi.resetModules()
  const bridge = await import('./bridge')
  let down = false
  // Signed out, the device still has `hello` answered by a desktop's kernel, which answers it to anyone.
  const refused = (url: string) => down && (url !== 'hello' || status !== 401)
  const answer = (url: string) => (refused(url) ? Response.json(said, { status }) : Response.json({ protocol: PROTOCOL }))
  const asked: string[] = []
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    asked.push(`${url} ${init?.body as string}`)
    return Promise.resolve(answer(url))
  })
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
  return { bridge, opened, states, asked, up: () => (down = false) }
}

it.each([
  ['paused, and stops trying', 503, { error: '这个项目已暂停：重新打开页面', code: 'paused' }, ['offline', 'paused'], 1],
  ['lost, and tries again while the kernel starts', 503, STARTING, ['offline'], 2],
  ['the device is signed out, and stops trying', 401, { error: '还没有登录', code: 'forbidden' }, ['offline', 'signedOut:unsaid'], 1],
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

it('sends what was asked for while the kernel was gone once it is back, one time', async () => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  const calls = () => asked.filter((call) => call === 'rpc/newProject []').length
  // Pressed again, as nothing happens at first: each press is answered.
  const sent = [bridge.api.newProject(), bridge.api.newProject(), bridge.api.newProject()]
  await vi.advanceTimersByTimeAsync(4000)
  expect(calls()).toBe(0)
  up()
  opened.at(-1)?.['open']?.()
  await Promise.all(sent)
  expect(calls()).toBe(1)
  await bridge.api.newProject()
  expect(calls()).toBe(2)
})

it('leaves what was changed and changed back meanwhile as it was last', async () => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  const sent = ['a', 'b', 'a', 'a'].map((id) => bridge.api.openProject(id))
  await vi.advanceTimersByTimeAsync(4000)
  up()
  opened.at(-1)?.['open']?.()
  await Promise.all(sent)
  expect(asked.filter((url) => url.startsWith('rpc/openProject'))).toEqual(['a', 'b', 'a'].map((id) => `rpc/openProject ["${id}"]`))
})

it.each<[string, ('undo' | 'redo' | 'newProject')[]]>([
  ['撤销 three times', ['undo', 'undo', 'undo']],
  ['撤销, 重做 and 撤销', ['undo', 'redo', 'undo']],
  ['the same again after 撤销', ['newProject', 'undo', 'newProject']],
])('sends each of %s asked for while the kernel was gone, in turn', async (_, names) => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  const before = asked.length
  const sent = names.map((name) => (name === 'newProject' ? bridge.api.newProject() : bridge.api[name](1)))
  await vi.advanceTimersByTimeAsync(4000)
  up()
  opened.at(-1)?.['open']?.()
  await Promise.all(sent)
  const calls = asked.slice(before).filter((call) => call.startsWith('rpc/'))
  expect(calls.map((call) => /^rpc\/(\w+)/.exec(call)?.[1])).toEqual(names)
})

it('keeps each download undo and sends a fresh cancellation after it', async () => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  const { cancelSoonDownload, undoCancelSoonDownload } = bridge.api
  const before = asked.length
  const sent = [cancelSoonDownload('a'), undoCancelSoonDownload('a'), undoCancelSoonDownload('a'), cancelSoonDownload('a')]
  await vi.advanceTimersByTimeAsync(500)
  up()
  opened.at(-1)?.['open']?.()
  await Promise.all(sent)
  expect(asked.slice(before)).toEqual([
    'rpc/cancelSoonDownload ["a"]',
    'rpc/undoCancelSoonDownload ["a"]',
    'rpc/undoCancelSoonDownload ["a"]',
    'rpc/cancelSoonDownload ["a"]',
  ])
})

it('refuses a new order but lets a lost job wait for the session refresh at no cost', async () => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  bridge.onConnection((state) => state === 'online' && bridge.api.session())
  const job = '54de9e79-8fb9-4a69-b410-cfb93be43e62'
  const before = asked.length
  const first = bridge.api.reconnect(job)
  await vi.advanceTimersByTimeAsync(500)
  up()
  opened.at(-1)?.['open']?.()
  const again = bridge.api.reconnect(job)
  const refused = expect(bridge.api.run(['p'], { anew: true })).rejects.toMatchObject({ code: 'unavailable', message: '未连接，未生成' })
  expect(asked.slice(before)).toEqual(['rpc/session []'])
  await Promise.all([first, again, refused])
  expect(asked.slice(before)).toEqual(['rpc/session []', `rpc/reconnect ["${job}"]`])
})

it('keeps undo before redo when the offline timeout expires midway through the session refresh', async () => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  const refresh = Promise.withResolvers<void>()
  bridge.onConnection((state) => state === 'online' && refresh.promise)
  const undo = bridge.api.undo()
  await vi.advanceTimersByTimeAsync(500)
  up()
  const before = asked.length
  opened.at(-1)?.['open']?.()
  const redo = bridge.api.redo()
  await vi.advanceTimersByTimeAsync(16_000)
  expect(asked.slice(before)).toEqual([])
  refresh.resolve()
  await Promise.all([undo, redo])
  expect(asked.slice(before)).toEqual(['rpc/undo []', 'rpc/redo []'])
})

it('holds edits and refuses spending throughout a session refresh even when HTTP stayed up', async () => {
  const { bridge, opened, asked } = await dropped(200, {})
  const refresh = Promise.withResolvers<void>()
  bridge.onConnection((state) => state === 'online' && refresh.promise)
  await vi.advanceTimersByTimeAsync(500)
  const before = asked.length
  opened.at(-1)?.['open']?.()
  const undo = bridge.api.undo()
  await vi.advanceTimersByTimeAsync(16_000)
  await expect(bridge.api.run(['p'])).rejects.toMatchObject({ message: '未连接，未生成' })
  expect(asked.slice(before)).toEqual([])
  refresh.resolve()
  await undo
  expect(asked.slice(before)).toEqual(['rpc/undo []'])
})

it('ignores a pause answered to the old stream’s session after the new one has caught up', async () => {
  const { bridge, opened, states, up } = await dropped(503, STARTING)
  const late = Promise.withResolvers<Response>()
  bridge.onConnection((state) => state === 'online' && bridge.api.session())
  await vi.advanceTimersByTimeAsync(500)
  up()
  vi.stubGlobal('fetch', vi.fn(globalThis.fetch).mockReturnValueOnce(late.promise))
  opened.at(-1)?.['open']?.()
  opened.at(-1)?.['error']?.()
  await vi.advanceTimersByTimeAsync(500)
  opened.at(-1)?.['open']?.()
  await vi.advanceTimersByTimeAsync(0)
  late.resolve(Response.json({ code: 'paused' }, { status: 503 }))
  await vi.advanceTimersByTimeAsync(0)
  expect(states.at(-1)).toBe('online')
})

it('still refuses spending when the kernel answers but the event stream is offline', async () => {
  const { bridge, opened, asked } = await dropped(200, {})
  await vi.advanceTimersByTimeAsync(500)
  const before = asked.length
  await expect(bridge.api.run(['p'])).rejects.toMatchObject({ code: 'unavailable', message: '未连接，未生成' })
  const sent = bridge.api.newProject()
  expect(asked.slice(before)).toEqual(['rpc/newProject []'])
  opened.at(-1)?.['open']?.()
  await sent
  expect(asked.slice(before)).toEqual(['rpc/newProject []'])
})

it.each([
  ['at once when the kernel answers all the same', 200, {}, 0],
  ['at once when a server paused the project', 503, { error: '这个项目已暂停：重新打开页面', code: 'paused' }, 0],
  ['after 15 s when the kernel is still gone', 503, STARTING, 15_000],
])('sends a call made after the event stream dropped %s', async (_, status, said, after) => {
  const { bridge } = await dropped(status, said)
  const from = Date.now()
  const waited = bridge.api
    .newProject()
    .catch(() => undefined)
    .then(() => Date.now() - from)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(await waited).toBe(after)
})

it.each<[string, (page: typeof api) => Promise<unknown>, string]>([
  ['生成', (api) => api.run(['p']), '未连接，未生成'],
  ['重试 with a fix', (api) => api.applyFix('p', 0), '未连接，未生成'],
  ['继续', (api) => api.continueRuns(['p']), '未连接，未生成'],
  ['a run on Colab', (api) => api.colabGenerate('preview'), '未连接，未生成'],
  ['an appointment for a Colab GPU', (api) => api.colabReserve({ gpu: 'L4' }), '未连接，未运行'],
  ['运行', (api) => api.runSteps('p'), '未连接，未运行'],
  ['a plugin’s command', (api) => api.runPluginCommand('a.b'), '未连接，未运行'],
  ['words to the agent', (api) => api.agentPrompt('画灯塔'), '未连接，未发送'],
  [
    'a layout sent for analysis',
    (api) => api.agentLayout({ id: '1'.repeat(32), provider: 'faux', model: 'm', width: 1024, height: 768, prompt: '灯塔' }),
    '未连接，未发送',
  ],
  [
    'prompts to be translated',
    (api) => api.agentTranslate({ id: '1'.repeat(32), provider: 'faux', model: 'm', texts: ['灯塔'] }),
    '未连接，未发送',
  ],
  ['a yes to a price', (api) => api.answerAsk('ask', { action: 'accept', values: {} }), '未连接，未发送'],
  ['an answer to an agent’s question', (api) => api.answerQuestion('question:1', { yes: {}, no: ['l1'] }), '未连接，未发送'],
  ['a click on an object', (api) => api.selectObject('a.png', []), '未连接，未选择'],
])('refuses %s asked for while the kernel is gone, and does not send it once that is back', async (_, spend, message) => {
  const { bridge, opened, asked, up } = await dropped(503, STARTING)
  const before = asked.length
  await expect(spend(bridge.api)).rejects.toMatchObject({ code: 'unavailable', message })
  await vi.advanceTimersByTimeAsync(4000)
  up()
  opened.at(-1)?.['open']?.()
  await vi.advanceTimersByTimeAsync(20_000)
  expect(asked.slice(before).filter((call) => call.startsWith('rpc/'))).toEqual([])
})

it.each([
  ['is sent anew once the kernel is back', false, 2],
  ['is not sent again once a newer one took its place', true, 1],
])('a mask the stream dropped under, whose upload is never answered, %s', async (_, isOld, sent) => {
  const { bridge, opened, up } = await dropped(503, STARTING)
  up()
  await vi.advanceTimersByTimeAsync(1000)
  opened.at(-1)?.['open']?.()
  await vi.advanceTimersByTimeAsync(0)
  let uploads = 0
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url !== 'assets') return Promise.resolve(Response.json({ protocol: PROTOCOL }))
    if (++uploads > 1) return Promise.resolve(Response.json({ id: 'mask.png' }))
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)))
  })
  const newer = new AbortController()
  const stored = bridge.api.storePicture(new Uint8Array([1]), newer.signal).catch((error: Error) => error.name)
  await vi.advanceTimersByTimeAsync(0)
  if (isOld) newer.abort()
  opened.at(-1)?.['error']?.()
  await vi.advanceTimersByTimeAsync(1000)
  opened.at(-1)?.['open']?.()
  expect([await stored, uploads]).toEqual([isOld ? 'AbortError' : 'mask.png', sent])
})

it('sends a mask painted while the kernel was gone once that is back, however long it was gone', async () => {
  const { bridge, asked, up } = await dropped(503, STARTING)
  const uploads = () => asked.filter((call) => call.startsWith('assets ')).length
  const stored = bridge.api.storePicture(new Uint8Array([1]), new AbortController().signal)
  await vi.advanceTimersByTimeAsync(60_000)
  const meanwhile = uploads()
  up()
  await vi.advanceTimersByTimeAsync(20_000)
  await stored
  expect([meanwhile, uploads()]).toEqual([0, 1])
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

it.each<[string, () => Promise<Response>, number]>([
  ['the kernel refuses at once', () => Promise.resolve(Response.json(STARTING, { status: 503 })), 0],
  ['that gets no answer after a second, by when a page that was being left is gone', lostConnection, 1000],
])('fails a call %s', async (_, answer, after) => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', answer)
  const asked = Date.now()
  const failed = api.newProject().catch(() => Date.now() - asked)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await failed).toBe(after)
})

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
  expect(await uploadProject(largeFile(3))).toBe('u1')
  expect(requests).toEqual(sent)
})

it('stops a cancelled media import without asking for, retrying or finishing more parts', async () => {
  vi.stubGlobal('document', { baseURI: 'http://kernel/p/x/' })
  const upload = new AbortController()
  const sent: string[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === 'rpc/session') return Response.json({ server: { name: 'GPU' } })
    sent.push(init?.method ?? 'GET')
    if (sent.length === 1) upload.abort()
    init?.signal?.throwIfAborted()
    return Response.json({ id: 'finished' })
  })
  await expect(api.importMedia(largeFile(3), upload.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(sent).toEqual(['PUT'])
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
