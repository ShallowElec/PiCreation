import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { access, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  engineService,
  gguf,
  localGpu,
  localProcesses,
  modelOffers,
  readHeader,
  safetensors,
  type LocalGpu,
} from '@picreation/kernel/testing'
import type {
  Backend,
  BackendCatalog,
  GenerateRequest,
  GpuDevice,
  JobContext,
  ModelEntry,
  PluginContext,
  ProcessSpec,
  Supervised,
} from '@picreation/plugin-api'
import { activate } from './index.ts'
import { GIB } from './memory.ts'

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
/** Why a shared library cannot be had; the machine has each of them when undefined. */
let missing: string | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  missing = undefined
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
  // Not the path: the random letters of its folder may spell a part's name.
  card: { name: basename(path) },
  ...rest,
})

const MODELS = mkdtempSync(join(tmpdir(), 'sdcpp-models-'))
afterAll(() => rm(MODELS, { recursive: true, force: true }))
mkdirSync(join(MODELS, 'diffusion_models'))
const file = (name: string, bytes: Buffer) => {
  writeFileSync(join(MODELS, name), bytes)
  return join(MODELS, name)
}
const SDXL = entry(file('sdxl.safetensors', safetensors({ 'conditioner.embedders.0.x': [1] })), { architecture: 'sdxl' })
/**
 * A Flux GGUF file as ComfyUI-GGUF writes one, in ComfyUI's folder of diffusion models: the folder is all the library
 * knows of a GGUF file, and its name says nothing either.
 */
const FLUX = entry(
  file(join('diffusion_models', 'model-Q8_0.gguf'), gguf({ 'general.architecture': 'flux' }, { 'vector_in.in_layer.weight': [3072, 768] })),
  { format: 'gguf' },
)
/** A part its header does not tell, so its family and its name do. */
const named = (name: string, rest: Partial<ModelEntry>) => entry(file(name, safetensors({})), rest)
const CLIP_L = named('clip_l.safetensors', { kind: 'text-encoder', architecture: 'clip' })
const T5XXL = named('t5xxl_fp16.safetensors', { kind: 'text-encoder', architecture: 't5' })
const AE = named('ae.safetensors', { kind: 'vae' })
/** FLUX.2 klein 4B and its parts with the headers and sizes of the files the app offers. */
const KLEIN = entry(
  file('klein.gguf', gguf({}, { 'double_stream_modulation_img.lin.weight': [18432, 3072], 'txt_in.weight': [3072, 7680] })),
  { format: 'gguf', size: 2_460_378_560 },
)
const QWEN3 = entry(file('qwen3.gguf', gguf({ 'general.architecture': 'qwen3' }, { 'token_embd.weight': [151936, 2560] })), {
  kind: 'text-encoder',
  format: 'gguf',
  size: 2_497_281_312,
})
const FLUX2_VAE = entry(file('flux2.safetensors', safetensors({ 'bn.running_mean': [128], 'encoder.conv_in.weight': [128, 3, 3, 3] })), {
  kind: 'vae',
  size: 249_519_092,
})
const KLEIN_PARTS = [KLEIN, QWEN3, FLUX2_VAE]
/** Qwen-Image-Edit-2511 and its parts, with the LoRA at `lightning` beside the other or elsewhere. */
const qwen = (lightning = 'qwen-image-edit-2511-lightning-4steps.safetensors') => {
  mkdirSync(dirname(join(MODELS, lightning)), { recursive: true })
  const part = (name: string, bytes: Buffer, rest: Partial<ModelEntry>) => entry(file(name, bytes), { size: 1, ...rest })
  const clip = { kind: 'text-encoder', format: 'gguf' } as const
  return [
    part('qwen.gguf', gguf({ 'general.architecture': 'qwen_image' }, { __index_timestep_zero__: [0] }), { format: 'gguf' }),
    part('qwen-vl.gguf', gguf({ 'general.architecture': 'qwen2vl' }, { 'token_embd.weight': [152064, 3584] }), clip),
    part('mmproj.gguf', gguf({ 'general.architecture': 'clip' }, { 'mm.2.weight': [3584, 5120], 'v.blk.0.ffn_gate.weight': [1] }), clip),
    part('qwen_image_vae.safetensors', safetensors({ 'decoder.conv1.weight': [384, 16, 3, 3, 3] }), { kind: 'vae' }),
    part(lightning, Buffer.from('lightning'), { kind: 'lora' }),
    part('qwen-image-edit-2511-multiple-angles.safetensors', Buffer.from('angles'), { kind: 'lora' }),
  ]
}
/** An NVIDIA card of 8 GB, of which `used` GB are in use; a driver that does not say when left out. */
const card = (used?: number): GpuDevice => ({
  index: 0,
  name: 'RTX 4060',
  vendor: 'nvidia',
  totalBytes: 8 * GIB,
  ...(used === undefined ? {} : { usedBytes: used * GIB }),
})
const WAN = named('wan2.1_t2v_1.3B.safetensors', { kind: 'video', architecture: 'wan' })
const UMT5 = named('umt5-xxl.safetensors', { kind: 'text-encoder', architecture: 't5' })
const WAN_VAE = named('wan_2.1_vae.safetensors', { kind: 'vae' })

interface Setup {
  backend: Backend
  work: string
  gpu: LocalGpu
  /** The sd-servers the plugin supervises and has not let go of, with their programs. */
  programs: Map<Supervised, string>
  /** Each catalog the backend told, from the one it started with. */
  told: BackendCatalog[]
}

/**
 * The backend once its engine has started or failed to: the fake sd-server installed as build `build` and in use, for the
 * first time after build `before` when given, with `library` as the model library, and `devices`.
 */
async function setUp(build: string, library: ModelEntry[], fake: object = {}, devices: GpuDevice[] = [], before?: string): Promise<Setup> {
  root = await mkdtemp(join(tmpdir(), 'sdcpp-backend-'))
  for (const b of new Set(['cpu', 'vulkan', build])) {
    const dir = join(root, 'engine', `${TAG}-${b}`)
    await mkdir(dir, { recursive: true })
    await copyFile(FAKE_SERVER, join(dir, 'sd-server'))
    await chmod(join(dir, 'sd-server'), 0o755)
  }
  await writeFile(
    join(root, 'engine', 'engine.json'),
    JSON.stringify({ active: `${TAG}-${build}`, ...(before ? { before: `${TAG}-${before}` } : {}) }),
  )
  await mkdir(join(root, 'work'))
  await writeFile(join(root, 'work', 'fake.json'), JSON.stringify(fake))
  await writeFile(join(root, 'ffmpeg'), FAKE_FFMPEG)
  await chmod(join(root, 'ffmpeg'), 0o755)
  return open(library, devices)
}

/** `setUp` on the folder it made, as when the app opens again. */
async function open(library: ModelEntry[] = [], devices: GpuDevice[] = []): Promise<Setup> {
  const work = join(root, 'work')
  await close?.()
  const processes = localProcesses(() => {})
  close = () => processes.close()
  const gpu = localGpu(devices)
  const programs = new Map<Supervised, string>()
  const downloads = { list: () => [], onProgress: () => () => {} } as unknown as PluginContext['downloads']
  let registered: Backend | null = null
  const context: PluginContext = {
    dataDir: root,
    log: () => {},
    backends: { register: (b: Backend) => (registered = b) },
    gpu,
    models: {
      dir: root,
      list: () => library,
      familyName: () => undefined,
      header: readHeader,
      onChange: () => () => {},
      offers: (list: Parameters<PluginContext['models']['offers']>[0]) => modelOffers(context, list),
    },
    components: { need: async (id: string) => (missing === undefined ? join(root, id) : Promise.reject(new Error(missing))) },
    downloads,
    engines: engineService({ dataDir: root, downloads }),
    process: {
      run: processes.run,
      supervise: (spec: ProcessSpec) => {
        // The CUDA libraries a build loads are not on this machine, and the fake server needs none. The one that stalls
        // is not waited for as long as a real one.
        const stalls = spec.command.includes('-vulkan') && readFileSync(join(work, 'fake.json'), 'utf8').includes('stalls')
        const ready = stalls && spec.ready ? { ready: { ...spec.ready, timeoutMs: 1_000 } } : {}
        const program = processes.supervise({ ...spec, components: [], ...ready })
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
  } as unknown as PluginContext
  activate(context)
  const backend = registered! as Backend
  const told = [backend.catalog()]
  backend.onCatalog(() => told.push(backend.catalog()))
  await new Promise<void>((resolve) => {
    const check = () => backend.catalog().busy ?? resolve()
    backend.onCatalog(check)
    check()
  })
  return { backend, work, gpu, programs, told }
}

/** The arguments sd-server was started with last. */
const argsOf = async (work: string) => JSON.parse(await readFile(join(work, 'args.json'), 'utf8')) as string[]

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

it('offers no model whose file has become something else, and one whose file cannot be read for now', async () => {
  const page = entry(file('page.safetensors', Buffer.from('<!doctype html><title>Sign in</title>')), { architecture: 'sdxl' })
  const away = entry(join(MODELS, 'away', 'sdxl.safetensors'), { architecture: 'sdxl' })
  const { backend } = await setUp('cpu', [SDXL, page, away])
  expect(backend.catalog().models.map((m) => m.id)).toEqual([SDXL.path, away.path])
})

/** The build whose sd-server runs, and what `backend` says of `build`. */
const standing = ({ backend, programs }: Setup, build: string) => ({
  runs: [...programs.values()].map((command) => dirname(command).split('-').at(-1)),
  says: backend.library!.state().items.find((i) => i.id === `engine:${build}`)?.problem,
})

it('goes back for good to the build before one just installed that ends as it starts, and says so until that is used', async () => {
  const gone = { runs: ['cpu'], says: 'Vulkan 版引擎无法启动，已改回 CPU 版' }
  const first = await setUp('vulkan', [SDXL], { vulkan: 'crashes' }, [], 'cpu')
  expect(first.backend.catalog()).toMatchObject({ ready: true, engine: { version: TAG } })
  expect(first.backend.catalog()).toMatchObject({ local: true, models: [{ processorOnly: true }] })
  expect(standing(first, 'vulkan')).toEqual(gone)
  await writeFile(join(first.work, 'fake.json'), '{}')
  const again = await open([SDXL])
  expect(standing(again, 'vulkan')).toEqual(gone)
  await again.backend.library!.use!('engine:vulkan')
  expect(standing(again, 'vulkan')).toEqual({ runs: ['vulkan'], says: undefined })
  expect(again.backend.catalog().local).toBe(true)
  expect(again.backend.catalog().models[0]?.processorOnly).toBeUndefined()
})

it('keeps a build the person chose by hand in use though it does not start, and says why it does not run', async () => {
  const { backend } = await setUp('cpu', [SDXL], { vulkan: 'crashes' })
  await backend.library!.use!('engine:vulkan')
  expect(backend.library!.state().items.find((i) => i.active)?.id).toBe('engine:vulkan')
  expect(backend.catalog().problem).toMatch(/^引擎无法启动：/)
})

it('runs the build before while the libraries of a new one do not arrive, with the reason, and tries it again when the app opens', async () => {
  const waits = { runs: ['vulkan'], says: 'CUDA 12 版的运行库没有下载完（下载失败：网络不可用），先用 Vulkan 版' }
  missing = '下载失败：网络不可用'
  const at = await setUp('cuda12', [SDXL], {}, [], 'vulkan')
  expect([at.backend.catalog().ready, standing(at, 'cuda12')]).toEqual([true, waits])
  await at.backend.library!.use!('engine:cuda12')
  expect(standing(at, 'cuda12')).toEqual(waits)
  missing = undefined
  expect(standing(await open(), 'cuda12')).toEqual({ runs: ['cuda12'], says: undefined })
})

it('runs the build before one too slow to start only until the app opens again', async () => {
  const slow = await setUp('vulkan', [], { vulkan: 'stalls' }, [], 'cpu')
  expect(standing(slow, 'vulkan')).toEqual({ runs: ['cpu'], says: 'Vulkan 版引擎启动超时，先用 CPU 版' })
  await writeFile(join(slow.work, 'fake.json'), '{}')
  expect(standing(await open(), 'vulkan')).toEqual({ runs: ['vulkan'], says: undefined })
})

it('keeps a build just installed in use when the app closes as it starts for the first time', async () => {
  const starting = setUp('vulkan', [], { vulkan: 'stalls' }, [], 'cpu')
  await vi.waitFor(() => access(join(root, 'work', 'args.json')))
  await close!()
  await starting
  expect(JSON.parse(await readFile(join(root, 'engine', 'engine.json'), 'utf8'))).toMatchObject({ active: `${TAG}-vulkan` })
})

it('leaves one sd-server running, of the build chosen last, when the build is changed twice in a row', async () => {
  const { backend, programs } = await setUp('cpu', [])
  const library = backend.library!
  await Promise.all([library.use!('engine:vulkan'), library.use!('engine:cpu')])

  expect([...programs.values()]).toEqual([join(root, 'engine', `${TAG}-cpu`, 'sd-server')])
  expect(backend.catalog()).toMatchObject({ engine: { version: TAG } })
})

const fusion = (media: string[], roles: string[]) =>
  request({
    model: KLEIN.path,
    creation: { studio: { kind: 'fusion', roles } },
    media,
    prompt: [...roles.map((role, i) => `Image ${i + 1}: ${role}`), 'Glazed teapot on a pine table'].join('\n'),
    width: 256,
    height: 160,
  })

describe('ordered klein references', () => {
  it('sends the approved prompt once and each reference in its original slot, keeping engine and file provenance', async () => {
    const { backend, work, told } = await setUp('vulkan', [...KLEIN_PARTS, SDXL, ...qwen()], {}, [card(0.5)])
    const names = ['shape', 'glaze', 'light', 'setting']
    const files = names.map((name) => join(root, `${name}.png`))
    await Promise.all(files.map((path, i) => writeFile(path, names[i]!)))
    const r = fusion(files, names)
    expect(await backend.check!(r, {})).toEqual({ ok: true })
    const catalog = backend.catalog()
    expect(catalog).toMatchObject({ local: true, engine: { name: 'stable-diffusion.cpp', version: TAG }, plainInputs: true })
    expect(catalog.models.filter((m) => m.creative?.studio)).toMatchObject([
      { id: KLEIN.path, file: KLEIN.path, creative: { studio: { kind: 'fusion', maxInputs: 4 } } },
    ])
    expect(told.filter((c) => !c.local).flatMap((c) => c.models.filter((m) => m.creative?.studio))).toEqual([])
    expect(await backend.generate(r, job())).toMatchObject({ seed: 5, outputs: [{ kind: 'image', width: 256, height: 160 }] })
    const sent = (await lines(join(work, 'requests.jsonl'))) as { url: string; body: unknown }[]
    expect(sent.find(({ url }) => url.endsWith('img_gen'))?.body).toMatchObject({
      prompt: r.prompt,
      ref_images: names.map((name) => Buffer.from(name).toString('base64')),
      sample_params: { sample_method: 'euler', sample_steps: 4, guidance: { txt_cfg: 1 } },
    })
  })

  it('permits future files only while planning, and rejects a bad slot or conflicting input before leasing the GPU', async () => {
    const { backend, work, gpu } = await setUp('vulkan', [...KLEIN_PARTS, SDXL], {}, [{ ...card(), totalBytes: 6 * GIB }])
    const files = [join(root, 'shape.png'), join(root, 'glaze.png')]
    const r = fusion(files, ['shape', 'glaze'])
    await writeFile(files[0]!, 'shape')
    expect(await backend.check!({ ...r, planning: true }, {})).toEqual({ ok: true })
    expect(await backend.check!(r, {})).toEqual({ ok: false, reason: expect.stringContaining('第 2 张') })
    await expect(backend.generate({ ...r, planning: true }, job())).rejects.toThrow('第 2 张')
    await writeFile(files[1]!, 'glaze')
    const invalid: GenerateRequest[] = [
      fusion([], []),
      fusion(files, ['shape']),
      fusion(files, ['shape', ' ']),
      fusion(files, ['shape', 'a'.repeat(161)]),
      fusion([...files, files[0]!], ['shape', 'glaze', 'light']),
      { ...r, model: SDXL.path },
      { ...r, creation: { studio: { kind: 'layerd', layers: 2 } } },
      { ...r, task: 'instruct-edit' },
      { ...r, references: files },
      { ...r, prompt: ' ' },
      { ...r, width: 1025 },
      { ...r, width: 1040 },
      { ...r, height: 48 },
      { ...r, height: 157 },
    ]
    for (const bad of invalid) {
      const check = await backend.check!({ ...bad, planning: true }, {})
      expect(check.ok).toBe(false)
      await expect(backend.generate(bad, job())).rejects.toThrow(check.reason)
    }
    expect(await lines(join(work, 'requests.jsonl'))).toEqual([])
    expect(gpu.reported()).toBeUndefined()
  })

  it('does not reuse a warm single-reference server with too little free memory for four references', async () => {
    const gpu = card(2.5)
    const { backend, work } = await setUp('vulkan', KLEIN_PARTS, {}, [gpu])
    const file = join(root, 'photo.png')
    await writeFile(file, 'source')
    const one = fusion([file], ['shape'])
    await backend.generate(one, job())
    const four = fusion([file, file, file, file], ['shape', 'glaze', 'light', 'setting'])
    await expect(backend.generate(four, job())).rejects.toMatchObject({
      code: 'memory_taken',
      message: '显存不足：需要 5.8 GB，可用 5.5 GB',
    })
    const sent = (await lines(join(work, 'requests.jsonl'))) as { url: string }[]
    expect(sent.filter(({ url }) => url.endsWith('img_gen'))).toHaveLength(1)
  })

  it('does not offer fusion on an imported diffusion model missing its encoder and VAE', async () => {
    const { backend } = await setUp('vulkan', [KLEIN], {}, [card()])
    const r = fusion(['future'], ['shape'])
    expect(await backend.check!({ ...r, planning: true }, {})).toMatchObject({ ok: false, reason: expect.stringContaining('Qwen3 4B') })
    expect(backend.catalog().models[0]?.creative?.studio).toBeUndefined()
  })
})

// Opt in with a local sd-server binary and the three offered files plus shape.png and glaze.png. Never downloads.
const installed = process.env['PICREATION_SDCPP_SERVER']
const bundle = process.env['PICREATION_KLEIN_BUNDLE']
it.skipIf(!installed || !bundle)(
  'makes a PNG from two ordered references with the installed sd-server and klein 4B',
  { timeout: 600_000 },
  async ({ signal }) => {
    root = await mkdtemp(join(tmpdir(), 'sdcpp-fusion-'))
    const dir = join(root, 'engine', 'installed-cpu')
    await mkdir(dir, { recursive: true })
    await symlink(resolve(installed!), join(dir, process.platform === 'win32' ? 'sd-server.exe' : 'sd-server'))
    await writeFile(join(root, 'engine', 'engine.json'), JSON.stringify({ active: 'installed-cpu' }))
    const files = ['flux-2-klein-4b-Q4_0.gguf', 'Qwen3-4B-Q4_K_M.gguf', 'full_encoder_small_decoder.safetensors']
    const library = await Promise.all(
      files.map(async (name, i) => {
        const path = resolve(bundle!, name)
        const { size, mtimeMs } = await stat(path)
        const { kind, format } = KLEIN_PARTS[i]!
        return entry(path, { kind, format, size, modified: mtimeMs })
      }),
    )
    const { backend } = await open(library, [card()])
    const r = fusion(
      ['shape.png', 'glaze.png'].map((name) => resolve(bundle!, name)),
      ['shape', 'glaze'],
    )
    r.model = library[0]!.path
    expect(await backend.check!(r, {})).toEqual({ ok: true })
    const made = await backend.generate(r, job({ signal }))
    const png = await readFile(made.outputs[0]!.file)
    expect(png.toString('hex', 0, 8)).toBe('89504e470d0a1a0a')
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([r.width, r.height])
  },
)

describe('runs', () => {
  it.each<[string, ModelEntry[], string[], GpuDevice[]?]>([
    ['an SDXL checkpoint', [SDXL], ['--model', SDXL.path]],
    [
      'a Flux GGUF that only its header names, with its parts',
      [FLUX, CLIP_L, T5XXL, AE],
      ['--diffusion-model', FLUX.path, '--clip_l', CLIP_L.path, '--t5xxl', T5XXL.path, '--vae', AE.path],
    ],
    [
      'FLUX.2 klein 4B, with its parts',
      KLEIN_PARTS,
      ['--diffusion-model', KLEIN.path, '--llm', QWEN3.path, '--vae', FLUX2_VAE.path, '--max-vram', '5'],
      [card(0.5)],
    ],
  ])('makes a picture with %s, starting sd-server with its files', async (_, library, args, devices) => {
    const { backend, work } = await setUp(devices ? 'vulkan' : 'cpu', library, {}, devices)
    const made = await backend.generate(request({ model: library[0]!.path }), job())

    expect(made).toMatchObject({ seed: 5, outputs: [{ kind: 'image', mime: 'image/png', width: 64, height: 48 }] })
    await access(made.outputs[0]!.file)
    expect((await argsOf(work)).slice(-args.length)).toEqual(args)
  })

  // A recipe keeps the settings it had for another model, none of which FLUX.2 klein takes.
  const LEFT = { negative: 'text', sampler: 'dpmpp_2m', scheduler: 'karras', steps: 30, cfg: 7, shift: 5 }
  it.each<[string, Partial<GenerateRequest>, string[]]>([
    ['words', {}, []],
    ['three pictures to follow', { references: ['a', 'b', 'c'] }, ['a', 'b', 'c']],
    ['a picture to change as the words say', { task: 'instruct-edit', references: ['a'] }, ['a']],
  ])('asks FLUX.2 klein 4B for a picture from %s in its own four steps, without the settings it takes none of', async (_, asked, sent) => {
    const { backend, work } = await setUp('vulkan', KLEIN_PARTS, {}, [card(0.5)])
    const references = await Promise.all(
      (asked.references ?? []).map(async (name) => {
        await writeFile(join(root, name), name)
        return join(root, name)
      }),
    )
    await backend.generate(request({ ...LEFT, ...asked, references, model: KLEIN.path, width: 1360, height: 768 }), job())

    const made = ((await lines(join(work, 'requests.jsonl'))) as { url: string; body: unknown }[]).find((r) => r.url.endsWith('img_gen'))
    expect(made!.body).toEqual({
      prompt: 'a cat',
      negative_prompt: '',
      width: 1360,
      height: 768,
      seed: 5,
      batch_count: 1,
      ...(sent.length ? { ref_images: sent.map((name) => Buffer.from(name).toString('base64')) } : {}),
      sample_params: { sample_method: 'euler', sample_steps: 4, guidance: { txt_cfg: 1 } },
      preview: 'none',
      output_format: 'png',
      embed_image_metadata: false,
    })
  })

  const LIGHTNING = { path: 'qwen-image-edit-2511-lightning-4steps.safetensors', multiplier: 1 }
  it.each<[string, Partial<GenerateRequest>, object]>([
    [
      'a change in words, with the LoRA for four steps',
      { task: 'instruct-edit', width: 1344, height: 768 },
      { prompt: 'a cat', width: 1344, height: 768, lora: [LIGHTNING] },
    ],
    [
      'another angle of a 12-megapixel photo, with the LoRA for angles too, at the size it draws best at',
      { task: 'camera-angle', params: { azimuth: 90, elevation: 30, distance: 1 }, width: 4032, height: 3024 },
      {
        prompt: '<sks> right side view elevated shot medium shot',
        width: 1152,
        height: 864,
        lora: [LIGHTNING, { path: 'qwen-image-edit-2511-multiple-angles.safetensors', multiplier: 0.9 }],
      },
    ],
  ])('asks Qwen-Image-Edit-2511 for %s', async (_, asked, sent) => {
    const { backend, work } = await setUp('vulkan', qwen(), {}, [card(0.5)])
    const [photo, other] = [join(root, 'photo'), join(root, 'other')]
    await Promise.all([writeFile(photo, 'photo'), writeFile(other, 'other')])
    const pictures = asked.task === 'camera-angle' ? { media: [photo], references: [other] } : { references: [photo, other] }
    await backend.generate(request({ ...asked, ...pictures, model: join(MODELS, 'qwen.gguf') }), job())

    const made = ((await lines(join(work, 'requests.jsonl'))) as { url: string; body: unknown }[]).find((r) => r.url.endsWith('img_gen'))
    expect(made!.body).toMatchObject({
      ...sent,
      ref_images: ['photo', 'other'].map((name) => Buffer.from(name).toString('base64')),
      sample_params: { sample_method: 'euler', sample_steps: 4, flow_shift: 3, guidance: { txt_cfg: 1 } },
    })
    expect((await argsOf(work)).slice(-2)).toEqual(['--lora-model-dir', await realpath(MODELS)])
  })

  it('gives sd-server a folder with both LoRAs of a model when the library has them in two', async () => {
    const { backend, work } = await setUp('cpu', qwen(join('elsewhere', LIGHTNING.path)), {}, [card()])
    await backend.generate(request({ model: join(MODELS, 'qwen.gguf') }), job())

    const [option, folder] = (await argsOf(work)).slice(-2)
    expect(option).toBe('--lora-model-dir')
    expect((await readdir(folder!)).sort()).toEqual([LIGHTNING.path, 'qwen-image-edit-2511-multiple-angles.safetensors'])
    expect(await readFile(join(folder!, LIGHTNING.path), 'utf8')).toBe('lightning')
  })

  it.each([
    ['before the engine started', 0],
    ['while the engine runs', 1],
  ])('says which LoRA is gone when it was deleted since the library was looked through, %s', async (_, runs) => {
    const library = qwen(join('gone', LIGHTNING.path))
    const { backend } = await setUp('vulkan', library, {}, [card(0.5)])
    const drawn = () => backend.generate(request({ model: join(MODELS, 'qwen.gguf') }), job())
    for (let i = 0; i < runs; i++) await drawn()
    await rm(join(MODELS, 'gone'), { recursive: true })
    await expect(drawn()).rejects.toThrow('缺少 Lightning LoRA')
  })

  it('starts Qwen-Image-Edit-2511 on a card that may be large enough, where the driver does not say how large it is', async () => {
    const { backend, work } = await setUp('vulkan', qwen(), {}, [{ ...card(), vendor: 'other', totalBytes: 6 * GIB, mostBytes: 8 * GIB }])
    await backend.generate(request({ model: join(MODELS, 'qwen.gguf') }), job())
    expect(await argsOf(work)).toContain('--lora-model-dir')
  })

  it('refuses a picture larger than FLUX.2 klein 4B draws, saying how large it may be', async () => {
    const { backend } = await setUp('cpu', KLEIN_PARTS, {}, [card()])
    await expect(backend.check!(request({ model: KLEIN.path, width: 1536, height: 1536 }), {})).resolves.toEqual({
      ok: false,
      reason: '尺寸过大：该模型最多画约 100 万像素，如 1024×1024',
    })
  })

  const draw = (backend: Backend) => backend.generate(request({ model: KLEIN.path }), job())

  it('keeps FLUX.2 klein 4B within what is free of the card, in the same server until another program takes some of it', async () => {
    const gpu = card(0.5)
    const { backend, work, programs } = await setUp('vulkan', KLEIN_PARTS, {}, [gpu])
    const limits: string[][] = []
    const servers: unknown[] = []
    for (const used of [0.5, 0.75, 3]) {
      gpu.usedBytes = used * GIB
      await draw(backend)
      limits.push((await argsOf(work)).slice(-2))
      servers.push([...programs.keys()][0])
    }
    expect(limits).toEqual([
      ['--max-vram', '5'],
      ['--max-vram', '5'],
      ['--max-vram', '4'],
    ])
    expect([servers[1] === servers[0], servers[2] === servers[0]]).toEqual([true, false])
  })

  it.each([
    ['the CUDA build', 'cuda12', '5'],
    ['the Vulkan build', 'vulkan', '7'],
  ])('measures the card with the most free of those %s runs on', async (_, build, limit) => {
    const radeon: GpuDevice = { index: 1, name: 'RX 7600', vendor: 'other', totalBytes: 9.75 * GIB, usedBytes: 0 }
    const { backend, work } = await setUp(build, KLEIN_PARTS, {}, [card(0.5), radeon])
    await draw(backend)
    expect((await argsOf(work)).slice(-2)).toEqual(['--max-vram', limit])
  })

  it('does not start FLUX.2 klein 4B with less free than it runs in, saying how much it needs and there is', async () => {
    const { backend } = await setUp('vulkan', KLEIN_PARTS, {}, [card(4.25)])
    await expect(draw(backend)).rejects.toMatchObject({ code: 'memory_taken', message: '显存不足：需要 5.0 GB，可用 3.7 GB' })
  })

  it.each([
    // What sd.cpp said of a run with three pictures under a limit of 4 GiB, and of one with four under 5.
    ['the limit', 2.75, 'need 3843.33 MB device / 3526.34 MB budget, available 3521.10 MB device / 3036.05 MB budget', '5.6 GB，可用 5.2'],
    [
      'the card alone',
      2.5,
      'need 4770.33 MB device / 4500.59 MB budget, available 4661.42 MB device / 5120.00 MB budget',
      '5.7 GB，可用 5.5',
    ],
  ])(
    'says how much must be free when a picture was too much for %s, and measures the card anew for the next',
    async (_, used, need, says) => {
      const error = `flux segment 7/27 (flux.single_blocks.0) failed during weight preparation: execution engine cannot make enough memory available on CUDA0: ${need}`
      const gpu = card(used)
      const { backend, work } = await setUp('vulkan', KLEIN_PARTS, { error }, [gpu])
      await expect(draw(backend)).rejects.toMatchObject({ code: 'out_of_memory', message: `显存不足：需要 ${says} GB`, said: error })

      await writeFile(join(work, 'fake.json'), '{}')
      gpu.usedBytes = 1.5 * GIB
      await draw(backend)
      expect((await argsOf(work)).slice(-2)).toEqual(['--max-vram', '5'])
    },
  )

  it.each([
    ['header', "failed to open '"],
    ['weights', 'failed to prepare model weights'],
  ])('names the model file whose %s sd-server cannot read, at each try, its words apart', async (unreadable, words) => {
    const { backend } = await setUp('cpu', [SDXL], { unreadable })
    for (let i = 0; i < 2; i++)
      await expect(backend.generate(request({}), job())).rejects.toMatchObject({
        code: 'model',
        message: '模型文件「sdxl.safetensors」可能不完整或已损坏：重新下载',
        said: expect.stringContaining(words),
      })
  })

  // sd.cpp's own words at the pinned release: src/model_manager.cpp, src/api/generation_program.cpp, the server's
  // routes_sdcpp.cpp and main.cpp, and ggml's for an assertion that failed.
  const RAM = 'RAM weight capacity exceeded. Requested 9126805504 bytes, 1181116006 bytes available, 0 bytes resident'
  const VIDEO = 'this model requires a video or dedicated DGL workflow'
  const UNLOADED = { error: 'No current model is configured', code: 'model_not_loaded' }
  const ASSERT = 'ggml-backend.cpp:1723: GGML_ASSERT(sched->n_splits > 0) failed'
  const NO_CONTEXT = '[ERROR] main.cpp:102  - sd_ctx_create failed: unsupported model family'
  it.each<[string, object, { code: string; message: unknown }, string]>([
    ['the computer has too little memory', { error: RAM }, { code: 'engine_error', message: '内存不足：关闭其他程序后重试' }, RAM],
    [
      'it has a reason the app does not know',
      { error: VIDEO },
      { code: 'engine_error', message: '「stable-diffusion.cpp」没有完成这次生成' },
      VIDEO,
    ],
    [
      'it answers with an error and runs on',
      { refuses: [503, UNLOADED] },
      { code: 'engine_error', message: '「stable-diffusion.cpp」没有完成这次生成' },
      `HTTP 503: ${JSON.stringify(UNLOADED)}`,
    ],
    ['it ends in the run', { dies: ASSERT }, { code: 'exited', message: 'stable-diffusion.cpp 意外退出' }, ASSERT],
    [
      'it does not take the model',
      { declines: NO_CONTEXT },
      { code: 'model', message: expect.stringMatching(/^stable-diffusion\.cpp 无法加载模型「.*sdxl.*」$/) },
      NO_CONTEXT,
    ],
  ])('fails a run in one sentence when %s, with what sd-server said apart', async (_, fake, failure, words) => {
    const { backend } = await setUp('cpu', [SDXL], fake)
    await expect(backend.generate(request({}), job())).rejects.toMatchObject({ ...failure, said: expect.stringContaining(words) })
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

  it.each([
    ['starts sd-server again after five runs when little memory is left', 4, [1, 1, 1, 1, 1, 2]],
    ['keeps sd-server running while memory is plenty', 16, [1, 1, 1, 1, 1, 1]],
  ])('%s', async (_, left, servers) => {
    const available = vi.spyOn(process, 'availableMemory').mockReturnValue(left * GIB)
    const { backend, programs } = await setUp('cpu', [SDXL])
    const used = new Set<Supervised>()
    const counts: number[] = []
    for (let i = 0; i < 6; i++) {
      await backend.generate(request({}), job())
      for (const program of programs.keys()) used.add(program)
      counts.push(used.size)
    }
    expect(counts).toEqual(servers)
    available.mockRestore()
  })

  it('counts the runs anew once sd-server was stopped for another runtime', async () => {
    const available = vi.spyOn(process, 'availableMemory').mockReturnValue(4 * GIB)
    const { backend, gpu, programs } = await setUp('cpu', [SDXL])
    for (let i = 0; i < 5; i++) await backend.generate(request({}), job())
    const [before] = programs.keys()
    await gpu.free()
    await backend.generate(request({}), job())
    expect([...programs.keys()]).toEqual([before])
    available.mockRestore()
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
