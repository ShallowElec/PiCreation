import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DownloadRequest } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
  ],
}

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'moss-library-'))
  await writeFile(join(dir, 'catalog.json'), JSON.stringify(CATALOG))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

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
})
