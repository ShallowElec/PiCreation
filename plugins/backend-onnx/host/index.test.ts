import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, ModelEntry, PluginContext, StudioSpec } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activate } from './index.ts'
import { MODELS } from './models.ts'
import { verify } from './studio.ts'

/**
 * The environment's Python, as a fake server: it notes in notes.txt each start, with its environment, and each task's
 * request. It answers a task with a picture's size, or as the task's `say` tells it: it exits, sends that error, or for
 * `wait` sends nothing until the task is cancelled.
 */
const FAKE_PYTHON = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const note = (line) => fs.appendFileSync(path.join(__dirname, '..', 'notes.txt'), line + '\\n')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
note('start ' + path.basename(__dirname))
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'cancel') {
    send({ id: params.id, error: { code: 'cancelled', message: 'cancelled' } })
    return send({ id, result: {} })
  }
  if (params.say === 'exit') process.exit(1)
  if (params.say === 'wait') return
  if (params.say) return send({ id, error: { code: params.say, message: 'decoder.onnx: bad file' } })
  note(JSON.stringify({ method, params }))
  send({ id, result: { width: 640, height: 480 } })
})
`

let dir = ''
let processes = localProcesses(() => {})
const pythonIn = (env: string) => join(dir, env, 'python')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'onnx-backend-'))
  for (const env of ['env-a', 'env-b']) {
    await mkdir(dirname(pythonIn(env)))
    await writeFile(pythonIn(env), FAKE_PYTHON, { mode: 0o755 })
  }
})

afterEach(async () => {
  vi.useRealTimers()
  await processes.close()
  processes = localProcesses(() => {})
  await rm(dir, { recursive: true, force: true })
})

const ffmpeg = process.env.PICREATION_FFMPEG ?? 'ffmpeg'
const [sam, birefnet, lama, depth, edge, live] = MODELS.map((m) => ({
  architecture: m.id,
  path: `/models/${m.id}`,
  card: { name: m.name, licence: m.licence },
}))

/** The environment as the kernel gives it: its Python, or why there is none; `change` is the kernel saying it changed. */
interface Env {
  python: string | Error
  change(): void
}
const installed = (): Env => ({ python: pythonIn('env-a'), change: () => {} })

/** The backend the plugin registers over `library` and `env`, once it has looked at `env`, and what it names in the library. */
async function backend(env: Env, library: Partial<ModelEntry>[] = [sam!]) {
  let registered: Backend | null = null
  const register = vi.fn(() => Promise.resolve())
  const context = {
    log: () => {},
    backends: { register: (b: Backend) => (registered = b) },
    models: { dir, list: () => library, onChange: () => () => {}, register, classify: () => {} },
    downloads: { list: () => [], onProgress: () => () => {} },
    process: processes,
    components: { need: () => Promise.resolve(ffmpeg) },
    python: {
      ready: () => (env.python instanceof Error ? Promise.reject(env.python) : Promise.resolve(env.python)),
      onChange: (_: string, listener: () => void) => {
        env.change = listener
        return () => {}
      },
    },
  }
  activate(context as unknown as PluginContext)
  const b = registered! as Backend
  await vi.waitFor(() => expect(b.catalog().problem).not.toBe('正在检查 ONNX Runtime 运行环境'))
  return { b, register }
}

/** Has `b` select an object, with a server that answers as `say` tells it. */
const select = (b: Backend, say?: string, signal = new AbortController().signal) =>
  b.generate(
    {
      task: 'segment',
      model: sam!.path,
      media: ['/in.png'],
      dir,
      params: { points: [], ...(say && { say }) },
    } as unknown as GenerateRequest,
    { signal, credentials: {}, progress: () => {}, submitted: () => {} },
  )
const noted = async () => (await readFile(join(dir, 'notes.txt'), 'utf8')).trim().split('\n')
const starts = async () => (await noted()).filter((line) => line.startsWith('start'))

describe('on a system', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform)
    vi.restoreAllMocks()
  })

  it.each<[string, NodeJS.Platform, { release?: string; glibc?: string }, string | undefined]>([
    ['macOS 13 needs a newer one', 'darwin', { release: '22.6.0' }, '需要 macOS 14'],
    ['macOS 14 has a build', 'darwin', { release: '23.0.0' }, undefined],
    ['Linux with musl has none', 'linux', {}, '不支持此系统'],
    ['Linux with glibc has a build', 'linux', { glibc: '2.39' }, undefined],
    ['Windows has a build', 'win32', {}, undefined],
  ])('%s, and one without is never offered its download', async (_, on, { release = '6.8.0', glibc }, why) => {
    Object.defineProperty(process, 'platform', { value: on })
    vi.spyOn(os, 'release').mockReturnValue(release)
    vi.spyOn(process.report, 'getReport').mockReturnValue({ header: { glibcVersionRuntime: glibc } })
    const { b } = await backend({ python: new Error('未安装运行环境'), change: () => {} })
    expect([b.library!.state().unsupported, b.catalog().problem]).toEqual([why, why ?? '未安装运行环境'])
  })
})

it('has the server do a task with the files of its model by part, and answers with the picture it wrote', async () => {
  const { b } = await backend(installed())
  const made = await select(b)
  expect(made).toEqual({ outputs: [{ kind: 'image', file: join(dir, 'picture.png'), mime: 'image/png', width: 640, height: 480 }] })
  expect(JSON.parse((await noted())[1]!)).toEqual({
    method: 'segment',
    params: {
      media: ['/in.png'],
      points: [],
      model: { encoder: join(sam!.path, 'sam2.1-small-encoder.onnx'), decoder: join(sam!.path, 'sam2.1-small-decoder.onnx') },
      output: join(dir, 'picture.png'),
    },
  })
})

it.each([
  ['a model that does not load', 'model', '无法加载「SAM 2.1 Small」：在「模型库」中删除后重新下载'],
  ['too little memory', 'memory', '内存不足：关闭其他程序后重试'],
  ['what has no words of its own', 'error', '处理图片时出错：重试，仍出错时在「引擎与平台」中查看 ONNX Runtime 的日志'],
  ['the server’s end', 'exit', 'ONNX Runtime 已退出'],
])('says in words what stopped a task, such as %s, and does the next', async (_, say, words) => {
  const { b } = await backend(installed())
  await expect(select(b, say)).rejects.toThrow(words)
  await expect(select(b)).resolves.toMatchObject({ outputs: [{ width: 640 }] })
})

it('says about how long a task takes, for its button and for its progress', async () => {
  const { b } = await backend(installed())
  const seconds = expect.any(Number) as number
  expect(await b.check!({ model: sam!.path } as GenerateRequest, {})).toEqual({ ok: true, seconds })
  expect(b.catalog().models).toMatchObject([{ name: 'SAM 2.1 Small', seconds }])
})

it('ends a cancelled task in the middle, with why it was called off', async () => {
  const { b } = await backend(installed())
  const cancel = new AbortController()
  const waiting = select(b, 'wait', cancel.signal)
  await select(b)
  cancel.abort(new Error('called off'))
  await expect(waiting).rejects.toThrow('called off')
  expect(await starts()).toHaveLength(1)
})

it('stops the server once it has had no task for five minutes, and starts it again for the next', async () => {
  const { b } = await backend(installed())
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const cancel = new AbortController()
  const waiting = select(b, 'wait', cancel.signal)
  await select(b)
  // One task still runs, so the time does not count yet.
  vi.advanceTimersByTime(5 * 60_000)
  cancel.abort(new Error('called off'))
  await expect(waiting).rejects.toThrow('called off')
  vi.advanceTimersByTime(5 * 60_000 - 1)
  await select(b)
  expect(await starts()).toHaveLength(1)
  vi.advanceTimersByTime(5 * 60_000)
  await select(b)
  expect(await starts()).toHaveLength(2)
})

it('starts the server with the new Python once the environment changed', async () => {
  const env = installed()
  const { b } = await backend(env)
  await select(b)
  env.python = pythonIn('env-b')
  env.change()
  await vi.waitFor(async () => {
    await select(b)
    expect(await starts()).toEqual(['start env-a', 'start env-b'])
  })
})

it.each([
  ['the environment’s own words while there is none', new Error('未安装运行环境'), [sam!], { problem: '未安装运行环境' }],
  ['no model while the library has none of its', null, [], { problem: '未找到模型：在「模型库」中下载', noModels: true }],
])('is not ready and says %s', async (_, python, library, said) => {
  const { b } = await backend({ ...installed(), ...(python && { python }) }, library)
  expect(b.catalog()).toMatchObject({ ready: false, ...said })
})

it('offers each model for its one task, at the lowest quality level', async () => {
  const { b } = await backend(installed(), [sam!, birefnet!, lama!, depth!])
  expect(b.catalog()).toMatchObject({
    ready: true,
    models: [
      { name: 'SAM 2.1 Small', tiers: ['turbo'], capabilities: ['segment'] },
      { name: 'BiRefNet Lite', tiers: ['turbo'], capabilities: ['remove-background'] },
      { name: 'LaMa', tiers: ['turbo'], capabilities: ['erase'] },
      { name: 'Depth Anything V2 Small', tiers: ['turbo'], capabilities: ['depth'] },
    ],
  })
})

it('offers each studio model only for the compatible local tools and output types', async () => {
  const { b } = await backend(installed(), [edge!, live!])
  expect(b.catalog()).toMatchObject({
    local: true,
    models: [
      { name: 'EdgeTAM', tiers: [], takes: [], capabilities: ['studio-video'], creative: { studio: { kind: 'track', maxInputs: 1 } } },
      {
        name: 'LivePortrait',
        tiers: [],
        takes: [],
        capabilities: ['studio-image', 'studio-video'],
        creative: { studio: { kind: 'portrait', video: true, maxInputs: 2 } },
      },
    ],
  })
})

const track: Extract<StudioSpec, { kind: 'track' }> = {
  kind: 'track',
  points: [{ frame: 0, x: 0.25, y: 0.5, positive: true }],
  effect: 'cutout',
  amount: 0.7,
}
const perform: Extract<StudioSpec, { kind: 'portrait' }> = {
  kind: 'portrait',
  face: [0.2, 0.1, 0.8, 0.8],
  eyes: 0,
  mouth: 0,
  smile: 0,
  pitch: 0,
  yaw: 0,
  roll: 0,
  motion: 1,
}
const studio = (spec: StudioSpec, change: Partial<GenerateRequest> = {}) =>
  ({
    model: edge!.path,
    kind: 'video',
    creation: { studio: spec },
    media: [join(dir, 'clip.webm')],
    width: 192,
    height: 128,
    duration: 1,
    fps: 3,
    dir,
    ...change,
  }) as GenerateRequest

it('refuses an incompatible model, missing foreground, invalid face, conflicting inputs and absent weights before running', async () => {
  const { b } = await backend(installed(), [edge!, live!, sam!])
  for (const [request, reason] of [
    [studio(track, { model: sam!.path }), '匹配'],
    [studio({ ...track, effect: 'caption', caption: '   ' }), '跟随文字'],
    [studio({ ...track, effect: 'caption', caption: 'x\ny' }), '跟随文字'],
    [studio({ ...track, caption: 'not active' }), '文字跟随'],
    [studio({ ...track, effect: 'tintSubject', color: '#abc' }), '颜色'],
    [studio({ ...perform, gazeY: -1.2 }, { model: live!.path, kind: 'image' }), '表情'],
    [studio({ ...track, points: [{ frame: 0, x: 0, y: 0, positive: false }, ...track.points] }), '第一帧'],
    [studio({ ...track, points: [{ frame: 1, x: 0.5, y: 0.5, positive: true }, ...track.points] }), '第一帧'],
    [studio(perform, { model: live!.path, media: ['a', 'b'] }), '框选'],
    [studio({ ...perform, face: [1, 0, 1, 1] }, { model: live!.path, kind: 'image' }), '框选'],
    [studio(track, { references: ['other.png'] }), '已确认'],
    [studio(track), '重新导入'],
    [studio(track, { planning: true }), '模型库'],
  ] as const) {
    expect(await b.check!(request, {})).toMatchObject({ ok: false, reason: expect.stringContaining(reason) })
  }
  await expect(
    b.generate(studio(track, { planning: true }), {
      signal: new AbortController().signal,
      credentials: {},
      progress: () => {},
      submitted: () => {},
    }),
  ).rejects.toThrow('已确认')
})

it('does not trust a same-sized substitution for a verified model file', async () => {
  const model = {
    ...MODELS[0]!,
    files: [{ path: 'part', name: 'part', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }],
  }
  const held = new Map<string, string>()
  const path = join(dir, 'part')
  await writeFile(path, 'abc')
  await verify(model, dir, held)
  await writeFile(`${path}.new`, 'abd')
  await rename(`${path}.new`, path)
  await expect(verify(model, dir, held)).rejects.toThrow('校验失败')
})

// Set PICREATION_EDGETAM to the downloaded model folder and PICREATION_ONNX_PYTHON to the locked environment's Python.
// No fixture, environment or weight is downloaded by this test.
const weights = process.env.PICREATION_EDGETAM
const python = process.env.PICREATION_ONNX_PYTHON
it.skipIf(!weights || !python)(
  'tracks a moving subject on the CPU, with synchronized alpha, mask, sound and reusable trajectory',
  async () => {
    const { b } = await backend({ python: python!, change: () => {} }, [{ ...edge!, path: weights! }])
    const req = studio(
      {
        ...track,
        points: [...track.points, { x: 0.39, y: 0.5, frame: 2, positive: true }, { x: 0.85, y: 0.1, frame: 2, positive: false }],
      },
      { model: weights! },
    )
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=white:s=192x128:r=3',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=48x48:r=3',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=mono',
      '-filter_complex',
      '[0:v][1:v]overlay=x=12+12*n:y=40',
      '-map',
      '2:a',
      '-t',
      '1',
      '-c:v',
      'libvpx-vp9',
      '-c:a',
      'libopus',
      req.media![0]!,
    ])
    expect(await b.check!(req, {})).toMatchObject({ ok: true })
    const progress = vi.fn()
    const made = await b.generate(req, { signal: new AbortController().signal, credentials: {}, progress, submitted: () => {} })
    const video = { kind: 'video', width: 192, height: 128, fps: 3, duration: 1, mime: 'video/webm' }
    expect(made.outputs).toMatchObject([video, video])
    const [effect, mask] = made.outputs
    const decode = (path: string, filter: string) =>
      execFileSync(ffmpeg, ['-v', 'error', '-c:v', 'libvpx-vp9', '-i', path, '-vf', filter, '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'])
    const alpha = decode(effect!.file, 'alphaextract')
    const plane = decode(mask!.file, 'format=gray')
    expect(alpha.length).toBe(192 * 128 * 3)
    expect(alpha.every((value, i) => value > 128 === plane[i]! > 128)).toBe(true)
    expect(alpha[64 * 192 + 48]).toBe(255)
    expect(alpha[0]).toBe(0)
    const sound = execFileSync(ffmpeg, ['-v', 'error', '-i', effect!.file, '-map', '0:a', '-f', 's16le', 'pipe:1'])
    expect(sound.length).toBeGreaterThan(48_000)
    expect(made.trajectory?.map((p) => p.t)).toEqual([0, 0.5, 1])
    expect(made.trajectory![2]!.x - made.trajectory![0]!.x).toBeGreaterThan(0.05)
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: '追踪主体 · 第 2 帧' }))
  },
  120_000,
)

it('gives a model’s folder its name and licence, once', async () => {
  const { register } = await backend(installed(), [{ ...sam!, card: { name: 'sam2.1-hiera-small' } }, birefnet!])
  expect(register.mock.calls).toEqual([[{ path: sam!.path, card: { name: 'SAM 2.1 Small', licence: 'Apache-2.0' } }]])
})
