import { mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localProcesses, modelOffers } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext, ProcessService } from '@picreation/plugin-api'
import { expect, it, onTestFinished } from 'vitest'
import { activate } from './index.ts'

const fixtures = process.env['PICREATION_LAYERD_FIXTURES']
const python = process.env['PICREATION_LAYERD_PYTHON']

function entries(root: string): ModelEntry[] {
  const common = { copies: [], modified: 1, downloaded: false, source: {}, kind: 'other' as const }
  return [
    {
      ...common,
      id: 'matte',
      path: join(root, 'model.safetensors'),
      format: 'safetensors',
      card: { name: 'LayerD' },
      size: 884878824,
      sha256: '28f8acba2736067bf2eb8152f2d3ce75a388dd4e4e57f068b30760a8fe1c44d0',
    },
    {
      ...common,
      id: 'lama',
      path: root,
      format: 'folder',
      card: { name: 'LaMa' },
      size: 208044816,
      sha256: '69406b9778db2bffbd06c439131bd7e76a9f99539d3ef8920a4944ac3fb4b618',
    },
  ]
}

async function setup(library: ModelEntry[], run?: ProcessService['run']) {
  const dir = await mkdtemp(join(tmpdir(), 'layerd-test-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  let backend!: Backend
  const changes = new Set<() => void>()
  const models = {
    dir,
    list: () => library,
    onChange: (listener: () => void) => {
      changes.add(listener)
      return () => changes.delete(listener)
    },
  }
  const downloads = { list: () => [], onProgress: () => () => {}, cancel: () => {}, enqueue: () => Promise.reject(new Error('offline')) }
  const context: Partial<PluginContext> = {
    backends: {
      register: (b) => {
        backend = b
      },
    },
    models: {
      ...models,
      find: () => [],
      classify: () => {},
      register: async () => {},
      header: async () => null,
      offers: (list) => modelOffers({ models, downloads, dataDir: dir, log: () => {} }, list),
    },
    python: {
      ready: async () => python ?? 'not-installed',
      onChange: () => () => {},
      install: async () => {},
      derive: async () => ({ added: [] }),
    },
    process: run ? { ...processes, run } : processes,
  }
  activate(context as PluginContext)
  await new Promise<void>((resolve) => {
    const off = backend.onCatalog(() => {
      off()
      resolve()
    })
  })
  const input = join(dir, 'design.png')
  const request: GenerateRequest = {
    model: 'layerd',
    kind: 'image',
    prompt: '',
    negative: '',
    tier: '',
    vae: '',
    loras: [],
    sampler: '',
    scheduler: '',
    steps: 1,
    cfg: 0,
    shift: 0,
    seed: null,
    width: 391,
    height: 317,
    media: [input],
    dir,
    creation: { studio: { kind: 'layerd', layers: 3 } },
  }
  return { backend, request, input, processes, update: () => changes.forEach((f) => f()) }
}

const job = (signal: AbortSignal): JobContext => ({ signal, credentials: {}, submitted: () => {}, progress: () => {} })

it('shares an imported LaMa but does not substitute generic BiRefNet for the LayerD fine-tune', async () => {
  const library = entries(tmpdir())
  const matte = library[0]!
  library[0] = { ...matte, architecture: 'birefnet', sha256: '0'.repeat(64) }
  const { backend, update } = await setup(library)
  expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining('LayerD BiRefNet') })
  expect(backend.library!.state().items[0]).toMatchObject({ state: 'available', size: matte.size })
  library[0] = matte
  const changed = new Promise<void>((resolve) => backend.onCatalog(resolve))
  update()
  await changed
  expect(backend.catalog()).toMatchObject({
    ready: true,
    local: true,
    models: [{ processorOnly: true, creative: { studio: { kind: 'layerd' } } }],
  })
  expect(backend.library!.state().items[0]).toMatchObject({ state: 'installed' })
  library.pop()
  update()
  expect(backend.catalog().problem).toContain('LaMa')
})

it('permits placeholder plans, not missing files, other jobs, extra inputs, or an unbounded layer stack', async () => {
  const { backend, request } = await setup(entries(tmpdir()))
  const plan = { ...request, planning: true as const }
  expect(await backend.check!(plan, {})).toEqual({ ok: true })
  for (const invalid of [
    request,
    { ...plan, task: 'erase' },
    { ...plan, media: [] },
    { ...plan, references: ['extra'] },
    { ...plan, media: ['a', 'b'] },
    { ...plan, creation: undefined },
    { ...plan, width: 4097, height: 4096 },
    { ...plan, width: 1, height: 8193 },
  ]) {
    expect((await backend.check!(invalid, {})).ok).toBe(false)
  }
  for (const layers of [1, 2.5, 13]) {
    const creation = { studio: { kind: 'layerd' as const, layers } }
    expect((await backend.check!({ ...plan, creation }, {})).ok).toBe(false)
  }
  const big = { ...plan, width: 4096, height: 4096 }
  expect((await backend.check!({ ...big, width: 8192, height: 2048 }, {})).ok).toBe(true)
  expect((await backend.check!({ ...big, creation: { studio: { kind: 'layerd', layers: 12 } } }, {})).ok).toBe(true)
})

it('rejects oversized inputs and removes a stack whose encoded layer would not open in the editor', async ({ signal }) => {
  const limit = 64 * 1024 ** 2
  const { backend, request, input } = await setup(entries(tmpdir()), async ({ args, onLine }) => {
    const file = (name: string) => join(args[3]!, name)
    for (const name of ['composite.png', 'background.png', '1.png']) await writeFile(file(name), 'encoded')
    await truncate(file('1.png'), limit + 1)
    onLine?.('stdout', 'done 2 391 317')
    return { code: 0, tail: [] }
  })
  await writeFile(input, 'input')
  await truncate(input, limit + 1)
  expect((await backend.check!(request, {})).reason).toContain('64 MiB')
  await truncate(input, limit)
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  await expect(backend.generate(request, job(signal))).rejects.toThrow('64 MiB')
  expect(await readdir(request.dir)).toEqual(['design.png'])
})

it('discards partial layers on cancellation without touching the source', async () => {
  const controller = new AbortController()
  const { backend, request, input } = await setup(entries(tmpdir()), async ({ args, signal }) => {
    await writeFile(join(args[3]!, '1.png'), 'interrupted')
    controller.abort(new Error('cancelled'))
    throw signal?.reason
  })
  await writeFile(input, 'input')
  await expect(backend.generate(request, job(controller.signal))).rejects.toThrow('cancelled')
  expect(await readdir(request.dir)).toEqual(['design.png'])
})

it('preserves the worker diagnostic and reports a changed model instead of partial results', async ({ signal }) => {
  const { backend, request, input } = await setup(entries(tmpdir()), async () => ({ code: 4, tail: ['LaMa: incorrect SHA-256'] }))
  await writeFile(input, 'input')
  await expect(backend.generate(request, job(signal))).rejects.toMatchObject({
    message: expect.stringContaining('模型校验失败'),
    said: 'LaMa: incorrect SHA-256',
  })
  expect(await readdir(request.dir)).toEqual(['design.png'])
})

// Opt in with the locked environment's Python and a folder with model.safetensors and lama_fp32.onnx. Never downloads.
it.skipIf(!fixtures || !python)(
  'decomposes a transparent poster on CPU, with the exact editable PNG stack as its preview',
  { timeout: 120_000 },
  async ({ signal }) => {
    const { backend, request, input, processes } = await setup(entries(resolve(fixtures!)))
    const script = fileURLToPath(new URL('../python/test/design.py', import.meta.url))
    const fixture = async (...files: string[]) => {
      const result = await processes.run({ name: 'LayerD test', command: python!, args: ['-IB', script, input, ...files], signal })
      expect(result.code, result.tail.join('\n')).toBe(0)
    }
    await fixture()
    expect(await backend.check!(request, {})).toEqual({ ok: true })
    const phases: string[] = []
    const { outputs } = await backend.generate(request, { ...job(signal), progress: (p) => phases.push(p.phase ?? '') })
    expect(phases).toContain('补绘第 1 层下方')
    expect(outputs.length).toBeGreaterThanOrEqual(3)
    expect(outputs.length).toBeLessThanOrEqual(4)
    for (const output of outputs) {
      expect(output).toMatchObject({ kind: 'image', mime: 'image/png', width: 391, height: 317 })
      expect(dirname(dirname(output.file))).toBe(request.dir)
    }
    await fixture(...outputs.map((o) => o.file))
  },
)
