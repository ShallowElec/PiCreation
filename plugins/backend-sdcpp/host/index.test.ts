import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { localGpu, localProcesses, type LocalGpu } from '@picreation/kernel/testing'
import type {
  Backend,
  BackendCatalog,
  GenerateRequest,
  JobContext,
  ModelEntry,
  PluginContext,
  ProcessSpec,
  Supervised,
} from '@picreation/plugin-api'
import { gguf } from './fixtures.ts'
import { activate } from './index.ts'

const FAKE_SERVER = fileURLToPath(new URL('../test/fake-server.mjs', import.meta.url))

/** FFmpeg as far as the plugin uses it: it writes its last argument, the output, and notes its arguments beside itself. */
const FAKE_FFMPEG = `#!/usr/bin/env node
const fs = require('node:fs')
fs.appendFileSync(__filename + '.log', JSON.stringify(process.argv.slice(2)) + '\\n')
fs.writeFileSync(process.argv[process.argv.length - 1], 'ffmpeg')
`

const TAG = 'master-2-abc1234'

let root = ''
let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  await rm(root, { recursive: true, force: true })
})

const entry = (path: string, rest: Partial<ModelEntry>): ModelEntry => ({
  id: `path:${path}`,
  path,
  copies: [],
  kind: 'model',
  format: 'safetensors',
  size: 100,
  modified: 1,
  downloaded: false,
  source: {},
  card: { name: path.slice(1) },
  ...rest,
})

const SDXL = entry('/sdxl.safetensors', { architecture: 'sdxl' })
/**
 * A Flux GGUF file as ComfyUI-GGUF writes one, in ComfyUI's folder of diffusion models: the library opens no GGUF file,
 * so the folder is all it knows of it, and its name says nothing either.
 */
const MODELS = mkdtempSync(join(tmpdir(), 'sdcpp-models-'))
afterAll(() => rm(MODELS, { recursive: true, force: true }))
mkdirSync(join(MODELS, 'diffusion_models'))
writeFileSync(
  join(MODELS, 'diffusion_models', 'model-Q8_0.gguf'),
  gguf({ 'general.architecture': 'flux' }, { 'vector_in.in_layer.weight': [3072, 768] }),
)
const FLUX = entry(join(MODELS, 'diffusion_models', 'model-Q8_0.gguf'), { format: 'gguf' })
const CLIP_L = entry('/clip_l.safetensors', { kind: 'text-encoder', architecture: 'clip' })
const T5XXL = entry('/t5xxl_fp16.safetensors', { kind: 'text-encoder', architecture: 't5' })
const AE = entry('/ae.safetensors', { kind: 'vae' })
const WAN = entry('/wan2.1_t2v_1.3B.safetensors', { kind: 'video', architecture: 'wan' })
const UMT5 = entry('/umt5-xxl.safetensors', { kind: 'text-encoder', architecture: 't5' })
const WAN_VAE = entry('/wan_2.1_vae.safetensors', { kind: 'vae' })

interface Setup {
  backend: Backend
  work: string
  gpu: LocalGpu
  /** The sd-servers the plugin supervises and has not let go of, with their programs. */
  programs: Map<Supervised, string>
  /** Each catalog the backend told, from the one it started with. */
  told: BackendCatalog[]
}

/** The backend with the fake sd-server installed as build `build` and in use, and `library` as the model library. */
async function setUp(build: string, library: ModelEntry[], fake: object = {}): Promise<Setup> {
  root = await mkdtemp(join(tmpdir(), 'sdcpp-backend-'))
  for (const b of ['cpu', 'vulkan']) {
    const dir = join(root, 'engine', `${TAG}-${b}`)
    await mkdir(dir, { recursive: true })
    await copyFile(FAKE_SERVER, join(dir, 'sd-server'))
    await chmod(join(dir, 'sd-server'), 0o755)
  }
  await writeFile(join(root, 'engine', 'engine.json'), JSON.stringify({ active: `${TAG}-${build}` }))
  const work = join(root, 'work')
  await mkdir(work)
  await writeFile(join(work, 'fake.json'), JSON.stringify(fake))
  await writeFile(join(root, 'ffmpeg'), FAKE_FFMPEG)
  await chmod(join(root, 'ffmpeg'), 0o755)
  const processes = localProcesses(() => {})
  close = () => processes.close()
  const gpu = localGpu()
  const programs = new Map<Supervised, string>()
  let registered: Backend | null = null
  activate({
    dataDir: root,
    log: () => {},
    backends: { register: (b: Backend) => (registered = b) },
    gpu,
    models: { list: () => library, onChange: () => () => {} },
    components: { need: async (id: string) => (id === 'ffmpeg' ? join(root, 'ffmpeg') : Promise.reject(new Error(id))) },
    downloads: { list: () => [], onProgress: () => () => {} },
    process: {
      run: processes.run,
      supervise: (spec: ProcessSpec) => {
        const program = processes.supervise(spec)
        programs.set(program, spec.command)
        return {
          ...program,
          dispose: async () => {
            programs.delete(program)
            await program.dispose()
          },
        }
      },
    },
  } as unknown as PluginContext)
  const backend = registered! as Backend
  const told = [backend.catalog()]
  backend.onCatalog(() => told.push(backend.catalog()))
  await new Promise<void>((resolve) => {
    const check = () => backend.catalog().engine && resolve()
    backend.onCatalog(check)
    check()
  })
  return { backend, work, gpu, programs, told }
}

const request = (rest: Partial<GenerateRequest>): GenerateRequest => ({
  kind: 'image',
  prompt: 'a cat',
  negative: '',
  model: SDXL.path,
  tier: 'standard',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'automatic',
  steps: 2,
  cfg: 7,
  shift: 0,
  seed: 5,
  width: 64,
  height: 48,
  dir: root,
  ...rest,
})

const job = (rest: Partial<JobContext> = {}): JobContext => ({
  signal: new AbortController().signal,
  credentials: {},
  progress: () => {},
  submitted: () => {},
  ...rest,
})

const lines = async (file: string) =>
  (await readFile(file, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown)

it('tells the start of its engine as what it is busy with, not as a problem, so the app shows it starting', async () => {
  const { told } = await setUp('cpu', [SDXL])
  const starting = told
    .filter((c) => c.busy === '正在启动引擎' || c.problem === '正在启动引擎')
    .map((c) => `${c.ready} ${c.problem ?? '-'} ${c.busy ?? '-'}`)
  expect([...new Set(starting)]).toEqual(['false - 正在启动引擎'])
})

it('leaves one sd-server running, of the build chosen last, when the build is changed twice in a row', async () => {
  const { backend, programs } = await setUp('cpu', [])
  const library = backend.library!
  await Promise.all([library.use!('engine:vulkan'), library.use!('engine:cpu')])

  expect([...programs.values()]).toEqual([join(root, 'engine', `${TAG}-cpu`, 'sd-server')])
  expect(backend.catalog()).toMatchObject({ engine: { version: TAG } })
})

it('declares the video capability, while each image model keeps only image capabilities', async () => {
  const { backend } = await setUp('cpu', [SDXL, WAN, UMT5, WAN_VAE])

  expect(backend.catalog().capabilities).toContain('text-to-video')
  expect(backend.catalog().models.find((model) => model.id === SDXL.path)?.capabilities).toEqual([
    'text-to-image',
    'image-to-image',
    'inpaint',
  ])
  expect(backend.catalog().models.find((model) => model.id === WAN.path)?.capabilities).toEqual(['text-to-video'])
})

describe('runs', () => {
  it.each<[string, ModelEntry[], string[]]>([
    ['an SDXL checkpoint', [SDXL], ['--model', SDXL.path]],
    [
      'a Flux GGUF that only its header names, with its parts',
      [FLUX, CLIP_L, T5XXL, AE],
      ['--diffusion-model', FLUX.path, '--clip_l', CLIP_L.path, '--t5xxl', T5XXL.path, '--vae', AE.path],
    ],
  ])('makes a picture with %s, starting sd-server with its files', async (_, library, args) => {
    const { backend, work } = await setUp('cpu', library)
    const made = await backend.generate(request({ model: library[0]!.path }), job())

    expect(made).toMatchObject({ seed: 5, outputs: [{ kind: 'image', mime: 'image/png', width: 64, height: 48 }] })
    await access(made.outputs[0]!.file)
    expect(JSON.parse(await readFile(join(work, 'args.json'), 'utf8')).slice(-args.length)).toEqual(args)
  })

  it.each([
    ['WebM, keeping it', 'webm', false],
    ['AVI, encoding it with FFmpeg', 'avi', true],
  ])('makes a Wan video from what sd-server encodes as %s, with a poster', async (_, format, encoded) => {
    const { backend, work } = await setUp('cpu', [WAN, UMT5, WAN_VAE], { videoFormats: [format] })
    const made = await backend.generate(request({ kind: 'video', model: WAN.path, width: 832, height: 480, duration: 5, fps: 16 }), job())

    expect(made.outputs).toEqual([
      {
        kind: 'video',
        file: join(root, 'video.webm'),
        mime: 'video/webm',
        width: 832,
        height: 480,
        duration: 81 / 16,
        fps: 16,
        poster: join(root, 'poster.png'),
      },
    ])
    await access(join(root, 'poster.png'))
    const ffmpeg = (await lines(join(root, 'ffmpeg.log'))) as string[][]
    expect(ffmpeg.some((args) => args.includes('libvpx-vp9'))).toBe(encoded)
    expect(await lines(join(work, 'requests.jsonl'))).toContainEqual(
      expect.objectContaining({ url: '/sdcpp/v1/vid_gen', body: expect.objectContaining({ video_frames: 81, output_format: format }) }),
    )
  })

  it('cancels the job on sd-server when the run is called off, and rejects with why', async () => {
    const { backend, work } = await setUp('cpu', [SDXL])
    const abort = new AbortController()
    const reason = new Error('called off')
    const run = backend.generate(
      request({ prompt: 'wait' }),
      job({ signal: abort.signal, progress: (p) => p.phase === '生成中' && abort.abort(reason) }),
    )

    await expect(run).rejects.toBe(reason)
    expect(await lines(join(work, 'requests.jsonl'))).toContainEqual(
      expect.objectContaining({ method: 'POST', url: '/sdcpp/v1/jobs/job_1/cancel' }),
    )
  })

  it('looks at a cancelled job only every poll until sd-server stops it, reporting no more progress', async () => {
    // Longer than sd-server takes to answer, shorter than a poll: one look while the job still runs, one once it stopped.
    const { backend, work } = await setUp('cpu', [SDXL], { cancelMs: 300 })
    const abort = new AbortController()
    let reported = 0
    const progress = (p: { phase?: string }) =>
      abort.signal.aborted ? reported++ : p.phase === '生成中' && abort.abort(new Error('called off'))
    await expect(backend.generate(request({ prompt: 'wait' }), job({ signal: abort.signal, progress }))).rejects.toThrow('called off')

    const requests = (await lines(join(work, 'requests.jsonl'))) as { method: string; url: string }[]
    const looks = requests.slice(requests.findIndex((r) => r.url.endsWith('/cancel'))).filter((r) => r.method === 'GET')
    expect(looks.length).toBeLessThanOrEqual(2)
    expect(reported).toBe(0)
  })

  it('refuses a model whose parts are missing, naming them', async () => {
    const { backend } = await setUp('cpu', [FLUX, CLIP_L])
    await expect(backend.check!(request({ model: FLUX.path }), {})).resolves.toEqual({
      ok: false,
      reason: expect.stringContaining('缺少 T5-XXL、Flux VAE'),
    })
    await expect(backend.generate(request({ model: FLUX.path }), job())).rejects.toThrow('缺少 T5-XXL、Flux VAE')
  })

  it.each<[string, Partial<GenerateRequest>, string]>([
    ['a LoRA', { loras: [{ id: '/lora.safetensors', strength: 1 }] }, '暂不支持 LoRA'],
    ['a non-default VAE', { vae: '/vae.safetensors' }, '只能使用模型自带的 VAE'],
    [
      'a control image',
      { control: { adapter: 'canny', kind: 'image', path: '/control.png', strength: 1, start: 0, end: 1 } },
      '暂不支持控制图',
    ],
    ['a reference picture', { references: ['/reference.png'] }, '暂不支持参考图'],
  ])('refuses %s instead of silently dropping it from an sd.cpp request', async (_, rest, why) => {
    const { backend } = await setUp('cpu', [SDXL])
    await expect(backend.check!(request(rest), {})).resolves.toMatchObject({ ok: false, reason: expect.stringContaining(why) })
  })

  it.each([
    ['an image-to-video task', { task: 'image-to-video' }, '只支持文生视频'],
    ['a first frame', { firstFrame: '/first.png' }, '不支持首帧或尾帧'],
  ] as const)('refuses Wan %s that its request cannot represent', async (_, rest, why) => {
    const { backend } = await setUp('cpu', [WAN, UMT5, WAN_VAE])
    await expect(backend.check!(request({ kind: 'video', model: WAN.path, ...rest }), {})).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining(why),
    })
  })

  it('keeps an sd.cpp out-of-memory error actionable without exposing its path', async () => {
    const { backend } = await setUp('cpu', [SDXL])
    const failed = await backend.generate(request({ prompt: 'out of memory' }), job()).catch((error: unknown) => error)

    expect(failed).toMatchObject({ code: 'out_of_memory', fixes: [], message: expect.stringContaining('显存不足') })
    expect((failed as Error).message).not.toContain('/private/models/secret.safetensors')
  })

  it('stops sd-server when another runtime needs the GPU, and starts it again at the next run', async () => {
    const { backend, gpu, programs } = await setUp('vulkan', [SDXL])
    await backend.generate(request({}), job())
    expect(gpu.reported()).toBe(SDXL.size)

    await gpu.free()
    expect(gpu.reported()).toBe(0)
    expect([...programs.keys()].map((p) => p.state())).toEqual(['idle'])

    await backend.generate(request({}), job())
    expect([...programs.keys()].map((p) => p.state())).toEqual(['ready'])
  })
})
