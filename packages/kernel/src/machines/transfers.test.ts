import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { followInstall, workUnderWay } from '../downloadWork'
import { createKernel } from '../kernel'
import { Net } from '../net/service'
import { OWNER } from '../shared/calls/worker'
import { WorkerDownloads } from '../workerDownloads'
import { DownloadRequests } from '../workerRequests'
import { Machine } from './machine'

const request = { name: 'model', urls: ['https://models.invalid/m'], file: 'm.safetensors', into: 'models' as const }

/** Deliver calls and events in process, so a reply can be lost independently of the worker accepting a file. */
async function connected(afterSubmit?: () => Promise<void>) {
  const dataDir = await mkdtemp(join(tmpdir(), 'transfers-'))
  const worker = await createKernel({ worker: true, noHalt: true, version: '1', fakeBackend: true, dataDir, pluginDirs: [] })
  const transfer = vi.spyOn(Net.prototype, 'download').mockImplementation(async (_, signal) => {
    signal.throwIfAborted()
    return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const url = 'http://worker.invalid'
  vi.stubGlobal('fetch', async (address: string, { body, signal }: RequestInit) => {
    if (address === `${url}/events`) {
      return new Response(
        new ReadableStream({
          start(stream) {
            const off = worker.on('downloads', (state) =>
              stream.enqueue(Buffer.from(`event: downloads\ndata: ${JSON.stringify(state)}\n\n`)),
            )
            signal?.addEventListener('abort', () => {
              off()
              stream.error(signal.reason)
            })
          },
        }),
      )
    }
    const method = address.slice(`${url}/rpc/`.length)
    const value = await workUnderWay.exit(() => worker.dispatch(method, JSON.parse(String(body)), {}))
    if (method === 'downloadsStart') await afterSubmit?.()
    return Response.json(value ?? null)
  })
  const machine = new Machine(
    { id: 'm-aaaaaaaaaa', name: '机房', billed: false, transport: { kind: 'direct', url, token: 'test' } },
    {
      backends: { declare: vi.fn(), undeclare: vi.fn(), library: vi.fn() },
      held: vi.fn(),
      model: () => undefined,
      mirrors: () => 'auto',
      project: () => undefined,
      charge: vi.fn(),
      approve: vi.fn(),
      budget: () => null,
      downloadsChanged: vi.fn(),
      transport: () => ({
        connect: async () => ({ baseUrl: url, token: 'test', managed: true }),
        close: async () => undefined,
        onState: () => () => undefined,
      }),
      changed: vi.fn(),
      shown: vi.fn(),
      log: vi.fn(),
      retryMs: () => 0,
    },
  )
  onTestFinished(async () => {
    await machine.close()
    await worker.close()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await rm(dataDir, { recursive: true, force: true })
  })
  const stop = new AbortController()
  const client = await machine.reach(stop.signal)
  const pending: Promise<unknown>[] = []
  const work = {
    agent: randomUUID(),
    signal: stop.signal,
    stopped: vi.fn(),
    file: vi.fn(),
    follow: (done: Promise<unknown>) => pending.push(done),
  }
  const start = () => machine.startDownload(client, request, OWNER)
  return { machine, work, stop, pending, transfer, start }
}

it('stops a worker download whose acceptance was lost without submitting it twice', async () => {
  const accepted = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  const lose = vi.fn(async () => {
    accepted.resolve()
    await reply.promise
  })
  const { machine, work, stop, pending, start } = await connected(lose)
  const submitted = workUnderWay.run(work, start)
  await accepted.promise
  const outcome = Promise.allSettled(pending)
  stop.abort()
  reply.reject(new Error('connection lost'))
  await submitted
  expect(await outcome).toMatchObject([{ status: 'rejected' }])
  await vi.waitFor(() => expect(machine.downloads).toMatchObject([{ state: 'cancelled' }]))
  expect(work.stopped).toHaveBeenCalledOnce()
  expect(lose).toHaveBeenCalledOnce()
})

it('ends a pending transfer when a disconnected machine is removed', async () => {
  const { machine, work, pending, start } = await connected()
  await workUnderWay.run(work, start)
  const outcome = Promise.allSettled(pending)
  await machine.stop()
  await machine.hide('远程机器已移除', true)
  expect(await Promise.race([outcome, Promise.resolve('waiting')])).toMatchObject([
    { status: 'rejected', reason: { message: '远程机器已移除' } },
  ])
})

it('waits for the resumed worker transfer and reports a failure after it was queued', async () => {
  const { machine, work, pending, start, transfer } = await connected()
  const resumed = Promise.withResolvers<never>()
  transfer.mockRejectedValueOnce(new Error('first attempt')).mockImplementationOnce(() => resumed.promise)
  const id = await start()
  await vi.waitFor(() => expect(machine.downloads).toMatchObject([{ id, state: 'failed' }]))
  await workUnderWay.run(work, () => machine.downloadCall('resumeDownload', id!))
  const outcome = Promise.allSettled(pending)
  await vi.waitFor(() => expect(transfer).toHaveBeenCalledTimes(2))
  const queued = await Promise.race([outcome, Promise.resolve('waiting')])
  resumed.reject(new Error('second attempt'))
  expect(queued).toBe('waiting')
  expect(await outcome).toMatchObject([{ status: 'rejected', reason: { code: 'refused' } }])
})

function tracking(changed?: () => void) {
  const file = join(tmpdir(), `requests-${randomUUID()}`)
  onTestFinished(() => rm(file, { force: true }))
  const requests = new DownloadRequests(file, changed)
  const downloads = new WorkerDownloads(requests, { list: () => [], solelyFor: vi.fn(), filesOf: vi.fn(), cancel: vi.fn() })
  const ref = { key: randomUUID(), agent: randomUUID() }
  return { downloads, requests, ref }
}

it('withdraws a request even when the stop reaches the worker before it has finished saving it', async () => {
  const { downloads, requests, ref } = tracking()
  const started = downloads.start(ref, 'client', OWNER.id, () =>
    requests.addItem(OWNER, { backend: 'test', item: 'm' }, { name: 'model', engine: 'test' }),
  )
  const stopped = downloads.read(ref.key, 'client', () => true, true)
  await started
  expect(await stopped).toMatchObject({ state: 'cancelled' })
  expect(requests.list(() => true)).toEqual([])
})

it('does not cancel or count an approved installation shared with a page', async () => {
  const { downloads, requests, ref } = tracking()
  const ask = () => requests.addItem(OWNER, { backend: 'test', item: 'm' }, { name: 'model', engine: 'test' })
  await downloads.start(ref, 'client', OWNER.id, ask)
  const id = await ask()
  const installation = Promise.withResolvers<void>()
  const cancel = vi.fn()
  await downloads.approve(id, async () => {
    followInstall(installation.promise, () => 'installing', cancel)
    await requests.remove(id)
  })
  const result = await downloads.read(ref.key, 'client', () => true, true)
  installation.resolve()
  expect(result.state).toBe('shared')
  expect(cancel).not.toHaveBeenCalled()
})

it('waits for every nested worker install, retaining a failure when a later install succeeds', async () => {
  const settled = Promise.withResolvers<void>()
  const { downloads, ref } = tracking(settled.resolve)
  const last = Promise.withResolvers<void>()
  await downloads.start(ref, 'client', OWNER.id, async () => {
    followInstall(Promise.reject(new Error('first install failed')), () => 'installing')
    followInstall(last.promise, () => 'installing')
    return null
  })
  const read = () => downloads.read(ref.key, 'client', () => true, false)
  expect(await read()).toMatchObject({ state: 'running' })
  last.resolve()
  await settled.promise
  expect(await read()).toMatchObject({ state: 'failed' })
})
