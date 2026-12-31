import { mkdir, mkdtemp, open, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { engineService, localGpu, localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, PluginContext, ProcessSpec, Supervised } from '@picreation/plugin-api'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { activate, deactivate } from './index.ts'
import { setups } from './models.ts'
import { Sidecar } from './sidecar.ts'

// A real child of the kernel supervisor. In the cancellation test, status opens the gate to the final event.
const server = `#!/usr/bin/env node
const fs = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const file = name => join(__dirname, name)
const send = (...messages) => process.stdout.write(messages.map(m => JSON.stringify(m)).join('\\n') + '\\n')
const device = { index: 0, name: 'GPU', supported: true, total_bytes: 8 * 2 ** 30, free_bytes: 6 * 2 ** 30, major: 8, minor: 9 }
const capabilities = { check: true, inspect: true, preload: true, release: true, progress_fraction: true, model_files: true, preview: true }
const values = { family: ['trellis', 'pixal'], resolution: [512, 1024], texture: [1024, 2048, 4096] }
const accepted = id => ({ id, result: { accepted: true } })
const progress = id => ({ id, event: 'progress', phase: 'shape_1024', step: 8, total_steps: 12, fraction: 0.37, elapsed_seconds: 1 })
let checked, loaded, active, cancelling
function complete() {
  const { id, params } = active
  fs.writeFileSync(params.output, 'glTF')
  fs.writeFileSync(params.preview_output, Buffer.from('89504e470d0a1a0a', 'hex'))
  active = undefined
  return { id, event: 'done', status: 'ok', report: { seed_used: params.seed }, warnings: [], output: '/not/the/job.glb' }
}
assert.equal(process.argv[2], '--parent-pid')
assert.ok(Number(process.argv[3]) > 0)
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  const mode = fs.readFileSync(file('mode'), 'utf8')
  fs.appendFileSync(file('calls'), JSON.stringify({ method, id, params, pid: process.pid }) + '\\n')
  const result = value => send({ id, result: value })
  const error = { code: 'out_of_memory', message: 'not enough VRAM for ' + __dirname }
  if (method === 'shutdown') return process.exit(0)
  if (method === 'hello') {
    assert.equal(params.protocol_version, 2)
    assert.equal(params.devices, true)
    const devices = mode === 'cpu' ? [] : mode === 'other-gpu' ? [{ ...device, index: 1 }] : [device]
    const probe = { device_count: devices.length, supported_device_count: devices.length, devices, message: __dirname }
    return result({ server: mode === 'wrong' ? 'moss-server' : 'pi3d-server', version: '0.1.0', protocol_version: 2, abi_version: 1, capabilities, values, probe })
  }
  if (method === 'check') {
    checked = params
    return result(mode === 'refuse' ? { ok: false, refused_by: 'load', error } : { ok: true, planned: true, plan: {} })
  }
  if (method === 'load') {
    assert.deepEqual(params, checked.load)
    loaded = params
    return result({ loaded: true })
  }
  if (method === 'generate') {
    assert.deepEqual({ load: loaded, generate: params }, checked)
    assert.ok(!active)
    if (mode === 'reject') return send({ id, error })
    active = { id, params }
    if (mode === 'queued') return process.stderr.write('queued\\n')
    if (mode === 'exit') {
      send(accepted(id), progress(id))
      return process.stdout.end(() => process.exit(1))
    }
    if (mode === 'cancel') return send(accepted(id), progress(id))
    if (mode === 'cuda') return send(accepted(id), progress(id), { id, event: 'done', status: 'error', error: { code: 'cuda', message: 'CUBLAS_STATUS_INTERNAL_ERROR ' + __dirname } })
    // Acceptance and completion can reach the parent together. Neither an old job nor stderr is evidence of progress.
    process.stderr.write('texture 12/12 ' + __dirname + '\\n')
    send(accepted(id), { id: id - 1, event: 'done', status: 'error', error }, progress(id), complete())
    return
  }
  if (method === 'cancel') {
    assert.equal(params.id, active.id)
    if (mode === 'queued') send(accepted(active.id))
    cancelling = true
    result({ cancelling: true, generating_id: active.id })
    if (mode === 'queued') return send(complete())
    send({ ...progress(active.id), phase: 'preview' })
    return process.stderr.write('cancelling\\n')
  }
  if (method === 'status') {
    result({ state: 'generating', cancelling, generating_id: active.id })
    send({ id: active.id, event: 'done', status: 'cancelled', warnings: [], report: {} })
    active = undefined
    return
  }
  assert.ok(!active)
  if (method === 'unload') {
    loaded = undefined
    return result({ unloaded: true })
  }
  assert.equal(method, 'release')
  if (mode === 'release-error') return send({ id, error })
  result({ cancelled: false, keep_host_copy: params.keep_host_copy, vram_released_bytes: 0, host_copy_bytes: 0 })
})
`

const job = (signal = new AbortController().signal): JobContext => ({ signal, credentials: {}, progress: vi.fn(), submitted: vi.fn() })
const request = (dir: string, image: string): GenerateRequest => ({
  dir,
  kind: 'image',
  model: 'pi3d:trellis2',
  media: [image],
  width: 768,
  height: 768,
  prompt: '',
  negative: '',
  sampler: '',
  scheduler: '',
  loras: [],
  tier: '',
  vae: '',
  steps: 1,
  cfg: 0,
  shift: 0,
  seed: 0,
  creation: { studio: { kind: 'model3d', resolution: 1024, fill: 0.75, texture: 2048, background: 'remove' } },
})

async function workspace() {
  const dataDir = await mkdtemp(join(tmpdir(), 'pi3d-managed-'))
  const logs: string[] = []
  const service = localProcesses((message) => logs.push(message))
  onTestFinished(async () => {
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { dataDir, logs, service }
}

async function fixture(mode = '') {
  const { dataDir, logs, service } = await workspace()
  const bin = join(dataDir, 'engines', 'v0.1.0-cu12', 'bin')
  const command = join(bin, 'pi3d-server')
  const scenario = (next: string) => writeFile(join(bin, 'mode'), next)
  await mkdir(bin, { recursive: true })
  await writeFile(command, server, { mode: 0o755 })
  await writeFile(join(bin, 'pi3d'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await writeFile(join(dataDir, 'engines', 'active'), 'v0.1.0-cu12')
  await scenario(mode)
  const root = join(dataDir, 'library = 权重')
  const image = join(dataDir, 'input.png')
  await writeFile(image, Buffer.from('89504e470d0a1a0a', 'hex'))
  const model = 'diffusion_models/trellis_2_int8_convrot.safetensors'
  const weights = {
    [model]: 5_253_048_192,
    'clip_vision/dino_v3_L_naf_fp32.safetensors': 1_215_214_176,
    'vae/trellis_2_shape_vae_bf16.safetensors': 1_095_844_024,
    'vae/trellis_2_texture_vae_bf16.safetensors': 948_461_364,
    'background_removal/birefnet.safetensors': 444_473_596,
  }
  for (const [name, size] of Object.entries(weights)) {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
    await truncate(path, size)
  }
  const gpu = localGpu([{ index: 0, vendor: 'nvidia', name: 'GPU', driver: '570.10.0', computeCapability: '8.9', totalBytes: 8 * 2 ** 30 }])
  const downloads = { list: () => [], onProgress: () => () => {}, enqueue: vi.fn(), finished: vi.fn(), cancel: vi.fn() }
  const programs: Supervised[] = []
  const queued = Promise.withResolvers<void>()
  const cancelling = Promise.withResolvers<void>()
  const settings = { enginePath: join(bin, 'pi3d'), vram: '3072', modelRoots: [] }
  let backend: Backend
  const host = {
    id: 'picreation.backend-pi3d',
    dataDir,
    log: (message: string) => logs.push(message),
    backends: { register: (b: Backend) => (backend = b) },
    settings: { get: (key: keyof typeof settings) => settings[key], onChange: () => () => {} },
    models: { dir: root, list: () => [], onChange: () => () => {} },
    downloads,
    engines: engineService({ dataDir, downloads }),
    net: { fetch: () => Promise.reject(new Error('offline')) },
    gpu,
    process: {
      ...service,
      supervise(spec: ProcessSpec) {
        const program = service.supervise(spec)
        programs.push(program)
        program.onLine((stream, line) => {
          if (stream === 'stderr' && line === 'queued') queued.resolve()
          if (stream === 'stderr' && line === 'cancelling') cancelling.resolve()
        })
        return program
      },
    },
  } as unknown as PluginContext
  await activate(host)
  onTestFinished(deactivate)
  const calls = async () => {
    const text = await readFile(join(bin, 'calls'), 'utf8')
    return text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; pid: number; params: object })
  }
  const next = async () => request(await mkdtemp(join(dataDir, 'job-')), image)
  return { backend: backend!, next, gpu, logs, calls, scenario, programs, queued, cancelling, root, model: join(root, model) }
}

describe.skipIf(process.platform !== 'linux' || process.arch !== 'x64')('managed Pi3D jobs', () => {
  it('checks the exact job, uses engine events and the requested files, and keeps the model only while its weights are unchanged', async () => {
    const { backend, next, gpu, logs, calls, root, model } = await fixture()
    const ctx = job()
    const input = await next()
    const made = await backend.generate(input, ctx)
    expect(made).toMatchObject({ seed: 0, mesh: join(input.dir, 'scene.glb'), outputs: [{ file: join(input.dir, 'render.png') }] })
    expect(await readFile(made.mesh!, 'utf8')).toBe('glTF')
    expect(ctx.progress).toHaveBeenCalledWith({ phase: '细化形状 8/12', fraction: 0.37 })
    expect(ctx.submitted).not.toHaveBeenCalled()
    expect(logs.join('\n')).not.toContain('texture 12/12')
    expect(gpu.leased()).toBe(false)
    await backend.generate(await next(), job())
    const changed = `${model}.new`
    await writeFile(changed, '')
    await truncate(changed, 5_253_048_192)
    await rename(changed, model)
    await backend.generate(await next(), job())
    const requests = await calls()
    expect(requests.find((c) => c.method === 'check')?.params).toMatchObject({
      load: { family: 'trellis', model: root, weights: { 'trellis_2_int8_convrot.safetensors': model }, vram_budget_bytes: 3 * 2 ** 30 },
      generate: {
        seed: 0,
        image: input.media![0],
        output: made.mesh,
        preview_output: made.outputs[0]!.file,
        fill: 0.75,
        resolution: 1024,
        texture: 2048,
      },
    })
    expect(requests.filter((c) => c.method === 'load')).toHaveLength(2)
    expect(requests.filter((c) => c.method === 'release')).toHaveLength(3)
    await gpu.free()
    expect((await calls()).at(-1)?.method).toBe('shutdown')
    await backend.generate(await next(), job())
    const pids = (await calls()).filter((c) => c.method === 'generate').map((c) => c.pid)
    expect(new Set(pids.slice(0, 3)).size).toBe(1)
    expect(pids[3]).not.toBe(pids[0])
  })

  it.each(['cpu', 'other-gpu', 'wrong'])('does not offer an incompatible or unusable server (%s)', async (mode) => {
    const { backend, calls } = await fixture(mode)
    expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringMatching(/CUDA|协议/) })
    expect((await calls()).at(-1)?.method).toBe('shutdown')
  })

  it('holds the GPU until the matching done, not just the cancel acknowledgement, and ignores progress after abort', async () => {
    const { backend, next, gpu, programs, cancelling, scenario } = await fixture('cancel')
    const controller = new AbortController()
    const reason = new Error('cancelled by the user')
    const ctx = job(controller.signal)
    ctx.progress = vi.fn<JobContext['progress']>(({ fraction }) => {
      if (fraction === 0.37) controller.abort(reason)
    })
    const pending = backend.generate(await next(), ctx).catch((error: unknown) => error)
    await cancelling.promise
    await expect(backend.generate(await next(), job())).rejects.toThrow('正在建模')
    expect(gpu.leased()).toBe(true)
    expect(await programs.at(-1)!.jsonLines().request('status')).toMatchObject({ cancelling: true })
    expect(await pending).toBe(reason)
    expect(ctx.progress).not.toHaveBeenCalledWith(expect.objectContaining({ phase: expect.stringContaining('渲染预览图') }))
    expect(gpu.leased()).toBe(false)
    await scenario('')
    await expect(backend.generate(await next(), job())).resolves.toMatchObject({ seed: 0 })
  })

  it('targets a request cancelled before acceptance even if the server finishes it successfully', async () => {
    const { backend, next, gpu, calls, queued } = await fixture('queued')
    const controller = new AbortController()
    const pending = backend.generate(await next(), job(controller.signal))
    await queued.promise
    const reason = new Error('stop')
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect((await calls()).filter((c) => c.method === 'cancel')).toHaveLength(1)
    expect(gpu.leased()).toBe(false)
  })

  it.each(['refuse', 'reject', 'cuda', 'exit'])('never replays a failed job and can start the next one after %s', async (mode) => {
    const { backend, next, gpu, scenario, calls, root } = await fixture(mode)
    const failed = backend.generate(await next(), job())
    const issue = mode === 'cuda' ? { said: 'CUBLAS_STATUS_INTERNAL_ERROR' } : { code: mode === 'exit' ? 'exited' : 'out_of_memory' }
    await expect(failed).rejects.toMatchObject({ ...issue, message: expect.not.stringContaining(dirname(root)) })
    expect(gpu.leased()).toBe(false)
    expect((await calls()).filter((c) => c.method === 'generate')).toHaveLength(mode === 'refuse' ? 0 : 1)
    await scenario('')
    await expect(backend.generate(await next(), job())).resolves.toMatchObject({ seed: 0 })
  })

  it('keeps completed outputs but retires a server that could not release its resources', async () => {
    const { backend, next, calls } = await fixture('release-error')
    const made = await backend.generate(await next(), job())
    expect(await readFile(made.mesh!, 'utf8')).toBe('glTF')
    expect((await calls()).at(-1)?.method).toBe('shutdown')
  })
})

const engine = process.env['PICREATION_PI3D_SERVER']
const models = process.env['PICREATION_PI3D_MODELS']
const image = process.env['PICREATION_MODEL3D_IMAGE']
it.skipIf(!engine || !models || !image)('renders a photo through the native Pi3D server', { timeout: 1_200_000 }, async ({ signal }) => {
  const { service, dataDir } = await workspace()
  const host = { process: service, models: { dir: resolve(models!), list: () => [] } } as unknown as PluginContext
  const setup = (await setups(host, []))[0]!
  expect(setup.problem).toBeUndefined()
  const client = await Sidecar.start(host, resolve(engine!), signal)
  onTestFinished(() => client.stop())
  const ctx = job(signal)
  const made = await client.generate(setup, request(dataDir, resolve(image!)), ctx, 0, 'auto')
  expect(ctx.progress).toHaveBeenCalledWith(expect.objectContaining({ fraction: expect.any(Number) }))
  const mesh = await open(made.mesh!)
  try {
    const { buffer } = await mesh.read(Buffer.alloc(12))
    expect(buffer.toString('ascii', 0, 4)).toBe('glTF')
    expect(buffer.readUInt32LE(8)).toBe((await mesh.stat()).size)
  } finally {
    await mesh.close()
  }
  const preview = await readFile(made.outputs[0]!.file)
  expect([preview.readUInt32BE(16), preview.readUInt32BE(20)]).toEqual([768, 768])
})
