import { access, chmod, constants, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { engineService, localGpu, localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext, ProcessService, Supervised } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activate } from './index.ts'
import { fromLibrary } from './models.ts'

/**
 * A moss-server that knows no file it inspects, and exits when it is asked to inspect one named `crash`; asked to
 * inspect `die.safetensors`, it exits and does not start again, as an engine whose GPU went away would not. It answers
 * an inspect of `bad.safetensors` with an error, and of `busy.safetensors` with `busy`. It makes a picture after one
 * step, and notes each load, generate, release and unload in notes.txt beside it; it can `release` when a file named
 * `release` is there, and takes a while to stop when one named `slow-stop` is. `probe` holds the cards it lists,
 * `check-refusal` the error its checks end in, `failure` the method that fails and its error, and `done-failure` the
 * error a generation it accepted ends in.
 */
const SERVER = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const has = (name) => fs.existsSync(path.join(__dirname, name))
const held = (name) => (has(name) ? JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8')) : undefined)
const note = (line) => fs.appendFileSync(path.join(__dirname, 'notes.txt'), line + '\\n')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
if (fs.existsSync(path.join(__dirname, 'dead'))) process.exit(1)
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (has('record-prompts') && (method === 'check' || method === 'generate'))
    note(JSON.stringify([method, method === 'check' ? params.generate.prompt : params.prompt]))
  if (method === 'hello') {
    const capabilities = { ...held('capabilities'), release: fs.existsSync(path.join(__dirname, 'release')), check: !fs.existsSync(path.join(__dirname, 'no-check')) }
    send({ id, result: { protocol_version: 2, version: 'test', capabilities, values: {}, probe: { devices: held('probe') } } })
  }
  if (method === 'inspect') {
    if (params.path.includes('crash')) process.exit(1)
    if (path.basename(params.path) === 'die.safetensors') {
      fs.writeFileSync(path.join(__dirname, 'dead'), '')
      process.exit(1)
    }
    const refused = { 'bad.safetensors': 'model', 'busy.safetensors': 'busy' }[path.basename(params.path)]
    if (refused) send({ id, error: { code: refused, message: refused } })
    else if (path.basename(params.path) === 'lone.safetensors') send({ id, result: { path: params.path, kind: 'dit', loadable: true, tiers: ['high'] } })
    else if (path.basename(params.path) === 'edit.safetensors') send({ id, result: { path: params.path, kind: 'lora', loadable: true } })
    else send({ id, result: { path: params.path, kind: 'unknown', loadable: false } })
  }
  if (['load', 'generate', 'release', 'unload'].includes(method)) {
    note(method)
    const failure = held('failure')
    if (failure?.method === method) send({ id, error: failure.error })
    else send({ id, result: {} })
  }
  if (method === 'check') {
    if (has('no-check')) send({ id, error: { code: 'method_not_found', message: 'unknown method "check"' } })
    else if (has('check-exit')) process.exit(1)
    else if (has('check-busy')) send({ id, error: { code: 'busy', message: 'another check is running' } })
    else if (has('check-refusal'))
      send({ id, result: { ok: false, refused_by: 'generate', error: held('check-refusal'), planned: false, plan: null } })
    else send({ id, result: { ok: true, refused_by: null, error: null, planned: true, plan: null } })
  }
  if (method === 'generate' && held('failure')?.method !== method) {
    if (has('done-failure')) send({ event: 'done', id, status: 'error', error: held('done-failure') })
    else {
      send({ event: 'progress', id, phase: 'denoise', fraction: 0.5 })
      send({ event: 'done', id, status: 'ok', report: { seed_used: 3 } })
    }
  }
  if (method === 'shutdown') {
    if (fs.existsSync(path.join(__dirname, 'slow-stop'))) setTimeout(() => process.exit(0), 200)
    else process.exit(0)
  }
})
`

let dir = ''
let processes = localProcesses(() => {})
let gpu = localGpu()
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'moss-backend-'))
  gpu = localGpu()
  await writeFile(join(dir, 'moss-server.cjs'), SERVER)
  await chmod(join(dir, 'moss-server.cjs'), 0o755)
})
afterEach(async () => {
  await processes.close()
  processes = localProcesses(() => {})
  await rm(dir, { recursive: true, force: true })
})

const file = (name: string): ModelEntry => ({
  id: `path:${name}`,
  path: join(dir, name),
  copies: [],
  kind: 'other',
  format: 'safetensors',
  size: 1,
  modified: 1,
  downloaded: false,
  source: {},
  card: { name },
})

/**
 * The backend over `models`, with `listed` holding the programs it supervises that settings would list, `logged` what
 * it logs, and `engine` the moss-server its settings name, as `settings` holds it; `changed` tells whoever listens that
 * its settings or the library changed, as the app would.
 */
function backend(models: ModelEntry[], engine = join(dir, 'moss-server.cjs')) {
  const listed = new Set<Supervised>()
  const logged: string[] = []
  const settings = { enginePath: engine }
  const listeners = { settings: new Set<() => void>(), models: new Set<() => void>() }
  const listen = (to: keyof typeof listeners) => (listener: () => void) => {
    listeners[to].add(listener)
    return () => listeners[to].delete(listener)
  }
  const registered: { backend?: Backend } = {}
  const process: ProcessService = {
    ...processes,
    supervise: (spec) => {
      const program = processes.supervise(spec)
      listed.add(program)
      return {
        ...program,
        dispose: async () => {
          await program.dispose()
          listed.delete(program)
        },
      }
    },
  }
  const downloads = { list: () => [], onProgress: () => () => {}, enqueue: vi.fn(), finished: vi.fn(), cancel: vi.fn() }
  activate({
    id: 'picreation.backend-moss',
    dataDir: dir,
    log: (message: string) => void logged.push(message),
    settings: {
      get: (key: string) => (key === 'enginePath' ? settings.enginePath : undefined),
      onChange: listen('settings'),
    },
    backends: { register: (b: Backend) => (registered.backend = b) },
    models: {
      dir,
      list: () => models,
      onChange: listen('models'),
      classify: () => {},
      register: () => Promise.resolve(),
    },
    downloads,
    engines: engineService({ dataDir: dir, downloads }),
    gpu,
    // The library looks for a newer catalog and engine release online; these tests are offline.
    net: { fetch: () => Promise.reject(new Error('offline')) },
    process,
  } as unknown as PluginContext)
  const changed = (what: keyof typeof listeners) => listeners[what].forEach((listener) => listener())
  return { backend: registered.backend!, listed, logged, settings, changed }
}

/** Resolves once the backend has looked at every file and found none it can offer. */
const scanned = (b: Backend) =>
  new Promise<void>((resolve) => {
    const done = () => b.catalog().problem?.startsWith('未找到模型') && resolve()
    b.onCatalog(done)
    done()
  })

/** A complete MOSS-Image bundle, as the library lists it. */
async function bundle(): Promise<ModelEntry> {
  const path = join(dir, 'MOSS-Image', 'sft')
  for (const part of ['transformer', 'text_encoder', 'vae']) {
    await mkdir(join(path, part), { recursive: true })
    await writeFile(join(path, part, 'model.safetensors'), '')
  }
  await mkdir(join(path, 'tokenizer'))
  return { ...file('MOSS-Image/sft'), path, kind: 'model', architecture: 'moss-image', format: 'folder' }
}

/** Resolves once the backend offers a model. */
const ready = (b: Backend) =>
  new Promise<void>((resolve) => {
    const done = () => b.catalog().ready && resolve()
    b.onCatalog(done)
    done()
  })

const request = (): GenerateRequest => ({
  kind: 'image',
  prompt: 'a lighthouse',
  negative: '',
  model: join(dir, 'MOSS-Image', 'sft'),
  tier: 'high',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  steps: 4,
  cfg: 1,
  shift: 3,
  seed: null,
  width: 512,
  height: 512,
  dir,
})
const job = (progress: JobContext['progress'] = () => {}): JobContext => ({
  signal: new AbortController().signal,
  credentials: {},
  progress,
  submitted: () => {},
})
/** Puts what the server is to answer where it looks for it. */
const holds = (name: string, value: unknown) => writeFile(join(dir, name), JSON.stringify(value))
/** planner.cpp:968 and :693, what a card without 8-bit attention, or without room, is told. */
const HIGH_IS_REFERENCE =
  'tier high with attention exact on a bf16 DiT and text encoder is the Reference configuration; use tier reference, or 8-bit attention'
const NO_VRAM =
  'not enough GPU memory for 1024x1024 in any mode: the leanest plan needs a 6.12 GiB arena (min_memory), but only 1.40 GiB is available (budget 1.90 GiB). Close other GPU applications, raise the budget or lower the resolution.'
const noted = async () => (await readFile(join(dir, 'notes.txt'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)

describe('the moss backend', () => {
  it.each([
    ['starting its engine', 'moss-server.cjs', '正在启动引擎'],
    [
      'fetching the CUDA libraries a -system-cuda build loads',
      'cu12-system-cuda/moss-server.cjs',
      '正在下载 CUDA 运行库：进度见「引擎与平台」',
    ],
  ])('tells %s as what it is busy with, not as a problem, so the app shows it starting', async (_, engine, phase) => {
    await mkdir(join(dir, 'cu12-system-cuda'))
    await writeFile(join(dir, 'cu12-system-cuda', 'moss-server.cjs'), SERVER)
    await chmod(join(dir, 'cu12-system-cuda', 'moss-server.cjs'), 0o755)
    const { backend: b } = backend([], join(dir, engine))
    const told = [b.catalog()]
    b.onCatalog(() => told.push(b.catalog()))
    await scanned(b)
    const phases = told.filter((c) => c.busy === phase || c.problem === phase).map((c) => `${c.ready} ${c.problem ?? '-'} ${c.busy ?? '-'}`)
    expect([...new Set(phases)]).toEqual([`false - ${phase}`])
  })

  it('lets a crashed engine go when it starts the next, so one engine is listed', async () => {
    const { backend: b, listed } = backend([file('crash.safetensors'), file('a.safetensors'), file('b.safetensors'), file('c.safetensors')])
    await scanned(b)
    expect(listed.size).toBe(1)
  })

  it('tells why when its engine dies while it reads the files and does not start again, rather than starting for good', async () => {
    const { backend: b } = backend(['die', 'a', 'b', 'c'].map((name) => file(`${name}.safetensors`)))
    await vi.waitFor(() => expect(b.catalog().problem).toMatch(/^引擎无法启动：/), { timeout: 3000 })
    expect(b.catalog().busy).toBeUndefined()
  })

  it('runs with nothing but a model that lacks a part, which it lists with what it lacks', async () => {
    const { backend: b } = backend([file('lone.safetensors')])
    await vi.waitFor(() => expect(b.catalog().models).toMatchObject([{ note: expect.stringContaining('缺少模型包') }]))
    expect(b.catalog()).toMatchObject({
      ready: true,
      local: true,
      engine: { version: 'test' },
      models: [{ lacking: ['模型包（分词器和配置）'] }],
    })
    expect(b.catalog().models[0]?.creative).toBeUndefined()
  })

  it('logs why its engine cannot start once, not again at each rescan that runs into it', async () => {
    const models = ['die', 'a', 'b', 'c'].map((name) => file(`${name}.safetensors`))
    const { backend: b, logged, changed } = backend(models)
    await vi.waitFor(() => expect(b.catalog().problem).toMatch(/^引擎无法启动：/), { timeout: 3000 })
    const told = [b.catalog()]
    b.onCatalog(() => told.push(b.catalog()))
    models.push(file('e.safetensors'))
    changed('models')
    await vi.waitFor(() => expect(told.some((c) => c.busy) && !b.catalog().busy).toBe(true), { timeout: 3000 })
    expect(logged.filter((line) => line.startsWith('引擎无法启动'))).toHaveLength(1)
  })

  it('restarted while its old engine stops and the library brings files, ends ready with one engine and no problem', async () => {
    await writeFile(join(dir, 'moss-server-2.cjs'), SERVER)
    await chmod(join(dir, 'moss-server-2.cjs'), 0o755)
    const models = [await bundle()]
    const { backend: b, listed, settings, changed } = backend(models)
    await ready(b)
    const told = [b.catalog()]
    b.onCatalog(() => told.push(b.catalog()))
    await writeFile(join(dir, 'slow-stop'), '')
    settings.enginePath = join(dir, 'moss-server-2.cjs')
    changed('settings')
    models.push(...['a', 'b', 'c', 'd'].map((name) => file(`${name}.safetensors`)))
    changed('models')
    await vi.waitFor(() => expect(told.some((c) => c.busy?.startsWith('正在识别')) && !b.catalog().busy).toBe(true), { timeout: 3000 })
    expect({ ready: b.catalog().ready, problem: b.catalog().problem, engines: listed.size }).toEqual({
      ready: true,
      problem: undefined,
      engines: 1,
    })
  })

  it.each([
    ['answered with an error as unknown', 'bad', ['unknown']],
    ['was too busy to read as nothing, so the next scan reads it', 'busy', []],
    ['stopped or died before it answered as nothing, so the next scan reads it', 'crash', []],
  ])('keeps a file the engine %s', async (_, name, kept) => {
    backend([file(`${name}.safetensors`), file('a.safetensors')])
    // Written once the scan has read every file.
    const cache = await vi.waitFor(
      async () => JSON.parse(await readFile(join(dir, 'inspect.json'), 'utf8')) as Record<string, { path: string; kind: string }>,
      { timeout: 3000 },
    )
    expect(Object.values(cache).flatMap((i) => (i.path === join(dir, `${name}.safetensors`) ? [i.kind] : []))).toEqual(kept)
  })

  it('has its turn on the GPU only while a run is under way', async () => {
    const { backend: b } = backend([await bundle()])
    await ready(b)
    const during: boolean[] = []
    expect(
      await b.generate(
        request(),
        job(() => void during.push(gpu.leased())),
      ),
    ).toMatchObject({ seed: 3 })
    expect(during).toEqual([true])
    expect(gpu.leased()).toBe(false)
  })

  it('offers layout on redraws with image input and on references only after finding the edit LoRA', async () => {
    await holds('capabilities', { image_input: true, references: true })
    const models = [await bundle()]
    const { backend: b, changed } = backend(models)
    await ready(b)
    const modes = () => b.catalog().models[0]?.creative?.layout?.modes
    expect(modes()).toEqual(['generate', 'redraw'])
    models.push(file('edit.safetensors'))
    changed('models')
    await vi.waitFor(() => expect(modes()).toEqual(['generate', 'reference', 'redraw']))
  })

  it('offers layout and sends the same compiled prompt to both checks and the run', async () => {
    await holds('record-prompts', true)
    const { backend: b } = backend([await bundle()])
    await ready(b)
    expect(b.catalog().models[0]?.creative).toEqual({ layout: { modes: ['generate'] } })
    const r: GenerateRequest = { ...request(), creation: { regions: [{ label: 'object', caption: '灯塔', bbox: [0.25, 0, 0.75, 1] }] } }
    expect(await b.check!(r, {})).toEqual({ ok: true })
    await b.generate(r, job())
    const prompts = (await noted()).filter((line) => line.startsWith('[')).map((line) => JSON.parse(line) as [string, string])
    const prompt = prompts[0]![1]
    expect(JSON.parse(prompt)).toMatchObject({ items: [{ bbox: [-256, -128, 256, 128] }] })
    expect(prompts).toEqual([
      ['check', prompt],
      ['check', prompt],
      ['generate', prompt],
    ])
  })

  it('rejects an incomplete text box before sending the prompt, even without engine checks', async () => {
    await holds('no-check', true)
    const { backend: b, logged } = backend([await bundle()])
    await ready(b)
    const r: GenerateRequest = { ...request(), creation: { regions: [{ label: 'text', caption: '私密样式', bbox: [0, 0, 1, 1] }] } }
    const message = '请填写文字区域 1 要显示的文字'
    expect(await b.check!(r, {})).toEqual({ ok: false, reason: message })
    await expect(b.generate(r, job())).rejects.toMatchObject({ message })
    expect(await noted()).toEqual([])
    expect(logged.join('')).not.toContain('私密样式')
  })

  it('refuses at check and before loading alike what the engine refuses, in one sentence, with its own words beside it and in the log', async () => {
    await holds('check-refusal', { code: 'invalid_argument', message: HIGH_IS_REFERENCE })
    const { backend: b, logged } = backend([await bundle()])
    await ready(b)
    const reason = '这个模型在当前显卡上不支持「高」质量，请把质量改为「最高」'
    expect(await b.check!(request(), {})).toEqual({ ok: false, reason })
    await b.check!({ ...request(), prompt: 'a lighthouse at dusk' }, {})
    expect(logged.filter((line) => line.includes(HIGH_IS_REFERENCE))).toHaveLength(1)
    await expect(b.generate(request(), job())).rejects.toMatchObject({
      code: 'incompatible_tier',
      message: reason,
      said: HIGH_IS_REFERENCE,
    })
    expect(await noted()).toEqual([])
  })

  it.each(['invalid_params', 'invalid_argument', 'not_supported', 'model'])(
    'does not load or generate after a deterministic check refusal of %s',
    async (code) => {
      await holds('check-refusal', { code, message: 'Steps must be at most 1000.' })
      const { backend: b } = backend([await bundle()])
      await ready(b)
      await expect(b.generate(request(), job())).rejects.toMatchObject({ code })
      expect(await noted()).toEqual([])
    },
  )

  it('says of a refusal it does not know only that the engine refuses, and leaves its own words to the run', async () => {
    const said = 'moss: no plan for a 1024x1024 canvas'
    await holds('check-refusal', { code: 'model', message: said })
    const { backend: b } = backend([await bundle()])
    await ready(b)
    expect(await b.check!(request(), {})).toEqual({ ok: false, reason: '「MOSS 本地引擎」不接受当前的设置' })
    await expect(b.generate(request(), job())).rejects.toMatchObject({ code: 'model', said })
  })

  it('leaves a check that finds too little memory to the run, whose loaded model the check counted as taken', async () => {
    await holds('check-refusal', { code: 'out_of_memory', message: NO_VRAM })
    const { backend: b } = backend([await bundle()])
    await ready(b)
    expect(await b.check!(request(), {})).toEqual({ ok: true })
  })

  it.each([
    ['8.9', ['reference', 'high']],
    ['7.5', ['reference']],
  ])('offers a bf16 bundle on a card of compute capability %s at %j', async (compute_capability, tiers) => {
    await holds('probe', [{ index: 0, compute_capability, supported: true, unsupported_reason: '' }])
    const { backend: b } = backend([await bundle()])
    await ready(b)
    expect(b.catalog().models.map((m) => m.tiers)).toEqual([tiers])
  })

  it('says before any run which driver the engine needs when the one installed is too old', async () => {
    // probe.cpp:148, a cu13 build on a driver of CUDA 12.4.
    const unsupported_reason =
      'the driver supports CUDA 12.4, this cu13 build needs CUDA 13.0 or newer (Linux >= 580.65.06, Windows >= 580.88)'
    await holds('probe', [{ index: 0, compute_capability: '8.9', supported: false, unsupported_reason }])
    const { backend: b, logged } = backend([await bundle()])
    const release = process.platform === 'win32' ? '580.88' : '580.65.06'
    await vi.waitFor(() => expect(b.catalog().problem).toBe(`显卡驱动版本过低：MOSS 本地引擎需要 ${release} 或更高版本的驱动`), {
      timeout: 3000,
    })
    expect(b.catalog().ready).toBe(false)
    expect(logged).toContain(`moss-server: ${unsupported_reason}`)
  })

  it.each(['busy', 'out_of_memory', 'cuda', 'io'])('leaves a non-deterministic check result of %s to the actual run', async (code) => {
    if (code === 'busy') await writeFile(join(dir, 'check-busy'), '')
    else await holds('check-refusal', { code, message: 'CUDA error: unknown error' })
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.generate(request(), job())).resolves.toMatchObject({ seed: 3 })
    expect(await noted()).toEqual(['load', 'generate'])
  })

  it('stops before loading when the engine exits during the dry run', async () => {
    await writeFile(join(dir, 'check-exit'), '')
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.generate(request(), job())).rejects.toMatchObject({
      code: 'exited',
      message: 'MOSS 本地引擎意外退出，请重试',
      said: expect.stringContaining('代码 1'),
    })
    expect(await noted()).toEqual([])
  })

  it('says a crashed engine does not start again, with its last lines beside it', async () => {
    const { backend: b, listed } = backend([await bundle()])
    await ready(b)
    await writeFile(join(dir, 'dead'), '')
    await [...listed][0]!.dispose()
    await expect(b.generate(request(), job())).rejects.toMatchObject({
      message: 'MOSS 本地引擎无法启动，请在「引擎与平台」中检查',
      said: expect.stringContaining('moss-server'),
    })
  })

  it('leaves validation to a protocol-compatible engine that does not advertise check', async () => {
    await writeFile(join(dir, 'no-check'), '')
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.check!(request(), {})).resolves.toEqual({ ok: true })
    await expect(b.generate(request(), job())).resolves.toMatchObject({ seed: 3 })
  })

  it.each(['load', 'generate', 'done'])('names the file the engine could not read when %s fails, and keeps its words', async (when) => {
    const path = join(dir, 'MOSS-Image', 'sft', 'transformer', 'model.safetensors')
    // safetensors.cpp, a download that broke off.
    const error = { code: 'model', message: `${path}: header length 81920 exceeds file size 4096 (truncated file?)` }
    if (when === 'done') await holds('done-failure', error)
    else await holds('failure', { method: when, error })
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.generate(request(), job())).rejects.toMatchObject({
      code: 'model',
      message: '模型文件「model.safetensors」不完整，请重新下载',
      said: error.message,
    })
  })

  it.each(['load', 'done'])('starts a fresh engine for the run after a CUDA error of %s', async (when) => {
    const error = { code: 'cuda', message: 'CUDA error: an illegal memory access was encountered' }
    if (when === 'done') await holds('done-failure', error)
    else await holds('failure', { method: when, error })
    const { backend: b, listed } = backend([await bundle()])
    await ready(b)
    const [first] = listed
    await expect(b.generate(request(), job())).rejects.toMatchObject({ code: 'cuda' })
    await rm(join(dir, when === 'done' ? 'done-failure' : 'failure'))
    await vi.waitFor(() => expect(listed.has(first!)).toBe(false), { timeout: 3000 })
    await expect(b.generate(request(), job())).resolves.toMatchObject({ seed: 3 })
  })

  it.each([
    ['keeps the model and frees its memory with release, when the engine can', true, ['load', 'generate', 'release', 'generate']],
    [
      'unloads the model, and loads it again for the next run, when the engine cannot release',
      false,
      ['load', 'generate', 'unload', 'load', 'generate'],
    ],
  ])('when another runtime needs the GPU, %s', async (_, release, methods) => {
    if (release) await writeFile(join(dir, 'release'), '')
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await b.generate(request(), job())
    await gpu.free()
    await b.generate(request(), job())
    expect(await noted()).toEqual(methods)
  })
})

const server = process.env['MOSS_SERVER']
const weights = process.env['PICREATION_MOSS_BUNDLE']
it.skipIf(!server || !weights)(
  'checks a layout and writes its PNG with an installed moss-server and a complete MOSS-Image bundle',
  { timeout: 180_000 },
  async ({ skip, signal }) => {
    const engine = resolve(server!)
    const path = resolve(weights!)
    const model: ModelEntry = { ...file('MOSS-Image'), path, kind: 'model', architecture: 'moss-image', format: 'folder' }
    const available = await Promise.all([
      stat(engine),
      access(engine, constants.X_OK),
      access(join(path, 'tokenizer/tokenizer.json')),
    ]).then(
      ([info]) => info.isFile(),
      () => false,
    )
    skip(!available || !(await fromLibrary([model])).bundles[0]?.complete, 'The server or full model bundle is not available')
    const { backend: b } = backend([model], engine)
    await vi.waitFor(() => expect(b.catalog().ready, b.catalog().problem).toBe(true), { timeout: 30_000 })
    const r: GenerateRequest = {
      ...request(),
      model: path,
      tier: 'reference',
      scheduler: 'moss',
      width: 256,
      height: 256,
      steps: 2,
      seed: 7,
      creation: { regions: [{ label: 'object', caption: 'a white lighthouse', bbox: [0.25, 0, 0.75, 1] }] },
    }
    expect(await b.check!(r, {})).toMatchObject({ ok: true })
    const made = await b.generate(r, { ...job(), signal })
    const png = await readFile(made.outputs[0]!.file)
    expect(png.toString('hex', 0, 8)).toBe('89504e470d0a1a0a')
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([r.width, r.height])
  },
)
