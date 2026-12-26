import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DownloadInfo, DownloadRequest, GpuDevice } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

/**
 * A started library over `dir`, offline, with the files `present` in its model folder, the queue's downloads `list` and
 * the machine's GPUs `devices`; `queued` collects the requests it queues, `cancelled` the downloads it calls off.
 */
async function started(present: string[] = [], list: Partial<DownloadInfo>[] = [], devices: GpuDevice[] = []) {
  const models = join(dir, 'models')
  for (const file of present) {
    await mkdir(dirname(join(models, file)), { recursive: true })
    await writeFile(join(models, file), 'x'.repeat(CATALOG.items.flatMap((i) => i.files).find((f) => file.endsWith(f.path))!.size))
  }
  const cancelled: string[] = []
  const queued: DownloadRequest[] = []
  const hooks = {
    downloads: {
      list: () => list,
      onProgress: () => () => {},
      cancel: (id: string) => cancelled.push(id),
      enqueue: (request: DownloadRequest) => (queued.push(request), Promise.resolve(`d${queued.length}`)),
    },
    models: { dir: models, onChange: () => () => {} },
    gpu: { devices: () => Promise.resolve(devices) },
    net: { fetch: () => Promise.reject(new Error('offline')) },
    log: () => {},
  } as unknown as LibraryHooks
  const library = new MossLibrary(dir, hooks)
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
  } as unknown as LibraryHooks
  const library = new MossLibrary(dir, hooks)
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
    expect(library.state().items.find((i) => i.id === 'model')).toMatchObject({ size, state })
  })

  it.each<[string, DownloadInfo['state'], string[]]>([
    [
      'asks for what it needs that another download still under way holds done, so cancelling that one leaves it',
      'running',
      ['someone--config/model_index.json', 'Comfy-Org--MOSS-Image/vae/flux2-vae_small.safetensors', 'someone--other/other.safetensors'],
    ],
    ['does not ask for what it needs that a finished download left', 'done', ['someone--other/other.safetensors']],
  ])('%s', async (_, model, files) => {
    const needed = ['someone--config/model_index.json', 'Comfy-Org--MOSS-Image/vae/flux2-vae_small.safetensors']
    const { library, queued } = await started(needed, [
      ...needed.map((file, k) => ({ id: `need${k}`, file: join(dir, 'models', file), state: 'done' as const })),
      { id: 'model', file: join(dir, 'models/someone--model/model.safetensors'), state: model },
    ])
    library.download('other')
    await vi.waitFor(() => expect(queued.map((r) => r.file)).toEqual(files))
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
    } as unknown as LibraryHooks
    const library = new MossLibrary(dir, hooks)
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
