import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localProcesses, modelOffers } from '@picreation/kernel/testing'
import type { Backend, DownloadRequest, GenerateRequest, JobContext, ModelEntry, PluginContext } from '@picreation/plugin-api'
import { expect, it, onTestFinished } from 'vitest'
import { activate } from './index.ts'

const runtime = process.env['PICREATION_LIPSYNC_PYTHON']
const weights = process.env['PICREATION_LIPSYNC_FIXTURES']
const ffmpeg = process.env['PICREATION_LIPSYNC_FFMPEG'] ?? 'ffmpeg'
const python = runtime ?? (process.platform === 'win32' ? 'python' : 'python3')
const job = (signal: AbortSignal): JobContext => ({ signal, credentials: {}, submitted: () => {}, progress: () => {} })

function imported(dir: string): ModelEntry[] {
  const file = (name: string, size: number, sha256: string): ModelEntry => ({
    id: `sha256:${sha256}`,
    path: join(dir, name),
    copies: [],
    kind: 'other',
    format: name.endsWith('pth') ? 'ckpt' : 'safetensors',
    modified: 1,
    downloaded: false,
    source: {},
    card: { name },
    size,
    sha256,
  })
  return [
    file('unet.pth', 3400074924, '7ebf6c98c181e20838e4c0054e96e944ac60d5d692cc01db42839fe11b787007'),
    file('diffusion_pytorch_model.safetensors', 334643276, 'a1d993488569e928462932c8c38a0760b874d166399b14414135bd9c42df5815'),
    file('model.safetensors', 151061672, '7ebd0e69e78190ffe1438491fa05cc1f5c1aa3a4c4db3bc1723adbb551ea2395'),
  ]
}

async function setup(root?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'lipsync-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const process = localProcesses(() => {})
  onTestFinished(() => process.close())
  const library = imported(root ?? dir)
  const queued: DownloadRequest[] = []
  const models = { dir, list: () => library, onChange: () => () => {} }
  const downloads = {
    list: () => [],
    onProgress: () => () => {},
    cancel: () => {},
    enqueue: async (request: DownloadRequest) => String(queued.push(request)),
  }
  let backend!: Backend
  const context: Partial<PluginContext> = {
    process,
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
    python: { ready: async () => python, onChange: () => () => {}, install: async () => {}, derive: async () => ({ added: [] }) },
    components: { need: async () => ffmpeg, env: async () => ({}), provide: () => {} },
    gpu: {
      devices: async () => [],
      acquire: async () => {
        throw new Error('CPU only')
      },
      onReclaim: () => () => {},
      holding: () => {},
    },
  }
  activate(context as PluginContext)
  await new Promise<void>((resolve) => {
    const off = backend.onCatalog(() => {
      off()
      resolve()
    })
  })
  const spec = { kind: 'lip' as const, face: [0, 0, 0.5, 1] as [number, number, number, number], offset: 0.08 }
  const request: GenerateRequest = {
    model: backend.catalog().models[0]!.id,
    kind: 'video',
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
    width: 128,
    height: 80,
    duration: 0.32,
    fps: 25,
    media: [join(dir, 'source.webm'), join(dir, 'dub.wav')],
    dir,
    creation: { studio: spec },
  }
  const fixture = async (script: string, ...args: string[]) => {
    const path = fileURLToPath(new URL(`../python/test/${script}.py`, import.meta.url))
    const result = await process.run({ name: 'MuseTalk test', command: python, args: ['-IB', path, ffmpeg, dir, ...args] })
    expect(result.code, result.tail.join('\n')).toBe(0)
  }
  return { backend, library, queued, request, spec, fixture }
}

it('never offers the HDTF-trained checkpoint and rejects a different U-Net even with the right file name', async () => {
  const { backend, library, queued } = await setup()
  expect(backend.catalog()).toMatchObject({
    local: true,
    ready: true,
    models: [{ creative: { studio: { kind: 'lip', audio: true, video: true } } }],
  })
  library[0]!.sha256 = '0'.repeat(64)
  expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringMatching(/musetalkV15\/unet.pth.*HDTF/) })
  library.length = 0
  const items = backend.library!.state().items
  expect(items).toMatchObject([{ name: 'MuseTalk 辅助模型', size: 485704948 }])
  backend.library!.download(items[0]!.id)
  await Promise.resolve()
  expect(queued.map((r) => r.urls[0])).toEqual([
    'https://huggingface.co/stabilityai/sd-vae-ft-mse/resolve/31f26fdeee1355a5c34592e401dd41e45d25a493/diffusion_pytorch_model.safetensors',
    'https://huggingface.co/openai/whisper-tiny/resolve/169d4a4341b33bc18d8881c4b69c2e104e1cc0af/model.safetensors',
  ])
  expect(queued.map((r) => r.sha256)).toEqual(
    imported(tmpdir())
      .slice(1)
      .map((m) => m.sha256),
  )
})

it('allows a plan with an exact 64px face, but never executes placeholders or an invalid crop, offset or timebase', async ({ signal }) => {
  const { backend, request, spec } = await setup()
  const plan = { ...request, planning: true as const }
  expect(await backend.check!(plan, {})).toEqual({ ok: true })
  await expect(backend.generate(plan, job(signal))).rejects.toThrow('占位')
  expect((await backend.check!(request, {})).ok).toBe(false)
  const change = (values: Partial<typeof spec>) => ({ ...plan, creation: { studio: { ...spec, ...values } } })
  for (const invalid of [
    { ...plan, kind: 'image' as const },
    { ...plan, media: ['one'] },
    { ...plan, references: ['three'] },
    { ...plan, fps: 61 },
    { ...plan, duration: 61 },
    { ...plan, width: 0 },
    { ...plan, task: 'erase' },
    change({ face: [0, 0, 0.49, 1] }),
    change({ face: [0, 0, 1, 0.79] }),
    change({ face: [0, -0.1, 1, 1] }),
    change({ face: [0, 0, Number.NaN, 1] }),
    change({ offset: -10.001 }),
    change({ offset: 0.281 }),
  ])
    expect((await backend.check!(invalid, {})).ok).toBe(false)
})

it('checks actual sample coverage before loading weights and rejects a replaced local checkpoint without leaking paths', async ({
  signal,
}) => {
  const { backend, request, spec, fixture, library } = await setup()
  await fixture('clip')
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  spec.offset = -0.12
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  spec.offset = -0.121
  expect((await backend.check!(request, {})).reason).toContain('一帧')
  spec.offset = 0
  await writeFile(library[0]!.path, 'replaced after library scan')
  const before = await readdir(request.dir)
  await expect(backend.generate(request, job(signal))).rejects.toMatchObject({ message: expect.stringMatching(/MuseTalk.*校验/) })
  expect(await readdir(request.dir)).toEqual(before)
  await writeFile(request.media![1]!, '#EXTM3U\nhttps://invalid/track')
  const failed = await backend.check!(request, {})
  expect(failed.reason).toContain('配音')
  expect(failed.reason).not.toContain(request.dir)
})

it.skipIf(!runtime)('renders a small CPU MuseTalk graph to a clip that can be dubbed again', { timeout: 45_000 }, async () => {
  const { backend, request, fixture } = await setup()
  await fixture('clip')
  await fixture('inference')
  const media = [join(request.dir, 'dub.webm'), request.media![1]!]
  expect(await backend.check!({ ...request, media }, {})).toEqual({ ok: true })
})

// Opt in with the managed Python and the three original files named in imported(). No model downloads.
it.skipIf(!runtime || !weights)('dubs a selected face with the verified MuseTalk 1.5 release', { timeout: 180_000 }, async ({ signal }) => {
  const { backend, request, fixture } = await setup(resolve(weights!))
  await fixture('clip')
  const { outputs } = await backend.generate(request, job(signal))
  expect(outputs).toMatchObject([{ kind: 'video', mime: 'video/webm', width: 128, height: 80, fps: 25, duration: 0.32 }])
  await fixture('clip', outputs[0]!.file)
})
