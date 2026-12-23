import { join } from 'node:path'
import { modelOffers } from '@picreation/kernel/testing'
import { expect, it } from 'vitest'
import type { DownloadInfo, DownloadRequest, GpuDevice, Library, ModelLibrary, PluginContext } from '@picreation/plugin-api'
import { withOffers } from './offers.ts'

const DIR = '/data/models'

/** The plugin's library over no engine builds, on a machine with `devices` and a queue that keeps what it is asked. */
function library(devices: GpuDevice[] = []) {
  const asked: DownloadRequest[] = []
  const queue: DownloadInfo[] = []
  const models = { dir: DIR, list: () => [], onChange: () => () => {} }
  const downloads = {
    enqueue: async (request: DownloadRequest) => {
      asked.push(request)
      queue.push({
        ...request,
        id: 'd1',
        owner: 'sdcpp',
        file: join(DIR, request.file),
        group: request.group!.id,
        state: 'running',
        priority: 0,
        bytes: 0,
      })
      return 'd1'
    },
    list: () => queue,
    onProgress: () => () => {},
    cancel: () => {},
  }
  const context = {
    log: () => {},
    gpu: { devices: () => Promise.resolve(devices) },
    models: {
      offers: (list: Parameters<ModelLibrary['offers']>[0]) => modelOffers({ dataDir: '/data', log: () => {}, models, downloads }, list),
    },
  } as unknown as PluginContext
  const engines = { state: () => ({ items: [] }), onChange: () => () => {} } as unknown as Library
  return { lib: withOffers(engines, context), asked }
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
  const { lib } = library(devices)
  await Promise.resolve()
  expect(lib.state().items[0]?.recommended ?? false).toBe(recommended)
})

it('downloads Stable Diffusion 1.5 into the model library as the family it is, which its file does not say there', async () => {
  const { lib, asked } = library()
  lib.download('model:sd15-q8')
  expect(asked).toEqual([
    expect.objectContaining({
      urls: [expect.stringMatching(/^https:\/\/huggingface\.co\/second-state\/.+\/resolve\/[0-9a-f]{40}\/.+-Q8_0\.gguf$/)],
      into: 'models',
      model: expect.objectContaining({ kind: 'model', architecture: 'sd1' }),
    }),
  ])
  expect(lib.state().items[0]).toMatchObject({ state: 'downloading' })
})
