import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { DownloadInfo, DownloadRequest, GpuDevice, Library, ModelEntry } from '@picreation/plugin-api'
import { OFFERS, Offers, withOffers } from './offers.ts'

const DIR = '/data/models'

/**
 * The plugin's library over no engine builds, on a machine with `devices`, with a model library holding `entries` and a
 * queue that keeps what it is asked.
 */
function library(entries: Partial<ModelEntry>[] = [], devices: GpuDevice[] = []) {
  const asked: DownloadRequest[] = []
  const downloads: DownloadInfo[] = []
  const offers = new Offers({
    downloads: {
      enqueue: async (request) => {
        asked.push(request)
        downloads.push({
          id: 'd1',
          name: request.name,
          owner: 'sdcpp',
          file: join(DIR, request.file),
          state: 'running',
          priority: 0,
          bytes: 0,
        })
        return 'd1'
      },
      finished: async () => undefined,
      list: () => downloads,
      onProgress: () => () => {},
      cancel: () => {},
    },
    models: {
      dir: DIR,
      list: () => entries as ModelEntry[],
      find: () => [],
      onChange: () => () => {},
      register: async () => {},
      classify: () => {},
    },
    devices: () => Promise.resolve(devices),
    log: () => {},
  })
  const engines = { state: () => ({ items: [] }), onChange: () => () => {} } as unknown as Library
  return { lib: withOffers(engines, offers), asked }
}

const RTX: GpuDevice = {
  index: 0,
  name: 'RTX 4090',
  vendor: 'nvidia',
  driver: '580.95.05',
  computeCapability: '8.9',
  totalBytes: 24 * 2 ** 30,
}

it.each([
  ['recommends', 'without a GPU', [], true],
  ['recommends', 'beside a GPU that shares the system memory', [{ ...RTX, unified: true }], true],
  ['recommends', 'beside an NVIDIA GPU with less memory of its own than a starter plan needs', [{ ...RTX, totalBytes: 4 * 2 ** 30 }], true],
  // A card sold as 6 GB reports a little less.
  ['does not recommend', 'beside an NVIDIA GPU with the 6 GB a starter plan needs', [{ ...RTX, totalBytes: 6070 * 2 ** 20 }], false],
  ['does not recommend', 'beside an NVIDIA GPU with more memory of its own', [RTX], false],
])('%s its model to start with on a machine %s', async (_, _machine, devices: GpuDevice[], recommended) => {
  const { lib } = library([], devices)
  await Promise.resolve()
  expect(lib.state().items[0]?.recommended ?? false).toBe(recommended)
})

it('offers a model to download into the model library, pinned to its revision and checked by its SHA-256', async () => {
  const { lib, asked } = library()
  await Promise.resolve()
  const [sd15] = OFFERS
  expect(lib.state().items).toEqual([expect.objectContaining({ id: sd15!.id, kind: 'model', state: 'available', recommended: true })])
  lib.download(sd15!.id)
  await Promise.resolve()
  expect(asked).toEqual([
    expect.objectContaining({
      urls: [`https://huggingface.co/${sd15!.repo}/resolve/${sd15!.revision}/${sd15!.file}`],
      into: 'models',
      sha256: sd15!.sha256,
      model: expect.objectContaining({ kind: 'model', architecture: 'sd1' }),
    }),
  ])
  expect(lib.state().items[0]).toMatchObject({ state: 'downloading' })
})

it('lists a recommended model as installed once the model library has its bytes, wherever they are', () => {
  const { lib } = library([{ path: '/elsewhere/sd15.gguf', copies: [], sha256: OFFERS[0]!.sha256 }])
  expect(lib.state().items[0]).toMatchObject({ state: 'installed' })
})
