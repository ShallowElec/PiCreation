import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Downloads, engineService } from '@picreation/kernel/testing'
import type { DownloadInfo, DownloadQueue, DownloadRequest, EngineHost, GpuDevice } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serverIn } from './engines.ts'
import { MossLibrary, type LibraryHooks } from './library.ts'

const sha256 = 'a'.repeat(64)
/** Newer than the shipped list, so the library offers this one; its VAE is on ModelScope, its LoRA only on Hugging Face. */
const CATALOG = {
  updated: '2999-01-01T00:00:00Z',
  items: [
    {
      id: 'vae',
      kind: 'vae',
      name: 'VAE',
      repo: 'Comfy-Org/MOSS-Image',
      revision: 'abc',
      modelscope: { repo: 'openmoss/MOSS-Image', revision: 'def' },
      files: [{ path: 'vae/flux2-vae_small.safetensors', size: 10, sha256 }],
    },
    {
      id: 'lora',
      kind: 'lora',
      name: 'LoRA',
      repo: 'someone/lora',
      revision: '123',
      files: [{ path: 'edit.safetensors', size: 10, sha256 }],
    },
    {
      id: 'config',
      kind: 'model',
      hidden: true,
      name: 'Config',
      repo: 'someone/config',
      revision: '456',
      files: [{ path: 'model_index.json', size: 1, sha256 }],
    },
    {
      id: 'model',
      kind: 'model',
      name: 'Model',
      needs: ['config', 'vae'],
      repo: 'someone/model',
      revision: '789',
      files: [{ path: 'model.safetensors', size: 100, sha256 }],
    },
    {
      id: 'other',
      kind: 'model',
      name: 'Other',
      needs: ['config', 'vae'],
      repo: 'someone/other',
      revision: 'aaa',
      files: [{ path: 'other.safetensors', size: 50, sha256 }],
    },
  ],
}

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'moss-library-'))
  await writeFile(join(dir, 'catalog.json'), JSON.stringify(CATALOG))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

type Hooks = Omit<LibraryHooks, 'engines'>

function libraryWith(hooks: Hooks, archive?: EngineHost['archive']): MossLibrary {
  const engines = engineService({ dataDir: dir, downloads: hooks.downloads, log: hooks.log, ...(archive ? { archive } : {}) })
  return new MossLibrary(dir, { ...hooks, engines })
}

/**
 * A started library over `dir`, offline, with the files `present` in its model folder, the queue's downloads `list` and
 * the machine's GPUs `devices`; `queued` collects the requests it queues, `cancelled` the downloads it calls off.
 */
async function started(present: string[] = [], list: Partial<DownloadInfo>[] = [], devices: GpuDevice[] = [], downloads?: DownloadQueue) {
  const models = join(dir, 'models')
  for (const file of present) {
    await mkdir(dirname(join(models, file)), { recursive: true })
    await writeFile(join(models, file), 'x'.repeat(CATALOG.items.flatMap((i) => i.files).find((f) => file.endsWith(f.path))!.size))
  }
  const cancelled: string[] = []
  const queued: DownloadRequest[] = []
  const hooks = {
    downloads: downloads ?? {
      list: () => list,
      onProgress: () => () => {},
      cancel: (id: string) => cancelled.push(id),
      enqueue: (request: DownloadRequest) => (queued.push(request), Promise.resolve(`d${queued.length}`)),
    },
    models: { dir: models, onChange: () => () => {} },
    gpu: { devices: () => Promise.resolve(devices) },
    net: { fetch: () => Promise.reject(new Error('offline')) },
    log: () => {},
  } as unknown as Hooks
  const library = libraryWith(hooks)
  await library.start()
  return { library, cancelled, queued }
}

/** The requests a started library over `dir`, offline, queues for `id`, once it has queued one or failed. */
async function queue(id: string): Promise<DownloadRequest[]> {
  const queued: DownloadRequest[] = []
  let done = () => {}
  let failed = (_: string) => {}
  const asked = new Promise<void>((resolve, reject) => ((done = resolve), (failed = (m) => reject(new Error(m)))))
  const hooks = {
    downloads: {
      list: () => [],
      onProgress: () => () => {},
      enqueue: (request: DownloadRequest) => (queued.push(request), done(), Promise.resolve('d1')),
    },
    models: { dir: join(dir, 'models'), onChange: () => () => {} },
    gpu: { devices: () => Promise.resolve([]) },
    net: { fetch: () => Promise.reject(new Error('offline')) },
    log: (message: string, level: string) => level === 'error' && failed(message),
  } as unknown as Hooks
  const library = libraryWith(hooks)
  await library.start()
  library.download(id)
  await asked
  return queued
}

describe('the moss library', () => {
  it.each([
    [
      'vae',
      [
        'https://huggingface.co/Comfy-Org/MOSS-Image/resolve/abc/vae/flux2-vae_small.safetensors',
        'https://www.modelscope.cn/models/openmoss/MOSS-Image/resolve/def/vae/flux2-vae_small.safetensors',
      ],
      'https://huggingface.co/Comfy-Org/MOSS-Image',
    ],
    ['lora', ['https://huggingface.co/someone/lora/resolve/123/edit.safetensors'], 'https://huggingface.co/someone/lora'],
  ])('queues %s from its canonical addresses, as a file from Hugging Face', async (id, urls, page) => {
    const queued = await queue(id)
    expect(queued.map((r) => ({ urls: r.urls, site: r.model?.site, page: r.model?.page }))).toEqual([{ urls, site: 'Hugging Face', page }])
  })

  it.each([
    ['with what it needs, when none of that is there', [], 111, 'available'],
    ['with what it needs that is not there', ['Comfy-Org--MOSS-Image/vae/flux2-vae_small.safetensors'], 101, 'available'],
    ['with just the missing parts when the weights are there', ['someone--model/model.safetensors'], 11, 'available'],
    [
      'as its own files once everything is there',
      ['someone--model/model.safetensors', 'someone--config/model_index.json', 'Comfy-Org--MOSS-Image/vae/flux2-vae_small.safetensors'],
      100,
      'installed',
    ],
  ])('offers a model at the bytes downloading it fetches: %s', async (_, present, size, state) => {
    const { library } = await started(present)
    expect(library.state().items.find((i) => i.id === 'model')).toMatchObject({
      size,
      state,
      family: 'moss-image',
      repo: 'someone/model',
    })
  })

  it('keeps resumable progress but drops the last speed and estimate as soon as the model is paused or fails', async () => {
    const file = join(dir, 'models/someone--model/model.safetensors')
    const part: Partial<DownloadInfo> = { file, state: 'running', bytes: 90, bytesPerSecond: 5, size: 100 }
    const { library } = await started(['someone--config/model_index.json', 'Comfy-Org--MOSS-Image/vae/flux2-vae_small.safetensors'], [part])
    const item = () => library.state().items.find((i) => i.id === 'model')
    expect(item()?.progress).toEqual({ fraction: 0.9, bytesPerSecond: 5, etaSeconds: 2 })
    part.state = 'paused'
    expect(item()?.paused).toBe(true)
    expect(item()?.progress).toEqual({ fraction: 0.9 })
    part.state = 'failed'
    part.problem = '连接中断'
    expect(item()).toMatchObject({ state: 'failed', size: 100, problem: part.problem })
    expect(item()?.progress).toEqual({ fraction: 0.9 })
  })

  async function withQueue(
    present: string[],
    exercise: (library: MossLibrary, transfers: Downloads, cancel: (item: string) => Promise<void>) => Promise<void>,
  ) {
    const transfers = new Downloads(
      join(dir, 'downloads.json'),
      {
        changed() {},
        finished: async () => {},
        error(message) {
          throw new Error(message)
        },
      },
      {
        async download() {
          throw new Error('unexpected network request')
        },
      },
    )
    transfers.limit(0)
    let cancelling = Promise.resolve()
    try {
      await transfers.load()
      const { library } = await started(present, [], [], {
        list: () => transfers.list(),
        onProgress: () => () => {},
        finished: (id) => transfers.finished(id),
        enqueue: async ({ file, into, ...request }) => transfers.add('moss', { ...request, file: join(dir, into, file) }),
        cancel: (id) => void (cancelling = transfers.cancel(id, { owner: 'moss' })),
      })
      await exercise(library, transfers, async (id) => {
        library.cancel(id)
        await cancelling
      })
    } finally {
      await transfers.close()
    }
  }

  it.each([false, true])('continuing a paused model keeps exactly the real requesters after cancellation (shared: %s)', async (shared) => {
    const models = join(dir, 'models')
    await withQueue([], async (library, transfers, cancel) => {
      library.download('model')
      await vi.waitFor(() => expect(transfers.list()).toHaveLength(3))
      const id = transfers.groups(models)[0]!.id
      transfers.pause(id)
      const status = (name: string) => library.state().items.find((item) => item.id === name)
      expect(status('model')?.paused).toBe(true)
      expect(status('other')?.state).toBe('available')
      await cancel('other')
      expect(transfers.groups(models)).toMatchObject([{ id, state: 'paused' }])
      const partial = join(models, 'someone--model/model.safetensors.part')
      await mkdir(dirname(partial), { recursive: true })
      await writeFile(partial, 'partial weights')
      if (shared) library.download('other')
      await vi.waitFor(() => expect(transfers.groups(models)).toHaveLength(shared ? 2 : 1))
      library.download('model')
      await vi.waitFor(() => expect(transfers.list().every((d) => d.state === 'queued')).toBe(true))
      await cancel('model')
      await expect(readFile(partial)).rejects.toMatchObject({ code: 'ENOENT' })
      const remaining = transfers.groups(models).filter((d) => d.state !== 'cancelled')
      expect(remaining.map((d) => [d.name, d.parts.length])).toEqual(shared ? [['Other', 3]] : [])
      if (shared) await cancel('other')
      expect(transfers.list().map((d) => d.state)).toEqual(Array<string>(shared ? 4 : 3).fill('cancelled'))
    })
  })

  const needed = ['someone--config/model_index.json', 'Comfy-Org--MOSS-Image/vae/flux2-vae_small.safetensors']
  const other = 'someone--other/other.safetensors'

  it('a second model with only shared files registers once, resumes its parts and withdraws without cancelling the first', async () => {
    await withQueue([other], async (library, transfers, cancel) => {
      const status = () => library.state().items.find((i) => i.id === 'other')
      library.download('model')
      await vi.waitFor(() => expect(transfers.list()).toHaveLength(3))
      expect(status()?.state).toBe('available')
      library.download('other')
      library.download('other')
      const requests = () => transfers.list().flatMap((d) => d.shared ?? [])
      await vi.waitFor(() => expect(requests()).toHaveLength(2))
      const shared = requests()
      expect(new Set(shared.map((r) => r.group)).size).toBe(1)
      expect(status()?.state).toBe('downloading')
      const first = transfers.list()[0]!.id
      transfers.pause(first)
      expect(status()?.paused).toBe(true)
      library.download('other')
      await vi.waitFor(() => expect(transfers.list().map((d) => d.state)).toEqual(['queued', 'queued', 'paused']))
      expect(requests()).toEqual(shared)
      await cancel('other')
      expect(requests()).toEqual([])
      expect(status()?.state).toBe('available')
      expect(transfers.list().map((d) => d.state)).toEqual(['queued', 'queued', 'paused'])
      await cancel('model')
      expect(transfers.list().map((d) => d.state)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    })
  })

  it('cancelling while a shared request is being registered leaves no late requests', async () => {
    await withQueue([other], async (library, transfers, cancel) => {
      library.download('model')
      await vi.waitFor(() => expect(transfers.list()).toHaveLength(3))
      library.download('other')
      expect(transfers.list().flatMap((d) => d.shared ?? [])).toHaveLength(1)
      const cancelled = cancel('other')
      expect(transfers.list().flatMap((d) => d.shared ?? [])).toEqual([])
      await cancelled
      await vi.waitFor(() => expect(transfers.list().flatMap((d) => d.shared ?? [])).toEqual([]))
      await cancel('model')
      expect(transfers.list().map((d) => d.state)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    })
  })

  it('a cancellation before the queue acknowledges a shared file withdraws the late claim, never the primary file', async () => {
    const part: DownloadInfo = {
      id: 'primary',
      group: 'model:first',
      owner: 'moss',
      file: join(dir, 'models', needed[0]!),
      name: 'config',
      state: 'queued',
      priority: 0,
      bytes: 0,
    }
    const reply = Promise.withResolvers<string>()
    const enqueue = vi.fn((_request: DownloadRequest) => reply.promise)
    const cancel = vi.fn()
    const { library } = await started([other], [], [], {
      list: () => [part],
      onProgress: () => () => {},
      finished: async () => {},
      enqueue,
      cancel,
    })
    library.download('other')
    library.cancel('other')
    expect(cancel).not.toHaveBeenCalled()
    part.shared = [{ group: enqueue.mock.calls[0]![0].group!.id, id: 'late' }]
    reply.resolve(part.id)
    await vi.waitFor(() => expect(cancel.mock.calls).toEqual([['late']]))
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('reports and retries a failed shared dependency in the requesting group (own transfer: %s)', async (own) => {
    const group = 'other:second'
    const failed = { problem: '编码器校验失败', detail: 'bad checksum' }
    const { library, queued } = await started(
      [other, needed[0]!],
      [
        {
          file: join(dir, 'models', needed[1]!),
          group: 'model:first',
          id: 'primary',
          state: 'failed',
          shared: [{ group, id: 'second' }],
          ...failed,
        },
        ...(own ? [{ file: join(dir, 'models', other), group, id: 'own', state: 'done' as const }] : []),
      ],
    )
    expect(library.state().items.find((i) => i.id === 'other')).toMatchObject({ state: 'failed', ...failed })
    library.download('other')
    await vi.waitFor(() => expect(queued.map((r) => [r.file, r.group?.id])).toEqual([[needed[1], group]]))
  })

  it.each(['running', 'failed'] as const)('an earlier weight does not claim another model’s %s transfer', async (state) => {
    const { library, cancelled } = await started(
      [other, needed[0]!],
      [
        {
          id: 'first',
          file: join(dir, 'models', needed[1]!),
          group: 'model:first',
          state,
          ...(state === 'failed' && { problem: '校验失败' }),
        },
        { id: 'old', file: join(dir, 'models', other), group: 'other:old', state: 'done' },
      ],
    )
    expect(library.state().items.find((i) => i.id === 'other')?.state).toBe('available')
    library.cancel('other')
    expect(cancelled).toEqual([])
  })

  it.each<[string, DownloadInfo['state'], string | undefined, string | undefined, string[]]>([
    ['asks for parts still held by a running download, so cancellation leaves them', 'running', 'model:a', 'model:a', [...needed, other]],
    ['asks for parts still held by a paused download', 'paused', 'model:a', 'model:a', [...needed, other]],
    ['does not ask for what it needs that a finished download left', 'done', 'model:a', 'model:a', [other]],
    ['does not requeue completed parts from another group of the same model', 'running', 'model:a', 'model:b', [other]],
    ['does not treat independent files as a group', 'running', undefined, undefined, [other]],
  ])('%s', async (_, state, finished, current, files) => {
    const { library, queued } = await started(needed, [
      ...needed.map((file, k) => ({
        id: `need${k}`,
        file: join(dir, 'models', file),
        state: 'done' as const,
        ...(finished && { group: finished }),
      })),
      { id: 'model', file: join(dir, 'models/someone--model/model.safetensors'), state, ...(current && { group: current }) },
    ])
    library.download('other')
    await vi.waitFor(() => expect(queued.map((r) => r.file)).toEqual(files))
  })

  it('resumes only the unfinished weights without asking again for its own completed parts', async () => {
    const group = 'model:old'
    const { library, queued } = await started(needed, [
      ...needed.map((file, k) => ({ id: `need${k}`, file: join(dir, 'models', file), state: 'done' as const, group })),
      { id: 'model', file: join(dir, 'models/someone--model/model.safetensors'), state: 'paused', group },
    ])
    library.download('model')
    await vi.waitFor(() => expect(queued.map((r) => [r.file, r.group?.id])).toEqual([['someone--model/model.safetensors', group]]))
  })

  it.each<[string, (dir: string) => Promise<unknown>, string]>([
    [
      'a fresh one, which shows the model list it ships with and no engine list',
      (dir) => rm(join(dir, 'catalog.json')),
      '模型列表更新失败，显示的是应用自带的；引擎版本列表更新失败',
    ],
    [
      'one that saved both lists before',
      (dir) => writeFile(join(dir, 'library.json'), JSON.stringify({ release: { tag: 'v1', assets: [] } })),
      '模型列表更新失败，显示的是上次保存的；引擎版本列表更新失败，显示的是上次保存的',
    ],
  ])('says on its card, and only in the log’s file, that it could not look for a newer list or engine: %s', async (_, before, problem) => {
    await before(dir)
    const levels: string[] = []
    const hooks = {
      downloads: { list: () => [], onProgress: () => () => {} },
      models: { dir: join(dir, 'models'), onChange: () => () => {} },
      gpu: { devices: () => Promise.resolve([]) },
      net: { fetch: () => Promise.reject(new Error('HTTP 403')) },
      log: (_: string, level: string) => levels.push(level),
    } as unknown as Hooks
    const library = libraryWith(hooks)
    await library.start()
    await library.refresh()
    expect(library.state().problem).toBe(problem)
    expect([...new Set(levels)]).toEqual(['debug'])
  })

  it.each<[string, GpuDevice[], string]>([
    ['without an NVIDIA GPU', [], '需要 NVIDIA 显卡'],
    [
      'whose NVIDIA GPU is older than any build runs on',
      [{ index: 0, name: 'GTX 1080', vendor: 'nvidia', totalBytes: 8e9, driver: '580.95.05', computeCapability: '6.1' }],
      '需要较新的 NVIDIA 显卡和驱动',
    ],
    [
      'whose NVIDIA driver is too old to report the compute capability',
      [{ index: 0, name: 'GTX 780', vendor: 'nvidia', totalBytes: 3e9, driver: '470.256.02' }],
      '需要较新的 NVIDIA 显卡和驱动',
    ],
  ])('says no engine build runs on a machine %s, so the app offers none to install', async (_, devices, why) => {
    const { library } = await started([], [], devices)
    await vi.waitFor(() => expect(library.state().unsupported).toBe(why))
  })

  it('puts each download of an item in a group of its own, as cancelling one deletes what its group finished', async () => {
    const { library, queued } = await started()
    library.download('lora')
    await vi.waitFor(() => expect(queued).toHaveLength(1))
    await vi.waitFor(() => expect(library.state().items.find((i) => i.id === 'lora')?.state).toBe('available'))
    library.download('lora')
    await vi.waitFor(() => expect(queued).toHaveLength(2))
    expect(queued[0]!.group!.id).not.toBe(queued[1]!.group!.id)
  })

  it('calls off a model’s download through its own file alone, as a file it needs may be a part of another download', async () => {
    const { library, cancelled } = await started(
      [],
      [
        { id: 'vae', file: join(dir, 'models/Comfy-Org--MOSS-Image/vae/flux2-vae_small.safetensors'), state: 'running' },
        { id: 'own', file: join(dir, 'models/someone--model/model.safetensors'), state: 'queued' },
      ],
    )
    library.cancel('model')
    expect(cancelled).toEqual(['own'])
  })
})

const id = 'engine:cu13'
const old = 'v2.2.0-cu13'
const target = 'v2.3.0-cu13'
const other = 'v2.1.0-cu12'
const archiveName = process.platform === 'win32' ? 'mossinfer-2.3.0-windows-cu13-x86_64.zip' : 'mossinfer-2.3.0-linux-cu13-x86_64.tar.gz'
const payload = 'moss release'
const digest = createHash('sha256').update(payload).digest('hex')
const server = (folder: string) => serverIn(join(dir, 'engines', folder))
const savedEngine = async () => (JSON.parse(await readFile(join(dir, 'library.json'), 'utf8')) as { engine?: string }).engine

async function put(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

/** The queue and extractor supply a tiny release. The host publishes, probes, rolls back and prunes real directories. */
async function engines(installed: string[] = [], options: { live?: boolean; flat?: boolean; missingHash?: boolean; legacy?: string } = {}) {
  for (const folder of installed) await put(server(folder), folder)
  const asset = {
    name: archiveName,
    url: `https://example.org/${archiveName}`,
    size: payload.length,
    sha256: options.missingHash ? undefined : digest,
  }
  const release = { tag: 'v2.3.0', assets: [asset] }
  await writeFile(join(dir, 'library.json'), JSON.stringify({ engine: installed[0], release: options.live ? undefined : release }))
  const rows: DownloadInfo[] = []
  const arrive = async (file: string, contents: string, group?: string) => {
    await put(file, contents)
    const id = `d${rows.length}`
    rows.push({
      id,
      name: archiveName,
      file,
      owner: 'moss',
      state: 'done',
      bytes: contents.length,
      priority: 0,
      ...(group ? { group } : {}),
    })
    return id
  }
  if (options.legacy) await arrive(join(dir, 'engines', '.downloads', archiveName), options.legacy)
  const enqueue = vi.fn((request: DownloadRequest) => arrive(join(dir, request.file), payload, request.group?.id))
  const downloads: DownloadQueue = {
    list: () => rows,
    enqueue,
    onProgress: () => () => {},
    finished: () => Promise.resolve(),
    cancel: vi.fn(),
  }
  const test = vi.fn(async (path: string) => void (await readFile(path)))
  const changed = vi.fn(async (path: string | null) => {
    if (path) await readFile(path)
  })
  const hooks = {
    downloads,
    models: { dir: join(dir, 'models'), onChange: () => () => {} },
    gpu: { devices: () => Promise.resolve([]) },
    net: {
      fetch: async (url: string) => {
        if (!options.live || !url.endsWith('/releases/latest')) throw new Error('offline')
        return {
          status: 200,
          json: () => ({
            tag_name: release.tag,
            assets: [{ name: asset.name, browser_download_url: asset.url, size: asset.size, digest: `sha256:${asset.sha256}` }],
          }),
        }
      },
    },
    log: vi.fn(),
    test,
    engineChanged: () => changed(library.engine()),
  } as unknown as Hooks
  const library = libraryWith(hooks, {
    extract: async (file, into) => put(serverIn(options.flat ? into : join(into, 'mossinfer')), await readFile(file, 'utf8')),
  })
  await library.start()
  if (options.live) await library.refresh()
  const item = () => library.state().items.find((i) => i.id === id)!
  return { library, item, enqueue, test, changed, asset }
}

describe('MOSS engine releases', () => {
  it('installs a wrapped release by digest, probes the final location, and selects the first engine', async () => {
    const { library, item, enqueue, test, changed, asset } = await engines([], { live: true })
    expect(item()).toMatchObject({ state: 'available', size: payload.length })
    library.download(id)
    await vi.waitFor(() => expect(item()).toMatchObject({ state: 'installed', active: true }))
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        urls: [asset.url],
        file: `engines/.downloads/${archiveName}`,
        into: 'data',
        size: payload.length,
        sha256: digest,
      }),
    )
    expect(test).toHaveBeenCalledWith(server(target))
    expect(changed).toHaveBeenCalledWith(server(target))
    expect(await savedEngine()).toBe(target)
    await library.remove(id)
    expect(library.engine()).toBeNull()
    expect(await savedEngine()).toBeUndefined()
    expect(changed).toHaveBeenLastCalledWith(null)
  })

  it('upgrades the active build from a flat archive, preserving other variants for use and removal', async () => {
    const { library, item, changed } = await engines([old, other], { flat: true })
    expect(item()).toMatchObject({ state: 'update', active: true })
    library.download(id)
    await vi.waitFor(() => expect(item()).toMatchObject({ state: 'installed', active: true }))
    expect(library.engine()).toBe(server(target))
    await expect(readFile(server(old))).rejects.toMatchObject({ code: 'ENOENT' })
    await library.use('engine:cu12')
    expect(library.engine()).toBe(server(other))
    await library.remove('engine:cu12')
    expect(changed.mock.calls.map(([path]) => path)).toEqual([server(target), server(other), server(target)])
    expect(await savedEngine()).toBe(target)
  })

  it('does not switch away from another selected variant just because a new one was downloaded', async () => {
    const { library, item, changed } = await engines([other])
    library.download(id)
    await vi.waitFor(() => expect(item().state).toBe('installed'))
    expect(library.engine()).toBe(server(other))
    expect(changed).not.toHaveBeenCalled()
    await library.use(id)
    expect(library.engine()).toBe(server(target))
  })

  it('refuses an update lacking a checksum before enqueue and leaves the installed version in use', async () => {
    const { library, item, enqueue } = await engines([old], { missingHash: true })
    library.download(id)
    expect(item().problem).toContain('校验值')
    expect(enqueue).not.toHaveBeenCalled()
    expect(library.engine()).toBe(server(old))
  })

  it('rechecks the hash of a legacy completed queue entry before allowing it to replace the old build', async () => {
    const { library, item, enqueue, test } = await engines([old], { legacy: 'bad contents' })
    await vi.waitFor(() => expect(item().problem).toContain('校验失败'))
    expect(enqueue).not.toHaveBeenCalled()
    expect(test).not.toHaveBeenCalled()
    expect(library.engine()).toBe(server(old))
  })

  it('shows a failed hello and removes the broken update, leaving the old build usable offline', async () => {
    const { library, item, test, changed } = await engines([old, other])
    test.mockRejectedValueOnce(new Error('引擎协议版本不兼容'))
    library.download(id)
    await vi.waitFor(() => expect(item().problem).toContain('引擎协议版本不兼容'))
    expect(test).toHaveBeenCalledWith(server(target))
    expect(changed).not.toHaveBeenCalled()
    expect(await savedEngine()).toBe(old)
    await expect(readFile(server(target))).rejects.toMatchObject({ code: 'ENOENT' })
    await library.use('engine:cu12')
    await library.use(id)
    expect(library.engine()).toBe(server(old))
    expect(await readFile(server(old), 'utf8')).toBe(old)
  })

  it('restores the running and saved selection on activation failure and retries without downloading again', async () => {
    const { library, item, changed, enqueue } = await engines([old])
    changed.mockRejectedValueOnce(new Error('引擎无法启动'))
    library.download(id)
    await vi.waitFor(() => expect(item().problem).toContain('引擎无法启动'))
    expect(changed.mock.calls.map(([path]) => path)).toEqual([server(target), server(old)])
    expect(library.engine()).toBe(server(old))
    expect(await savedEngine()).toBe(old)
    expect(await readFile(server(target), 'utf8')).toBe(payload)
    await library.use(id)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(library.engine()).toBe(server(target))
    expect(await savedEngine()).toBe(target)
    await expect(readFile(server(old))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps the old selection durable during activation and removes the candidate if cancelled', async () => {
    const { library, item, changed } = await engines([old])
    let saved: string | undefined
    changed.mockImplementationOnce(async () => {
      saved = await savedEngine()
      library.cancel(id)
    })
    library.download(id)
    await vi.waitFor(() => expect(item()).toMatchObject({ state: 'update', active: true }))
    expect(saved).toBe(old)
    expect(library.engine()).toBe(server(old))
    expect(await savedEngine()).toBe(old)
    await expect(readFile(server(target))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('offers the retained candidate again after restart without silently replacing the active old engine', async () => {
    const { library, item, enqueue } = await engines([old, target])
    expect(library.engine()).toBe(server(old))
    expect(item().active).not.toBe(true)
    expect(item().problem).toContain(old.split('-')[0])
    await library.use(id)
    expect(library.engine()).toBe(server(target))
    expect(enqueue).not.toHaveBeenCalled()
    await expect(readFile(server(old))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not delete the selected engine when its replacement cannot start', async () => {
    const { library, changed } = await engines([old, other])
    changed.mockRejectedValueOnce(new Error('替代引擎启动失败'))
    await expect(library.remove(id)).rejects.toThrow('替代引擎启动失败')
    expect(library.engine()).toBe(server(old))
    expect(await savedEngine()).toBe(old)
    expect(await readFile(server(old), 'utf8')).toBe(old)
  })
})
