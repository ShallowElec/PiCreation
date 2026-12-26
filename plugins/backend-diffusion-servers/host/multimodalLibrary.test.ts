import { afterEach, expect, it, vi } from 'vitest'
import type { LibraryItem } from '@picreation/plugin-api'
import { MultimodalLibrary } from './multimodalLibrary.ts'
import { Server } from './server.ts'

const id = 'qwen-image-2.1:bf16'
const other = 'qwen-image-2.1:q4_k'
const item = (model = id, state: LibraryItem['state'] = 'available'): LibraryItem => ({ id: model, name: model, kind: 'model', state })
const server = (key = 'first', url = 'http://localhost:8000/local') => new Server('multimodal', (k) => (k === 'multimodalKey' ? key : url))
const pull = (state: string, model = id) => ({ type: 'pull', model, attempt: 2, state, done: 0, total: 100 })
const data = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

function setup() {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const refresh = vi.fn(() => Promise.resolve())
  const library = new MultimodalLibrary(refresh)
  library.update(server(), [item(), item(other)])
  return { library, refresh, fetch }
}

function stream() {
  let send!: (event: unknown) => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      send = (event) => controller.enqueue(Buffer.from(data(event)))
    },
  })
  return { send, response: new Response(body) }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('shares one stream, matching progress and completion to the requested precision and attempt across a refresh', async () => {
  const { library, refresh, fetch } = setup()
  const { send, response } = stream()
  const second = Promise.withResolvers<Response>()
  fetch
    .mockResolvedValueOnce(Response.json(pull('queued')))
    .mockResolvedValueOnce(response)
    .mockReturnValueOnce(second.promise)
  library.download(id)
  await settle()
  send({ ...pull('failed'), attempt: 1 })
  send({ ...pull('downloading'), done: 25 })
  await settle()
  const changed = vi.fn()
  const stop = library.onChange(changed)
  library.update(server(), [item(), item(other)])
  expect(changed).not.toHaveBeenCalled()
  stop()
  expect(library.state().items[0]).toMatchObject({ state: 'downloading', progress: { fraction: 0.25 } })
  library.download(id)
  library.download(other)
  send(pull('done', other))
  await settle()
  second.resolve(Response.json(pull('queued', other)))
  await settle()
  expect(library.state().items.map((i) => i.state)).toEqual(['downloading', 'installed'])
  const [url, init] = fetch.mock.calls[1]!
  expect(url).toBe('http://localhost:8000/local/v1/events')
  expect(init.signal.aborted).toBe(false)
  send(pull('done'))
  await settle()
  expect(init.signal.aborted).toBe(true)
  expect(refresh).toHaveBeenCalledTimes(2)
  library.download(id)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('waits for acceptance before cancelling once, without opening a stream or deleting partial files', async () => {
  const { library, fetch } = setup()
  const start = Promise.withResolvers<Response>()
  fetch.mockReturnValueOnce(start.promise).mockResolvedValueOnce(Response.json(pull('cancelled')))
  library.download(id)
  library.cancel(id)
  library.cancel(id)
  expect(fetch).toHaveBeenCalledTimes(1)
  start.resolve(Response.json(pull('queued')))
  await settle()
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
    ['http://localhost:8000/local/v1/models/pull', 'POST', JSON.stringify({ model: id })],
    ['http://localhost:8000/local/v1/models/pull/cancel', 'POST', JSON.stringify({ model: id })],
  ])
  expect(library.state().items[0]?.state).toBe('available')
})

it('keeps tracking a running cancellation until the server confirms it, then closes the stream', async () => {
  const { library, fetch } = setup()
  const { send, response } = stream()
  fetch
    .mockResolvedValueOnce(Response.json(pull('downloading')))
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(Response.json(pull('cancelling')))
  library.download(id)
  await settle()
  library.cancel(id)
  await settle()
  expect(library.state().items[0]?.state).toBe('downloading')
  expect(fetch.mock.calls[2]![0]).toBe('http://localhost:8000/local/v1/models/pull/cancel')
  send(pull('cancelled'))
  await settle()
  expect(library.state().items[0]?.state).toBe('available')
  expect(fetch.mock.calls[1]![1].signal.aborted).toBe(true)
})

it.each([
  ['failure', data({ ...pull('failed'), error: { message: 'private-url' } })],
  ['superseded attempt', data({ ...pull('done'), attempt: 3 })],
  ['disconnect', data({ ...pull('downloading'), total: 0 })],
  ['malformed event', 'data: private-url\n\n'],
])('reports a pull %s without exposing server details or submitting another pull', async (_, stream) => {
  const { library, fetch } = setup()
  fetch.mockResolvedValueOnce(Response.json(pull('queued'))).mockResolvedValueOnce(new Response(stream))
  library.download(id)
  await settle()
  library.update(server(), [item()])
  const state = library.state()
  expect(state.items[0]).toMatchObject({ state: 'failed', problem: expect.stringContaining('下载') })
  expect(JSON.stringify(state)).not.toContain('private-url')
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('detaches a stream on key rotation and ignores posts that finish after disposal', async () => {
  const { library, refresh, fetch } = setup()
  const stream = Promise.withResolvers<Response>()
  const start = Promise.withResolvers<Response>()
  fetch
    .mockResolvedValueOnce(Response.json(pull('queued')))
    .mockReturnValueOnce(stream.promise)
    .mockReturnValueOnce(start.promise)
  library.download(id)
  await settle()
  library.update(server('second'), [item()])
  expect(fetch.mock.calls[1]![1].signal.aborted).toBe(true)
  stream.resolve(new Response(data(pull('done'))))
  await settle()
  expect(library.state().items[0]?.state).toBe('available')
  library.download(id)
  library.cancel(id)
  expect(fetch.mock.calls[2]![1].headers.get('authorization')).toBe('Bearer second')
  const changed = vi.fn()
  library.onChange(changed)
  library.dispose()
  start.resolve(Response.json(pull('queued')))
  await settle()
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(changed).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
})

it('removes only the selected local installation and keeps it when the service refuses a busy model', async () => {
  const { library, refresh, fetch } = setup()
  const installed = item(id, 'installed')
  library.update(server('remote', 'https://example.org'), [installed, item(other)])
  library.download(other)
  await expect(library.remove(id)).rejects.toThrow('本机')
  library.update(server(), [installed, item(other)])
  await expect(library.remove(other)).rejects.toThrow('已安装')
  await expect(library.remove('other:bf16')).rejects.toThrow('已安装')
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(new Response(null, { status: 409 })).mockResolvedValueOnce(Response.json({ id, deleted: true }))
  await expect(library.remove(id)).rejects.toThrow('正在使用')
  expect(library.state().items[0]?.state).toBe('installed')
  await library.remove(id)
  expect(fetch).toHaveBeenLastCalledWith(
    'http://localhost:8000/local/v1/models/qwen-image-2.1%3Abf16',
    expect.objectContaining({ method: 'DELETE', redirect: 'error' }),
  )
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(library.state().items).toEqual([item(other)])
})
