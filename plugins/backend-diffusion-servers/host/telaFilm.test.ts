import type * as Fs from 'node:fs'
import { readdir, readFile, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { JobContext, ModelEntry, PluginContext, RunSpec } from '@picreation/plugin-api'
import { requestFor } from '@picreation/provider-kit/testing'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { filmBundles, type FilmSpec } from './filmModels.ts'
import { TELA_VERSION } from './release.ts'
import { TelaFilm } from './telaFilm.ts'

// Only the library's file records are needed for validation, not 43 GB of protected weights.
const index = vi.hoisted(() => new Map<string, { size: number; mtimeMs: number }>())
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof Fs>()
  return {
    ...fs,
    statSync(path: string, options: object) {
      const entry = index.get(path)
      return entry ? { ...entry, isFile: () => true } : fs.statSync(path, options)
    },
  }
})
afterEach(() => index.clear())
const root = resolve('import')
const dir = resolve('downloads')
const pika = 'loras/pika_h3_flex_ref2va_v1_bf16.safetensors'
const edit = 'diffusion_models/viggle-remake-edit-int4.safetensors'
function library() {
  const item = (file: string, size: number, sha256: string): ModelEntry => {
    const path = join(root, file)
    index.set(path, { size, mtimeMs: 1234 })
    return {
      path,
      sha256,
      modified: 1234,
      size,
      id: `sha256:${sha256}`,
      kind: 'model',
      downloaded: false,
      source: {},
      format: 'safetensors',
      copies: [],
      card: { name: basename(file) },
    }
  }
  const files = [
    item(edit, 11773627872, '0b8663f2fd88393a99b092623c345a981cc7efff87405febd55e426e20a6a83f'),
    item(
      'diffusion_models/minimax-h3-ref2va-int4.safetensors',
      11773627872,
      'f058e417066074ff6d523c7ccfc839a5766b7721a78629d539b4881b71acff17',
    ),
    item(pika, 1956172304, 'de3745ceb7d8d5c20898dd8fa3a05f1c0b00089ccd55297b2a8bab95c766b0e0'),
    item(
      'text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors',
      14725124160,
      '55aa13b2a012ca32f09f1c898e93f66344f3b897559068d11733dabff6ac0a6b',
    ),
    item(
      'vae/minimax_h3_video_vae_int8_convrot.safetensors',
      2811065184,
      '52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e',
    ),
    item('vae/minimax_h3_audio_vae_fp32.safetensors', 605254808, '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48'),
  ]
  return { dir, files, list: () => files }
}

it('requires local imports, full digest identity and one model root; an app download, a renamed swap, or a replaced file cannot qualify', () => {
  const lib = library()
  const missing = () => filmBundles(lib).map((b) => b.model.lacking ?? [])
  expect(missing()).toEqual([[], []])
  const viggle = lib.files[0]!
  viggle.downloaded = true
  expect(missing()).toEqual([[], [basename(edit)]])
  viggle.downloaded = false
  viggle.sha256 = 'b1a22f70f03cfa7f8f5337f7c1eba2e3d8431f0994aef27c4d0aa9eba35090de'
  const moved = lib.files[2]!
  moved.path = resolve('another', pika)
  index.set(moved.path, { size: moved.size, mtimeMs: moved.modified })
  expect(missing()).toEqual([[basename(pika)], [basename(edit)]])
  index.get(lib.files[3]!.path)!.mtimeMs++
  expect(missing().every((names) => names.includes(basename(lib.files[3]!.path)))).toBe(true)
})

const masked: FilmSpec = { kind: 'videoEdit', mode: 'repair', strength: 0.65, grow: 4, feather: 11, invert: true }
async function setup(spec: FilmSpec, sound = true, consent = true) {
  const models = library()
  const calls: RunSpec[] = []
  const ask = vi.fn(async (_question: Parameters<PluginContext['ask']>[0]) => consent)
  const abort = new AbortController()
  const job: JobContext = { signal: abort.signal, credentials: {}, progress: vi.fn(), submitted: vi.fn() }
  const error = new Error('stop at native render')
  const ctx = {
    dataDir: dir,
    models,
    ask,
    components: { need: async () => resolve('ffmpeg') },
    process: {
      run: async (command: RunSpec) => {
        calls.push(command)
        if (command.args.includes('--help')) {
          command.onLine?.('stdout', `sfumato tela ${TELA_VERSION} (abi v1)`)
          command.onLine?.(
            'stdout',
            '--canvas --mask --diff-diffusion --facefix --dub --audio --remake --pins --knots --offline --metadata',
          )
        } else if (command.command.endsWith('ffprobe')) {
          const still = command.args.at(-1)!.endsWith('.png')
          const audio = sound && !still
          const streams = [
            { index: 0, codec_type: 'video', codec_name: still ? 'png' : 'h264', width: 320, height: 192, avg_frame_rate: '24/1' },
          ]
          const packets = Array.from({ length: still ? 1 : 73 }, (_, n) => ({ stream_index: 0, pts_time: String(n / 24) }))
          command.onLine?.(
            'stdout',
            JSON.stringify({
              format: { format_name: still ? 'png_pipe' : 'mov,mp4' },
              streams: [
                ...streams,
                ...(audio
                  ? [{ index: 1, codec_type: 'audio', codec_name: 'aac', duration: '3.04', channels: 2, sample_rate: '48000' }]
                  : []),
              ],
              packets: [...packets, ...(audio ? [{ stream_index: 1, pts_time: '0' }] : [])],
            }),
          )
        } else if (command.args.includes('-encoders')) {
          command.onLine?.('stdout', ' V....D h264_nvenc  NVIDIA NVENC H.264 encoder')
        } else if (command.args[0] === 'render') {
          abort.abort(error)
        }
        return { code: 0, tail: [] }
      },
    },
  } as unknown as PluginContext
  const film = new TelaFilm(
    ctx,
    {
      dir: resolve('tela'),
      version: TELA_VERSION,
      build: { variant: 'cu128', device: 'cuda:2', note: '', files: [], recommended: true, tip: '' },
    },
    16384,
  )
  const model = film.models().find((m) => m.creative?.studio?.kind === spec.kind)!.id
  const other = spec.kind === 'remake' ? spec.frames.map((f) => resolve(`pin${f}.png`)) : spec.mode === 'dub' ? [] : [resolve('matte.mp4')]
  const request = await requestFor({
    model,
    kind: 'video',
    width: 320,
    height: 192,
    duration: 73 / 24,
    fps: 24,
    media: [resolve('source.mp4'), ...other],
    prompt: 'private area',
    creation: { studio: spec },
  })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  return { calls, film, ask, request, error, job, models }
}

it('checks a plan without reading placeholders or requesting consent, then refuses an unconfirmed run before rendering', async () => {
  const { calls, film, ask, request, job } = await setup(masked, true, false)
  await film.check({ ...request, planning: true, media: ['', ''] })
  expect(calls.map((c) => c.args)).toEqual([['render', '--help']])
  expect(ask).not.toHaveBeenCalled()
  await expect(film.prepare(request, job, 19)).rejects.toThrow('未运行')
  expect(ask.mock.calls[0]![0].message).toMatch(/欧盟、英国、韩国和美国.*MiniMaxAI\/MiniMax-H3.*LICENSE/)
  expect(calls.some((c) => c.args.includes('--prompt'))).toBe(false)
})

it('rechecks files after consent and refuses a bundle which disappeared in the GPU queue', async () => {
  const { film, request, job, models, calls } = await setup(masked)
  const run = await film.prepare(request, job, 12)
  models.files.pop()
  await expect(run()).rejects.toThrow('导入文件夹')
  expect(calls.some((c) => c.args.includes('--prompt'))).toBe(false)
})

it.each([
  [{ kind: 'remake', frames: [72, 72] }, /关键帧/],
  [{ kind: 'remake', frames: [73] }, /关键帧/],
  [{ ...masked, mode: 'dub', lock: [0, 73 / 24] }, /锁定/],
  [{ ...masked, mode: 'dub', lock: [0.5, 1] }, /原片音轨/],
  [{ ...masked, lock: [0.5, 1] }, /对白/],
] satisfies [FilmSpec, RegExp][])('rejects incompatible parameters before asking to run: %o', async (spec, reason) => {
  const { film, request, job, ask } = await setup(spec, false)
  await expect(film.check(request)).rejects.toThrow(reason)
  await expect(film.prepare(request, job, 7)).rejects.toThrow(reason)
  expect(ask).not.toHaveBeenCalled()
})

it.each([
  [
    masked,
    true,
    ['--facefix', '--diff-diffusion', 'auto', '--denoise', '0.65', `${resolve('matte.mp4')}:invert:grow=4:feather=11`, 'forced'],
  ],
  [{ ...masked, mode: 'paint', feather: 0, grow: 0, invert: false }, false, ['--canvas', resolve('matte.mp4'), 'none']],
  [{ ...masked, mode: 'dub', lock: [0.4, 2.8] }, true, ['--dub', 'forced:0.4s-2.8s']],
  [{ ...masked, mode: 'dub' }, false, ['--dub', 'generate']],
  [
    { kind: 'remake', frames: [0, 72] },
    true,
    ['--pins', '0,72', 'viggle-remake-edit-int4.safetensors', '1.0,0.983607,0.96,0.923077,0.857143,0.705882,0.0'],
  ],
] satisfies [FilmSpec, boolean, string[]][])(
  'conditions on the ordered local assets, suppresses metadata, and cleans up a cancelled %o',
  async (spec, sound, tokens) => {
    const { film, request, job, error, calls } = await setup(spec, sound)
    const run = await film.prepare(request, job, 7)
    await expect(run()).rejects.toBe(error)
    const cli = calls.at(-1)!
    expect(cli.log?.skip).toBe(true)
    expect(cli.args).toEqual(expect.arrayContaining(['--offline', '--models', root, '--frames', '73', '--size', '320x192', ...tokens]))
    expect(cli.args[cli.args.indexOf('--metadata') + 1]).toBe('none')
    expect(cli.args.flatMap((arg, i) => (arg === '--ref' ? [cli.args[i + 1]] : []))).toEqual(spec.kind === 'remake' ? request.media : [])
    const paint = spec.kind === 'videoEdit' && spec.mode !== 'dub'
    expect(cli.args.filter((a) => ['--denoise', '--canvas', '--mask'].includes(a))).toEqual(
      paint ? ['--canvas', '--mask', '--denoise'] : [],
    )
    expect(cli.args.includes('--facefix')).toBe(spec.kind === 'videoEdit' && spec.mode === 'repair')
    expect(cli.args.join(' ')).not.toContain(request.prompt)
    await expect(readFile(cli.args[cli.args.indexOf('--prompt') + 1]!.slice(1))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(request.dir)).toEqual([])
  },
)
