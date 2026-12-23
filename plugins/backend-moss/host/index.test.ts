import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localGpu, localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext, ProcessService, Supervised } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activate } from './index.ts'

/**
 * A moss-server that knows no file it inspects, and exits when it is asked to inspect one named `crash`; asked to
 * inspect `die.safetensors`, it exits and does not start again, as an engine whose GPU went away would not. It answers
 * an inspect of `bad.safetensors` with an error, and of `busy.safetensors` with `busy`. It makes a picture after one
 * step, and notes each load, generate, release and unload in notes.txt beside it; it can `release` when a file named
 * `release` is there, and takes a while to stop when one named `slow-stop` is.
 */
const SERVER = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const note = (line) => fs.appendFileSync(path.join(__dirname, 'notes.txt'), line + '\\n')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
if (fs.existsSync(path.join(__dirname, 'dead'))) process.exit(1)
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'hello') {
    const capabilities = { release: fs.existsSync(path.join(__dirname, 'release')), check: !fs.existsSync(path.join(__dirname, 'no-check')) }
    send({ id, result: { protocol_version: 2, version: 'test', capabilities, values: {} } })
  }
  if (method === 'inspect') {
    if (params.path.includes('crash')) process.exit(1)
    if (path.basename(params.path) === 'die.safetensors') {
      fs.writeFileSync(path.join(__dirname, 'dead'), '')
      process.exit(1)
    }
    const refused = { 'bad.safetensors': 'model', 'busy.safetensors': 'busy' }[path.basename(params.path)]
    if (refused) send({ id, error: { code: refused, message: refused } })
    else send({ id, result: { path: params.path, kind: 'unknown', loadable: false } })
  }
  if (['load', 'generate', 'release', 'unload'].includes(method)) {
    note(method)
    const failure = fs.existsSync(path.join(__dirname, 'failure')) ? fs.readFileSync(path.join(__dirname, 'failure'), 'utf8') : ''
    if (failure === method) send({ id, error: { code: 'io', message: 'cannot read /private/models/token-secret.safetensors' } })
    else send({ id, result: {} })
  }
  if (method === 'check') {
    if (fs.existsSync(path.join(__dirname, 'no-check'))) send({ id, error: { code: 'invalid_method', message: 'check is unavailable' } })
    else if (fs.existsSync(path.join(__dirname, 'check-exit'))) process.exit(1)
    else if (fs.existsSync(path.join(__dirname, 'check-busy'))) send({ id, error: { code: 'busy', message: 'another check is running' } })
    else if (fs.existsSync(path.join(__dirname, 'incompatible-tier')))
      send({ id, result: { ok: false, refused_by: 'load', error: { code: 'invalid_argument', message: 'tier high with attention exact on a bf16 DiT and text encoder is the Reference configuration; use tier reference, or 8-bit attention' }, planned: false, plan: null } })
    else if (fs.existsSync(path.join(__dirname, 'check-refusal'))) {
      const code = fs.readFileSync(path.join(__dirname, 'check-refusal'), 'utf8')
      send({ id, result: { ok: false, refused_by: 'generate', error: { code, message: 'refused by the checked request' }, planned: false, plan: null } })
    } else send({ id, result: { ok: true, refused_by: null, error: null, planned: true, plan: null } })
  }
  if (method === 'generate') {
    const failure = fs.existsSync(path.join(__dirname, 'failure')) ? fs.readFileSync(path.join(__dirname, 'failure'), 'utf8') : ''
    const doneFailure = fs.existsSync(path.join(__dirname, 'done-failure')) ? fs.readFileSync(path.join(__dirname, 'done-failure'), 'utf8') : ''
    if (!failure && doneFailure) send({ event: 'done', id, status: 'error', error: { code: doneFailure, message: 'private diagnostic' } })
    else if (!failure) {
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
    downloads: { list: () => [], onProgress: () => () => {} },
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

  it.each([
    ['invalid_argument', '当前生成参数无效'],
    ['invalid_params', '当前生成参数无效'],
    ['not_supported', '当前引擎不支持此操作'],
  ])('gives the same actionable %s reason at check and execution time', async (code, why) => {
    await writeFile(join(dir, 'check-refusal'), code)
    const { backend: b } = backend([await bundle()])
    await ready(b)
    const check = await b.check!(request(), {})
    expect(check).toMatchObject({ ok: false, reason: expect.stringContaining(why) })
    await expect(b.generate(request(), job())).rejects.toMatchObject({ code, message: check.reason })
    expect(await noted()).toEqual([])
  })

  it('rejects the documented BF16 high exact-attention conflict before loading or generating', async () => {
    await writeFile(join(dir, 'incompatible-tier'), '')
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.generate(request(), job())).rejects.toMatchObject({
      code: 'incompatible_tier',
      message: expect.stringContaining('请把质量改为「最高」'),
    })
    expect(await noted()).toEqual([])
  })

  it.each(['invalid_params', 'invalid_argument', 'not_supported', 'model'])(
    'does not load or generate after a deterministic check refusal of %s',
    async (code) => {
      await writeFile(join(dir, 'check-refusal'), code)
      const { backend: b } = backend([await bundle()])
      await ready(b)
      await expect(b.generate(request(), job())).rejects.toMatchObject({ code })
      expect(await noted()).toEqual([])
    },
  )

  it.each(['busy', 'out_of_memory', 'cuda', 'io'])('leaves a non-deterministic check result of %s to the actual run', async (code) => {
    if (code === 'busy') await writeFile(join(dir, 'check-busy'), '')
    else await writeFile(join(dir, 'check-refusal'), code)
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
      message: expect.stringContaining('MOSS 引擎已退出'),
    })
    expect(await noted()).toEqual([])
  })

  it('leaves validation to a protocol-compatible engine that does not advertise check', async () => {
    await writeFile(join(dir, 'no-check'), '')
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.check!(request(), {})).resolves.toEqual({ ok: true })
    await expect(b.generate(request(), job())).resolves.toMatchObject({ seed: 3 })
  })

  it.each(['load', 'generate'])('keeps the immediate %s error category while giving the user a safe diagnostic', async (method) => {
    await writeFile(join(dir, 'failure'), method)
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.generate(request(), job())).rejects.toMatchObject({
      code: 'io',
      message: expect.stringContaining('无法读取所需文件'),
    })
    await expect(b.generate(request(), job())).rejects.not.toThrow('/private/models')
  })

  it.each([
    ['out_of_memory', '显存不足'],
    ['cuda', '显卡运行错误'],
    ['model', '模型文件错误'],
    ['io', '无法读取所需文件'],
    ['exited', 'MOSS 引擎已退出'],
  ])('keeps the done %s category with an actionable error', async (code, message) => {
    await writeFile(join(dir, 'done-failure'), code)
    const { backend: b } = backend([await bundle()])
    await ready(b)
    await expect(b.generate(request(), job())).rejects.toMatchObject({ code, message: expect.stringContaining(message) })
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
