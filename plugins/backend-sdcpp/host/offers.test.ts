import { dirname, join } from 'node:path'
import { modelOffers } from '@picreation/kernel/testing'
import { expect, it } from 'vitest'
import type { DownloadInfo, DownloadRequest, GpuDevice, LibraryItem, ModelLibrary, OfferedFile } from '@picreation/plugin-api'
import type { Engines } from './engine.ts'
import { withOffers } from './offers.ts'

const DIR = '/data/models'
const GIB = 2 ** 30
const ENGINE: OfferedFile = {
  urls: ['https://example.com/sd.zip'],
  file: 'engine/sd.zip',
  into: 'data',
  name: 'engine',
  size: 40e6,
  sha256: '',
}
const KLEIN = 'model:flux2-klein-4b'
const QWEN = 'model:qwen-image-edit-2511'

interface Machine {
  devices?: GpuDevice[] | undefined
  /** Whether an engine is installed; none can be where it is null. */
  engine?: boolean | null
  /** How the engine's build stands. */
  build?: Partial<LibraryItem>
  /** Whether the person chose the CPU's build on a machine with a card. */
  slow?: boolean
  /** The cards the build runs on, when not all. */
  cards?: GpuDevice[]
  /** What the plugin says a download brings of the engine. */
  brings?: { build: string; later?: string }
  /** What the plugin found in the model library. */
  has?: string[]
}

/** The plugin's library on a machine, with a queue that keeps what it is asked. */
async function library({ devices, engine = false, build = {}, slow = false, cards, brings, has = [] }: Machine = {}) {
  const asked: DownloadRequest[] = []
  const queue: DownloadInfo[] = []
  const downloads = {
    enqueue: async (request: DownloadRequest) => {
      asked.push(request)
      const at = { id: `d${asked.length}`, owner: 'sdcpp', file: join(DIR, request.file), group: request.group!.id }
      queue.push({ name: request.name, ...at, state: 'running', priority: 0, bytes: 0 })
      return at.id
    },
    list: () => queue,
    onProgress: () => () => {},
    cancel: () => {},
  }
  const models = { dir: DIR, list: () => [], onChange: () => () => {} }
  const host = { dataDir: '/data', log: () => {}, models, downloads }
  const item = { id: 'engine:vulkan', kind: 'engine', name: 'engine', state: 'available', recommended: true, size: ENGINE.size, ...build }
  const engines = {
    state: () => ({ items: [item] }),
    onChange: () => () => {},
    slow: () => slow,
    cards: (all: GpuDevice[]) => cards ?? all,
    brings: () => brings,
    needed: (): OfferedFile | undefined => (engine === null ? undefined : { ...ENGINE, has: () => engine }),
  } as unknown as Engines
  const gpus = Promise.resolve(devices)
  const lib = withOffers(engines, { offers: (list) => modelOffers(host, list) } as ModelLibrary, gpus, {
    has: (name) => has.includes(name),
    onChange: () => () => {},
  })
  await gpus
  return { asked, lib, item: (id: string) => lib.state().items.find((i) => i.id === id) }
}

const card = (gib: number): GpuDevice => ({ index: 0, name: 'RTX 4090', vendor: 'nvidia', driver: '580.95.05', totalBytes: gib * GIB })
const mac = (gib: number): GpuDevice => ({ index: 0, name: 'Apple M4', vendor: 'apple', totalBytes: gib * GIB, unified: true })

it('offers the two generative models for new pictures, not the edit-only one, even when none is the starter', async () => {
  const { lib } = await library({ devices: [card(24)] })
  const makers = lib.state().items.filter((i) => i.capabilities?.includes('text-to-image'))
  expect(makers.map((i) => i.id)).toEqual(['model:sd15-q8', KLEIN])
})

it.each([
  ['model:sd15-q8', 'sd1', 'second-state/stable-diffusion-v1-5-GGUF'],
  [KLEIN, 'flux2', 'leejet/FLUX.2-klein-4B-GGUF'],
  [QWEN, 'qwen-image-edit', 'unsloth/Qwen-Image-Edit-2511-GGUF'],
] as const)('identifies the primary repository and family of %s before download', async (id, family, repo) => {
  const { item } = await library({ devices: id === 'model:sd15-q8' ? [] : [card(8)] })
  expect(item(id)).toMatchObject({ state: 'available', family, repo })
})

it.each<[string, string, GpuDevice[], boolean]>([
  ['recommends', 'without a GPU', [], true],
  ['recommends', 'whose GPU shares the system memory', [mac(24)], true],
  ['recommends', 'with an NVIDIA GPU of less memory than a starter plan needs', [card(4)], true],
  // A card sold as 6 GB reports a little less.
  ['does not recommend', 'with an NVIDIA GPU of the 6 GB a starter plan needs', [card(5.93)], false],
  ['does not recommend', 'with an NVIDIA GPU of more memory', [card(24)], false],
])('%s Stable Diffusion 1.5 to start with on a machine %s', async (_, _machine, devices, recommended) => {
  const { item } = await library({ devices })
  expect(item('model:sd15-q8')?.recommended ?? false).toBe(recommended)
})

it.each<[string, string, Machine, boolean]>([
  ['offers', 'with a card of 6 GB', { devices: [card(5.93)] }, true],
  ['offers', 'with an AMD card of 8 GB', { devices: [{ index: 0, name: 'RX 7600', vendor: 'other', totalBytes: 8 * GIB }] }, true],
  ['offers', 'with an Apple chip and 16 GB', { devices: [mac(16)] }, true],
  ['offers', 'whose driver does not answer', {}, true],
  ['does not offer', 'with a card of 4 GB', { devices: [card(4)] }, false],
  ['does not offer', 'with an Apple chip and 8 GB', { devices: [mac(8)] }, false],
  ['does not offer', 'without a card', { devices: [] }, false],
  ['does not offer', 'whose only card large enough its build does not run on', { devices: [card(4), card(16)], cards: [card(4)] }, false],
  ['does not offer', 'no build of the engine runs on', { devices: [card(24)], engine: null }, false],
])('%s FLUX.2 klein 4B on a machine %s', async (_, _machine, machine, offered) => {
  expect(!!(await library(machine)).item(KLEIN)).toBe(offered)
})

it.each<[string, string, GpuDevice[], boolean]>([
  ['offers', 'with a card of 8 GB', [card(7.996)], true],
  ['does not offer', 'with a card of 6 GB', [card(6)], false],
  ['does not offer', 'with an Apple chip, on which nobody has shown it to run', [mac(64)], false],
])('%s Qwen-Image-Edit-2511 on a machine %s', async (_, _machine, devices, offered) => {
  expect(!!(await library({ devices })).item(QWEN)).toBe(offered)
})

it('downloads Qwen-Image-Edit-2511 with its parts and the engine as one, both LoRAs into one folder', async () => {
  const { lib, item, asked } = await library({ devices: [card(8)] })
  expect(item(QWEN)).toMatchObject({ state: 'available', size: 20_278_621_086 + ENGINE.size, licence: { commercial: true } })
  lib.download(QWEN)
  await expect.poll(() => asked.length).toBe(7)
  const loras = asked.filter((r) => r.model?.kind === 'lora')
  expect(loras).toHaveLength(2)
  expect(new Set(loras.map((r) => dirname(r.file))).size).toBe(1)
})

it.each<[string, Machine, string[], number]>([
  ['with its parts and the engine', {}, ['FLUX.2 klein 4B', 'Qwen3 4B', 'Flux.2 VAE', 'engine'], 5_247_178_964],
  ['without the engine where one is installed', { engine: true }, ['FLUX.2 klein 4B', 'Qwen3 4B', 'Flux.2 VAE'], 5_207_178_964],
  ['without the parts the model library has', { engine: true, has: ['Qwen3 4B', 'Flux.2 VAE'] }, ['FLUX.2 klein 4B'], 2_460_378_560],
])('downloads FLUX.2 klein 4B as one, %s', async (_, machine, names, size) => {
  const { lib, item, asked } = await library({ devices: [card(8)], ...machine })
  expect(item(KLEIN)).toMatchObject({ state: 'available', size, licence: { commercial: true } })
  lib.download(KLEIN)
  await expect.poll(() => asked.map((r) => r.name)).toEqual(names)
  expect(new Set(asked.map((r) => r.group!.id)).size).toBe(1)
})

it.each([KLEIN, QWEN, 'model:sd15-q8'])('fetches the files of %s from a commit, with their size and SHA-256', async (id) => {
  const { lib, asked } = await library({ devices: [card(8)], engine: true })
  lib.download(id)
  await expect.poll(() => asked.at(-1)?.name).toMatch(/VAE|1\.5|Angles/)
  for (const request of asked) {
    expect(request.urls).toEqual([
      expect.stringMatching(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\/[^?#]+\.(gguf|safetensors)$/),
    ])
    expect(request).toMatchObject({ into: 'models', size: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
  }
})

it('says on FLUX.2 klein 4B why the engine it came with could not be installed, once that is all it lacks', async () => {
  const has = ['flux2', 'Qwen3 4B', 'Flux.2 VAE']
  const build = { state: 'failed', problem: '磁盘空间不足' } as const
  expect((await library({ devices: [card(8)], has, build })).item(KLEIN)).toMatchObject(build)
  expect((await library({ devices: [card(8)], build })).item(KLEIN)).toMatchObject({ state: 'available' })
})

it.each<[string, Machine['brings'], string]>([
  [
    'the engine it brings and what that fetches as it starts',
    { build: 'CUDA 12 版引擎', later: '首次启动另下载' },
    '、CUDA 12 版引擎；首次启动另下载',
  ],
  ['the engine it brings', { build: 'Vulkan 版引擎' }, '、Vulkan 版引擎'],
  ['its parts alone where the engine is there', undefined, ''],
])('names in the tip of a model for a card %s', async (_, brings, rest) => {
  const { item } = await library({ devices: [card(8)], ...(brings ? { brings } : { engine: true }) })
  expect([item(KLEIN)?.tip, item(QWEN)?.tip]).toEqual([`包含文本编码器、VAE${rest}`, `包含文本编码器、VAE、LoRA${rest}`])
})

it('says on a model for a card that it runs on the CPU build the person chose', async () => {
  const { item } = await library({ devices: [card(8)], engine: true, slow: true })
  expect(item(KLEIN)?.note).toMatch(/当前使用 CPU 版引擎，生成很慢$/)
  expect(item('model:sd15-q8')?.note).not.toMatch(/很慢/)
})
