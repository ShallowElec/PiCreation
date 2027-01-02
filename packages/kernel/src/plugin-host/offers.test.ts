import { createHash } from 'node:crypto'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DownloadInfo, Library, ModelEntry, ModelOffer, OfferedFile } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Downloads, within } from '../downloads'
import type { Net } from '../net/service'
import { modelOffers } from './offers'

let dir: string
let close: () => Promise<void>
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-offers-'))
})
afterEach(async () => {
  await close()
  await rm(dir, { recursive: true, force: true })
})

/** A file of as many bytes as `size`, its own name over and over. */
const bytesOf = (name: string, size: number) => name.repeat(size).slice(0, size)
const part = (name: string, size: number, rest: Partial<OfferedFile> = {}): OfferedFile => ({
  urls: [`https://models.example/${name}`],
  file: `editor/${name}`,
  into: 'models',
  name,
  size,
  sha256: createHash('sha256').update(bytesOf(name, size)).digest('hex'),
  ...rest,
})
const offer = (id: string, ...files: OfferedFile[]): ModelOffer => ({ id, name: id, files })
const EDITOR = offer('model:editor', part('model', 60), part('encoder', 30), part('vae', 10))

/**
 * `offers` over the app's own download queue kept in `dir`, and a model library that lists what the queue finished
 * after `library`. The network holds every file until `deliver` or `fail` lets it go.
 */
async function open(offers: ModelOffer[], library: Partial<ModelEntry>[] = [], list = () => offers) {
  const models = join(dir, 'models')
  let listed = [...library] as ModelEntry[]
  const heard = new Set<(d: DownloadInfo) => void>()
  const asked: string[] = []
  const going = new Map<string, (error?: Error) => void>()
  const report = new Map<string, (bytes: number, bytesPerSecond: number) => void>()
  const net: Pick<Net, 'download'> = {
    download: async ({ urls, target }, signal, progress) => {
      signal.throwIfAborted()
      const name = urls[0]!.split('/').at(-1)!
      asked.push(name)
      const { promise, resolve, reject } = Promise.withResolvers<void>()
      going.set(name, (error) => (error ? reject(error) : resolve()))
      report.set(name, (bytes, bytesPerSecond) => progress({ bytes, bytesPerSecond }))
      signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
      await promise
      const size = offers.flatMap((o) => o.files).find((f) => f.name === name)!.size
      await writeFile(target, bytesOf(name, size))
      progress({ bytes: size, total: size })
      return { url: urls[0]! }
    },
  }
  const queue = new Downloads(
    join(dir, 'downloads.json'),
    {
      changed: (list) => list.forEach((d) => heard.forEach((listener) => listener(d))),
      finished: async ({ file }) => {
        listed = [...listed, { path: file, copies: [] } as unknown as ModelEntry]
      },
      deleted: (file) => (listed = listed.filter((m) => m.path !== file)),
      error: (message) => {
        throw new Error(message)
      },
    },
    net,
  )
  close = () => queue.close()
  queue.limit(9)
  await queue.load()
  const logged: string[] = []
  const lib = modelOffers(
    {
      dataDir: join(dir, 'data'),
      log: (message) => void logged.push(message),
      models: { dir: models, list: () => listed, onChange: () => () => {} },
      downloads: {
        enqueue: async ({ file, into, ...request }) => queue.add('test', { ...request, file: within(join(dir, into), file) }),
        list: () => queue.list(),
        onProgress: (listener) => {
          heard.add(listener)
          return () => heard.delete(listener)
        },
        cancel: (id) => void queue.cancel(id),
      },
    },
    list,
  )
  const settle = async (name: string, error?: Error) => {
    await vi.waitFor(() => expect(going.has(name)).toBe(true))
    going.get(name)!(error)
    going.delete(name)
    const ended = error ? 'failed' : 'done'
    await vi.waitFor(() => expect(queue.list().find((d) => d.name === name)?.state).toBe(ended))
  }
  return {
    lib,
    asked,
    queue,
    logged,
    report,
    deliver: (name: string) => settle(name),
    fail: (name: string, why: string) => settle(name, new Error(why)),
  }
}

const item = (lib: Library, id = EDITOR.id) => lib.state().items.find((i) => i.id === id)
const there = (name: string) =>
  access(join(dir, 'models', 'editor', name)).then(
    () => true,
    () => false,
  )

it('counts the declared environment and real sidecars, not a stale model entry at the same path, for an installed offer', async () => {
  close = async () => {}
  let installed = false
  let present = true
  let notify!: () => void
  const config = part('config', 7, { into: 'data', has: () => present })
  const lib = modelOffers(
    {
      dataDir: '/data',
      log: () => {},
      models: { dir: '/models', list: () => [{ sha256: config.sha256, copies: [] } as unknown as ModelEntry], onChange: () => () => {} },
      downloads: { enqueue: async () => 'd', list: () => [], onProgress: () => () => {}, cancel: () => {} },
      python: {
        ready: async () => {
          if (!installed) throw new Error('not installed')
          return '/python'
        },
        onChange: (_, changed) => {
          notify = changed
          return () => {}
        },
        install: async () => {
          installed = true
        },
      },
    },
    () => [{ ...offer(EDITOR.id, config), licence: { name: 'MIT', commercial: true }, setup: { python: 'env' } }],
  )
  await lib.refresh()
  expect(item(lib)).toMatchObject({ state: 'available', size: 0 })
  lib.download(EDITOR.id)
  expect(item(lib)?.state).toBe('downloading')
  await expect.poll(() => item(lib)?.state).toBe('installed')
  installed = false
  notify()
  await expect.poll(() => item(lib)?.state).toBe('available')
  present = false
  expect(item(lib)?.size).toBe(7)
})

it('offers a model of several files with their size together, and is installed once all of them are there', async () => {
  const { lib, asked, deliver } = await open([EDITOR])
  expect(lib.state().items).toEqual([{ id: 'model:editor', name: 'model:editor', kind: 'model', state: 'available', size: 100 }])
  lib.download(EDITOR.id)
  await deliver('encoder')
  await deliver('vae')
  expect(asked.sort()).toEqual(['encoder', 'model', 'vae'])
  expect(item(lib)).toMatchObject({ state: 'downloading', size: 100, progress: { fraction: 0.4 } })
  await deliver('model')
  expect(item(lib)).toMatchObject({ state: 'installed', size: 100 })
})

it.each<[string, ModelOffer, Partial<ModelEntry>[]]>([
  ['by its hash, wherever it is', EDITOR, [{ path: '/elsewhere/qwen', copies: [], sha256: EDITOR.files[1]!.sha256 }]],
  ['by the plugin’s word', offer(EDITOR.id, EDITOR.files[0]!, { ...EDITOR.files[1]!, has: () => true }, EDITOR.files[2]!), []],
])('neither counts nor fetches a file known to be there %s', async (_, editor, library) => {
  const { lib, asked, deliver } = await open([editor], library)
  expect(item(lib)).toMatchObject({ state: 'available', size: 70 })
  lib.download(editor.id)
  await deliver('vae')
  expect(item(lib)).toMatchObject({ size: 70, progress: { fraction: 10 / 70 } })
  await deliver('model')
  expect(asked).not.toContain('encoder')
  expect(item(lib)).toMatchObject({ state: 'installed' })
})

it('says why a file failed once the others are in, and then fetches that one alone', async () => {
  const { lib, asked, deliver, fail } = await open([EDITOR])
  lib.download(EDITOR.id)
  await fail('vae', '磁盘空间不足')
  expect(item(lib)).toMatchObject({ state: 'downloading' })
  await deliver('model')
  await deliver('encoder')
  expect(item(lib)).toMatchObject({ state: 'failed', problem: '磁盘空间不足', size: 10 })
  asked.length = 0
  lib.download(EDITOR.id)
  await deliver('vae')
  expect(asked).toEqual(['vae'])
  expect(item(lib)).toMatchObject({ state: 'installed' })
})

it('reports the model’s remaining time from its live queue and the resumable share of a failed file', async () => {
  const { lib, report, fail, deliver } = await open([EDITOR])
  lib.download(EDITOR.id)
  await deliver('encoder')
  await deliver('vae')
  await vi.waitFor(() => expect(report.has('model')).toBe(true))
  report.get('model')!(50, 2)
  expect(item(lib)?.progress).toEqual({ fraction: 0.9, bytesPerSecond: 2, etaSeconds: 5 })
  await fail('model', '连接中断')
  expect(item(lib)).toMatchObject({ state: 'failed', size: 60 })
  expect(item(lib)?.progress).toEqual({ fraction: 50 / 60 })
})

it('deletes what it fetched when cancelled, and offers it whole again', async () => {
  const { lib, deliver } = await open([EDITOR])
  lib.download(EDITOR.id)
  await deliver('encoder')
  lib.cancel(EDITOR.id)
  await vi.waitFor(() => expect(item(lib)).toMatchObject({ state: 'available', size: 100 }))
  expect(await there('encoder')).toBe(false)
})

it('resumes the paused model as the same request, so cancelling it still removes the completed parts', async () => {
  const { lib, queue, deliver, asked } = await open([EDITOR])
  lib.download(EDITOR.id)
  await deliver('encoder')
  const part = queue.list().find((d) => d.name === 'model')!
  queue.pause(part.id)
  await vi.waitFor(() => expect(queue.list().filter((d) => d.state === 'paused')).toHaveLength(2))
  expect(item(lib)).toMatchObject({ paused: true, progress: { fraction: 0.3 } })
  asked.length = 0
  lib.download(EDITOR.id)
  await vi.waitFor(() => expect(asked.sort()).toEqual(['model', 'vae']))
  expect(item(lib)?.paused).toBeUndefined()
  await queue.cancel(part.id)
  expect(await there('encoder')).toBe(false)
  expect(item(lib)).toMatchObject({ state: 'available', size: 100 })
})

it('continuing a model during the cancellation grace keeps every part past the original deadline', async () => {
  const { lib, queue, deliver } = await open([EDITOR])
  lib.download(EDITOR.id)
  await deliver('encoder')
  const part = queue.list().find((d) => d.name === 'model')!
  queue.limit(0)
  vi.useFakeTimers()
  try {
    await queue.cancelSoon(part.id)
    expect(item(lib)?.paused).toBe(true)
    lib.download(EDITOR.id)
    await vi.advanceTimersByTimeAsync(8_000)
  } finally {
    vi.useRealTimers()
  }
  // Wait for any asynchronous deletion triggered by the deadline before inspecting the partial model.
  await queue.close()
  expect(
    queue
      .list()
      .map((d) => d.state)
      .sort(),
  ).toEqual(['done', 'queued', 'queued'])
  expect(await there('encoder')).toBe(true)
})

it('goes on with a download after a restart, still as one', async () => {
  const before = await open([EDITOR])
  before.lib.download(EDITOR.id)
  await before.deliver('encoder')
  await before.queue.close()
  const { lib } = await open([EDITOR], [{ path: join(dir, 'models', 'editor', 'encoder'), copies: [] }])
  expect(item(lib)).toMatchObject({ state: 'downloading', size: 100, progress: { fraction: 0.3 } })
  lib.cancel(EDITOR.id)
  await vi.waitFor(() => expect(item(lib)).toMatchObject({ state: 'available', size: 100 }))
  expect(await there('encoder')).toBe(false)
})

it('leaves a file two models share to the one still wanted when the other is cancelled', async () => {
  const camera = offer('model:camera', part('camera', 80), EDITOR.files[2]!)
  const { lib, deliver } = await open([EDITOR, camera])
  lib.download(EDITOR.id)
  await deliver('vae')
  expect(item(lib, camera.id)).toMatchObject({ state: 'available', size: 80 })
  lib.download(camera.id)
  await deliver('camera')
  lib.cancel(EDITOR.id)
  await vi.waitFor(() => expect(item(lib)).toMatchObject({ state: 'available', size: 90 }))
  expect(await there('vae')).toBe(true)
  expect(item(lib, camera.id)).toMatchObject({ state: 'installed' })
})

it.each<[string, unknown[], RegExp]>([
  ['of no files', [{ ...EDITOR, id: 'bad', files: [] }], /^offers of models: bad names no files/],
  ['without its files', [{ id: 'bad', name: 'bad' }], /^offers of models: bad names no files/],
  ['of a file of no size', [offer('bad', part('model', 60), part('empty', 0))], /^offers of models: bad names no files, or one without/],
  ['of a file whose size is no number', [offer('bad', part('model', 60, { size: NaN }))], /^offers of models: bad names no files, or one/],
  ['that is none', [null], /^offers of models: number 2 of the list is no offer: /],
  ['of a file that is none', [{ ...EDITOR, id: 'bad', files: [null] }], /^offers of models: number 2 of the list is no offer: /],
  ['of a file without a place', [offer('bad', part('model', 60, { file: undefined as never }))], /^offers of models: number 2 of the list/],
  [
    'of a file the plugin cannot look for',
    [
      offer(
        'bad',
        part('model', 60, {
          has: () => {
            throw new Error('no table')
          },
        }),
      ),
    ],
    /^offers of models: number 2 of the list is no offer: no table$/,
  ],
  ['with the id of another', [{ ...EDITOR, name: 'bad' }], /^offers of models: two have the id model:editor/],
])('leaves out an offer %s, and logs that once', async (_, bad, said) => {
  const { lib, logged } = await open([EDITOR, ...(bad as ModelOffer[])])
  lib.state()
  expect(lib.state().items.map((i) => i.name)).toEqual([EDITOR.name])
  expect(logged).toEqual([expect.stringMatching(said)])
})

it('offers nothing where the plugin fails to list its offers, and logs why', async () => {
  const { lib, logged } = await open([], [], () => {
    throw new Error('no table')
  })
  expect(lib.state().items).toEqual([])
  expect(() => lib.download(EDITOR.id)).not.toThrow()
  expect(logged).toEqual(['offers of models: they could not be listed: no table'])
})

it('says that a download the queue refuses did not start, with its English behind the sentence', async () => {
  const { lib } = await open([offer(EDITOR.id, part('model', 60, { file: '../model' }))])
  lib.download(EDITOR.id)
  const told = { state: 'failed', problem: '操作未完成，请重试', detail: expect.stringContaining('outside its folder') }
  await vi.waitFor(() => expect(item(lib)).toMatchObject(told))
})

it.each([
  ['the queue refuses', 'refuse'],
  ['failed', 'fail'],
] as const)('keeps what the system said of a download %s behind the sentence', async (_, how) => {
  close = async () => {}
  const why = { problem: '磁盘空间不足', detail: 'ENOSPC: no space left on device' }
  const failed = { id: 'd', file: '/models/editor/model', state: 'failed', ...why } as DownloadInfo
  const refused = Object.assign(new Error(why.problem), { said: why.detail })
  const lib = modelOffers(
    {
      dataDir: '/data',
      log: () => {},
      models: { dir: '/models', list: () => [], onChange: () => () => {} },
      downloads: {
        enqueue: () => Promise.reject(refused),
        list: () => (how === 'fail' ? [failed] : []),
        onProgress: () => () => {},
        cancel: () => {},
      },
    },
    () => [offer(EDITOR.id, part('model', 60))],
  )
  if (how === 'refuse') lib.download(EDITOR.id)
  await vi.waitFor(() => expect(item(lib)).toMatchObject({ state: 'failed', ...why }))
})
