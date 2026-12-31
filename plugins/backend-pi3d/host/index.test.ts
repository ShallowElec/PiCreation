import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { engineService, localGpu, localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext, ProcessService, RunSpec } from '@picreation/plugin-api'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { activate, deactivate } from './index.ts'

const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const probe = JSON.stringify({ protocol: 1, cuda: true, device: 'GPU', vramMiB: 8192, freeMiB: 6144 })
const trellis = 'diffusion_models/trellis_2_int8_convrot.safetensors'
const moge = 'geometry_estimation/moge_2_vitl_normal_fp16.safetensors'
const weights = {
  [trellis]: 5_253_048_192,
  'diffusion_models/pixal3d_int8_convrot.safetensors': 5_584_555_824,
  'clip_vision/dino_v3_L_naf_fp32.safetensors': 1_215_214_176,
  'vae/trellis_2_shape_vae_bf16.safetensors': 1_095_844_024,
  'vae/trellis_2_texture_vae_bf16.safetensors': 948_461_364,
  'background_removal/birefnet.safetensors': 444_473_596,
  [moge]: 661_859_924,
}
const job = (signal = new AbortController().signal): JobContext => ({ signal, credentials: {}, progress: vi.fn(), submitted: vi.fn() })

async function start(opts: {
  engine: string
  roots: string[]
  input: string
  service: ProcessService
  dir: string
  entries?: ModelEntry[]
}) {
  const gpu = localGpu()
  const settings = { enginePath: opts.engine, modelRoots: opts.roots, vram: '3072' }
  let backend: Backend
  let update: () => void
  const downloads = { list: () => [], onProgress: () => () => {}, enqueue: vi.fn(), finished: vi.fn(), cancel: vi.fn() }
  await activate({
    dataDir: opts.dir,
    downloads,
    engines: engineService({ dataDir: opts.dir, downloads, process: opts.service }),
    log: vi.fn(),
    net: { fetch: () => Promise.reject(new Error('offline')) },
    backends: { register: (b: Backend) => (backend = b) },
    settings: {
      get: (key: keyof typeof settings) => settings[key],
      onChange: (listener: () => void) => {
        update = listener
        return () => {}
      },
    },
    models: { dir: join(opts.dir, 'library'), list: () => opts.entries ?? [], onChange: () => () => {} },
    process: opts.service,
    gpu,
  } as unknown as PluginContext)
  onTestFinished(deactivate)
  const request: GenerateRequest = {
    dir: opts.dir,
    kind: 'image',
    model: 'pi3d:trellis2',
    media: [opts.input],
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
    seed: 42,
    creation: { studio: { kind: 'model3d', resolution: 1024, fill: 1 / 1.1, texture: 2048, background: 'remove' } },
  }
  return { backend: backend!, request, gpu, settings, update: update! }
}

async function temp() {
  const dir = await mkdtemp(join(tmpdir(), 'pi3d-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function fixture(options: { disabled?: boolean; reply?: string; missing?: string; rename?: boolean } = {}) {
  const dir = await temp()
  const engine = join(dir, 'pi3d')
  const input = join(dir, 'single photo.png')
  await writeFile(engine, '', { mode: 0o755 })
  await writeFile(input, signature)
  const extra = join(dir, 'models = more')
  const entries: ModelEntry[] = []
  for (const [name, size] of Object.entries(weights)) {
    if (name === options.missing) continue
    const library = name.startsWith('vae/') || name.startsWith('diffusion_models/')
    let path = join(library ? join(dir, 'library') : extra, name)
    if (options.rename && name === trellis) {
      path = join(dir, 'other name.safetensors')
      entries.push({
        id: 'import',
        kind: 'other',
        format: 'safetensors',
        size,
        path,
        copies: [],
        modified: 1,
        downloaded: false,
        source: {},
        card: { name: 'T' },
        sha256: 'd01952ad137213f6a868f86b6b877026276f84af5eec23069217475a0bad3a31',
      })
    }
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
    // Sparse files exercise the real on-disk size checks without storing gigabytes.
    await truncate(path, size)
  }
  const run = vi.fn<ProcessService['run']>(async (s: RunSpec) => {
    if (s.args[0] === 'probe') s.onLine?.('stdout', options.reply ?? probe)
    else {
      s.onLine?.('stderr', 'shape 1024 8/12')
      s.onLine?.('stderr', 'texture 12/12')
    }
    return { code: 0, tail: [] }
  })
  const result = await start({
    engine: options.disabled ? '' : engine,
    roots: [extra],
    entries,
    input,
    dir,
    service: { run, supervise: vi.fn() },
  })
  return { ...result, run, engine, extra, dir }
}

describe.skipIf(process.platform !== 'linux')('Pi3D local reconstruction', () => {
  it('never launches or advertises an engine until the user selects it and clears its offers when removed', async () => {
    const { backend, run, settings, update, engine } = await fixture({ disabled: true })
    expect(backend.catalog().models).toEqual([])
    expect(run).not.toHaveBeenCalled()
    settings.enginePath = engine
    const ready = new Promise<void>((resolve) =>
      backend.onCatalog(() => {
        if (backend.catalog().ready) resolve()
      }),
    )
    update()
    await ready
    expect(backend.catalog().models.map((m) => m.id)).toEqual(['pi3d:trellis2', 'pi3d:pixal3d'])
    settings.enginePath = ''
    update()
    expect(backend.catalog().models).toEqual([])
  })

  it.each(['usage: pi3d image', probe.replace('"cuda":true', '"cuda":false')])('refuses an unusable engine: %s', async (reply) => {
    const { backend } = await fixture({ reply })
    expect(backend.catalog()).toMatchObject({ ready: false, models: [], problem: expect.stringMatching(/CUDA|协议/) })
  })

  it('requires MoGe only for Pixal3D and waits for the image only outside planning', async () => {
    const { backend, request } = await fixture({ missing: moge })
    expect(await backend.check!({ ...request, model: 'pi3d:pixal3d' }, {})).toMatchObject({
      ok: false,
      reason: expect.stringContaining(moge),
    })
    const upstream = { ...request, media: ['pending'] }
    expect(await backend.check!({ ...upstream, planning: true }, {})).toEqual({ ok: true })
    expect(await backend.check!(upstream, {})).toMatchObject({ ok: false })
    expect(await backend.check!({ ...request, media: [...request.media!, ...request.media!] }, {})).toMatchObject({ ok: false })
    await writeFile(request.media![0]!, 'RIFF____WEBP')
    expect(await backend.check!(request, {})).toMatchObject({ ok: false, reason: expect.stringContaining('PNG') })
  })

  it('preserves the requested crop, seed, texture and verified renamed library weight across split roots', async () => {
    const { backend, request, dir, run, gpu } = await fixture({ rename: true })
    const ctx = job()
    const made = await backend.generate(
      { ...request, seed: 0, creation: { studio: { kind: 'model3d', resolution: 1024, background: 'remove', fill: 0.5, texture: 1024 } } },
      ctx,
    )
    const args = run.mock.calls.at(-1)![0].args
    expect(args.slice(0, 2)).toEqual(['image', 'trellis'])
    for (const [key, value] of Object.entries({ '--seed': '0', '--fill': '0.5', '--texture': '1024', '--vram-mib': '3072' }))
      expect(args[args.indexOf(key) + 1]).toBe(value)
    expect(args).toContain(`trellis_2_int8_convrot.safetensors=${join(dir, 'other name.safetensors')}`)
    expect(args.some((s) => s.includes('moge_2'))).toBe(false)
    expect(made).toMatchObject({
      seed: 0,
      mesh: join(dir, 'scene.glb'),
      outputs: [{ file: join(dir, 'render.png'), width: 768, height: 768 }],
    })
    expect(ctx.progress).toHaveBeenCalledWith(expect.objectContaining({ phase: '细化形状 8/12' }))
    expect(ctx.submitted).not.toHaveBeenCalled()
    expect(gpu.leased()).toBe(false)
  })

  it('rejects a model removed while waiting for the GPU without submitting a generation', async () => {
    const { backend, request, gpu, extra, run } = await fixture()
    const occupied = await gpu.occupy()
    const asked = backend.generate({ ...request, model: 'pi3d:pixal3d' }, job())
    await rm(join(extra, moge))
    occupied.release()
    await expect(asked).rejects.toThrow('moge_2')
    expect(run.mock.calls.some(([s]) => s.args[0] === 'image')).toBe(false)
    expect(gpu.leased()).toBe(false)
  })

  it('does not redirect a waiting generation to a newly selected program', async () => {
    const { backend, request, settings, update, gpu, run, dir } = await fixture()
    const other = join(dir, 'other')
    await writeFile(other, '', { mode: 0o755 })
    const occupied = await gpu.occupy()
    const asked = backend.generate(request, job())
    const ready = new Promise<void>((resolve) =>
      backend.onCatalog(() => {
        if (backend.catalog().ready) resolve()
      }),
    )
    settings.enginePath = other
    update()
    await ready
    occupied.release()
    await expect(asked).rejects.toThrow('已更改')
    expect(run.mock.calls.some(([s]) => s.args[0] === 'image')).toBe(false)
  })

  it('reports the failing sampling phase and cuBLAS status without private input paths', async () => {
    const { backend, request, run } = await fixture()
    run.mockImplementation(async (spec) => {
      if (spec.args[0] === 'probe') {
        spec.onLine?.('stdout', probe)
        return { code: 0, tail: [] }
      }
      spec.onLine?.('stderr', 'shape 1024 4/12')
      spec.onLine?.('stderr', `pi3d: attention scores: CUBLAS_STATUS_INTERNAL_ERROR: an internal operation failed ${request.dir}`)
      return { code: 1, tail: [] }
    })
    await expect(backend.generate(request, job())).rejects.toMatchObject({
      message: expect.stringContaining('细化形状 4/12'),
      said: 'CUBLAS_STATUS_INTERNAL_ERROR',
    })
  })

  it('separates a device budget failure from cancellation and releases both GPU turns', async () => {
    const { backend, request, gpu, run } = await fixture()
    const cancel = new AbortController()
    const reason = new Error('user cancelled')
    run.mockImplementation(async (spec) => {
      if (spec.args[0] === 'probe') spec.onLine?.('stdout', probe)
      else if (spec.signal === cancel.signal) cancel.abort(reason)
      else {
        spec.onLine?.('stderr', `VAE device budget exceeded: ${request.media![0]}`)
        return { code: 1, tail: [] }
      }
      return { code: 0, tail: [] }
    })
    await expect(backend.generate(request, job())).rejects.toMatchObject({
      code: 'out_of_memory',
      message: expect.not.stringContaining(request.dir),
    })
    expect(gpu.leased()).toBe(false)
    await expect(backend.generate(request, job(cancel.signal))).rejects.toBe(reason)
    expect(gpu.leased()).toBe(false)
  })
})

const engine = process.env['PICREATION_PI3D_ENGINE']
const models = process.env['PICREATION_PI3D_MODELS']
const image = process.env['PICREATION_MODEL3D_IMAGE']
const keep = process.env['PICREATION_PI3D_OUTPUT']
describe.skipIf(!engine || !models || !image)('installed Pi3D.cpp', () => {
  for (const family of ['trellis2', 'pixal3d'])
    it(`renders ${family} from a real photo with embedded PBR maps`, { timeout: 1200000 }, async ({ signal }) => {
      const dir = keep ? resolve(keep, family) : await temp()
      if (keep) await mkdir(dir)
      const service = localProcesses(() => {})
      onTestFinished(() => service.close())
      const { backend, request, gpu } = await start({
        engine: resolve(engine!),
        roots: [resolve(models!)],
        input: resolve(image!),
        dir,
        service,
      })
      request.model = `pi3d:${family}`
      expect(await backend.check!(request, {})).toEqual({ ok: true })
      const made = await backend.generate(request, job(signal))
      expect(gpu.leased()).toBe(false)
      const preview = await readFile(made.outputs[0]!.file)
      expect(preview.subarray(0, 8)).toEqual(signature)
      expect([preview.readUInt32BE(16), preview.readUInt32BE(20)]).toEqual([768, 768])
      const glb = await readFile(made.mesh!)
      expect(glb.toString('ascii', 0, 4)).toBe('glTF')
      const doc = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12))) as {
        images: { mimeType: string; bufferView: number }[]
        materials: { pbrMetallicRoughness: object; normalTexture: object; occlusionTexture: object }[]
      }
      expect(doc.images).toHaveLength(3)
      for (const entry of doc.images) expect(entry).toMatchObject({ mimeType: 'image/png', bufferView: expect.any(Number) })
      expect(doc.materials[0]).toMatchObject({
        normalTexture: { index: expect.any(Number) },
        occlusionTexture: { index: expect.any(Number) },
        pbrMetallicRoughness: { baseColorTexture: { index: expect.any(Number) }, metallicRoughnessTexture: { index: expect.any(Number) } },
      })
    })
})
