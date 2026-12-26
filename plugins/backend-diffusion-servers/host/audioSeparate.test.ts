import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { ModelEntry, PluginContext, RunSpec } from '@picreation/plugin-api'
import { requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { run, studioDevice } from './audioRun.ts'
import { samChoices, samProblem, type SamRun } from './audioSam.ts'
import { finishPair, inspectRecording, prepareRecording, separateAudio } from './audioSeparate.ts'
import { AUDIO_VERSION } from './release.ts'
import { executable } from './unpack.ts'
import { wavDuration } from './wav.ts'

const fixtures = process.env.PICREATION_MEDIA_FIXTURES
const cli = process.env.PICREATION_SAM_CLI ?? (fixtures && executable(join(fixtures, 'cli'), 'audio-cpp'))
const weights = process.env.PICREATION_SAM_WEIGHTS
const anchors = [
  { start: 0.24, end: 0.48, positive: true },
  { start: 0.4, end: 0.6, positive: false },
]

async function execution(signal: AbortSignal, visual: 'none' | 'image' | 'video' = 'none') {
  const request = await requestFor({
    model: 'sam-audio-small-q8-0',
    kind: 'audio',
    duration: 0.8,
    seed: 0,
    prompt: 'high pitched tone',
    creation: { studio: { kind: 'separate', visual, anchors } },
  })
  const processes = localProcesses(() => {})
  const work = join(request.dir, 'staging')
  await mkdir(work)
  onTestFinished(async () => {
    await processes.close()
    await rm(request.dir, { recursive: true, force: true })
  })
  const entries: ModelEntry[] = []
  const ctx = {
    process: processes,
    components: { need: async () => 'ffmpeg' },
    models: { dir: join(request.dir, 'models'), list: () => entries },
  } as unknown as PluginContext
  const e: SamRun = {
    id: 'sam-audio',
    request,
    ctx,
    model: weights ?? '',
    command: cli ?? '',
    device: 'cpu',
    job: { signal, progress: vi.fn(), submitted: vi.fn(), credentials: {} },
  }
  const ffmpeg = async (...args: string[]) => {
    const result = await processes.run({
      name: 'FFmpeg',
      command: 'ffmpeg',
      signal,
      log: { skip: true },
      args: ['-nostdin', '-v', 'error', ...args],
    })
    expect(result.code, result.tail.join('\n')).toBe(0)
  }
  return { e, ffmpeg, work, entries }
}

it('refuses out-of-track, invalid and sub-frame spans instead of silently dropping them', async ({ signal }) => {
  const { e } = await execution(signal)
  const request = { ...e.request, media: ['plan'] }
  expect(samProblem(request, true)).toBeUndefined()
  for (const [start, end] of [
    [-1, 0.3],
    [0.8, 0.9],
    [0.2, 0.2],
    [0.201, 0.202],
    [0, NaN],
  ]) {
    const mark = { start: start!, end: end!, positive: false }
    expect(samProblem({ ...request, creation: { studio: { kind: 'separate', visual: 'none', anchors: [mark] } } }, true)).toContain('标记')
  }
})

it('reports the missing video runtime without leaking prompts or paths, and never retries without conditioning', async ({ signal }) => {
  const { e } = await execution(signal, 'video')
  const invoke = vi.fn(async (spec: RunSpec) => {
    spec.onLine?.('stderr', `Video decoding requires FFmpeg 6+ shared libraries: ${e.request.prompt} ${e.request.dir}`)
    return { code: 1, tail: [e.request.prompt] }
  })
  const ctx = { ...e.ctx, process: { ...e.ctx.process, run: invoke } }
  const error = await run({ ...e, ctx }, ['--text', e.request.prompt]).catch((error: Error) => error)
  expect(error).toMatchObject({ code: 'missing_runtime', message: expect.stringMatching(/FFmpeg 6\+.*首帧蒙版/) })
  expect(String(error)).not.toContain(e.request.prompt)
  expect(String(error)).not.toContain(e.request.dir)
  expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ log: { skip: true }, signal }))
})

it.skipIf(!cli)('probes offline SAM separation and the selected device on the actual portable CLI without weights', async ({ signal }) => {
  const { e } = await execution(signal)
  expect(await studioDevice(e, signal)).toMatchObject({ backend: 'cpu', index: 0 })
  await expect(studioDevice({ ...e, device: 'missing' }, signal)).rejects.toMatchObject({ code: 'missing_runtime' })
})

async function videoFixture(signal: AbortSignal, visual: 'image' | 'video') {
  const fixture = await execution(signal, visual)
  const { e, ffmpeg } = fixture
  const clip = join(e.request.dir, 'original.mp4')
  const mask = join(e.request.dir, visual === 'image' ? 'mask.png' : 'mask.mp4')
  const video = ['-c:v', 'mpeg4', '-q:v', '2']
  // Lossless sound starts 0.2 s after frame zero and ends 0.2 s before the final frame.
  await ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=red:size=96x64:rate=25:duration=0.8',
    '-itsoffset',
    '0.2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1400:sample_rate=48000:duration=0.4',
    ...video,
    '-c:a',
    'pcm_s16le',
    '-f',
    'mov',
    clip,
  )
  const boxes =
    "drawbox=x=0:y=0:w=48:h=64:color=white:t=fill:enable='lt(t,0.4)',drawbox=x=48:y=0:w=48:h=64:color=white:t=fill:enable='gte(t,0.4)'"
  await ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=black:size=96x64:rate=25:duration=0.8',
    '-vf',
    boxes,
    ...(visual === 'image' ? ['-frames:v', '1', '-update', '1'] : video),
    mask,
  )
  e.request.media = [clip, mask]
  return fixture
}

for (const visual of ['image', 'video'] as const)
  it.skipIf(!cli)(`applies a ${visual} mask to original RGB with real FFmpeg and aligns audio, anchors and frames`, async ({ signal }) => {
    const { e, ffmpeg, work } = await videoFixture(signal, visual)
    const recording = await inspectRecording(e, signal)
    const { args, duration } = await prepareRecording(e, work, recording)
    expect(duration).toBe(0.8)
    expect(args).toContain('anchors=[["+",0.24,0.48],["-",0.4,0.6]]')
    const bytes = await readFile(args[args.indexOf('--audio') + 1]!)
    const pcm = bytes.subarray(bytes.indexOf('data') + 8)
    expect(pcm.length).toBe(48000 * 0.8 * 2)
    expect(pcm.subarray(0, 9600 * 2).every((b) => b === 0)).toBe(true)
    expect(pcm.subarray(9600 * 2, 9800 * 2).some((b) => b !== 0)).toBe(true)
    expect(pcm.subarray(28800 * 2).every((b) => b === 0)).toBe(true)
    const option = `reference_${visual}_file=`
    const ref = args.find((arg) => arg.startsWith(option))!.slice(option.length)
    const raw = join(work, 'scene.rgb')
    await ffmpeg('-i', ref, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough', raw)
    const data = await readFile(raw)
    const pixel = (frame: number, x: number) => {
      const at = ((frame * 336 + 168) * 336 + x) * 3
      return Array.from(data.subarray(at, at + 3))
    }
    expect(data.length / (336 * 336 * 3)).toBe(visual === 'image' ? 1 : 20)
    expect(pixel(0, 84)[0]).toBeGreaterThan(220)
    expect(pixel(0, 84)[1]).toBeLessThan(10)
    expect(Math.max(...pixel(0, 252))).toBeLessThan(10)
    const [frame, visible, hidden] = visual === 'video' ? ([12, 252, 84] as const) : ([0, 84, 252] as const)
    expect(pixel(frame, visible)[0]).toBeGreaterThan(220)
    expect(Math.max(...pixel(frame, hidden))).toBeLessThan(10)
  })

it.skipIf(!cli)('rejects a silent video or an out-of-sync mask before inference', async ({ signal }) => {
  const { e, ffmpeg } = await videoFixture(signal, 'video')
  const [clip, mask] = e.request.media!
  e.request.media = [mask!, clip!]
  await expect(inspectRecording(e, signal)).rejects.toThrow('音轨')
  const short = join(e.request.dir, 'short.mp4')
  await ffmpeg('-i', mask!, '-t', '0.2', '-c:v', 'mpeg4', short)
  e.request.media = [clip!, short]
  await expect(inspectRecording(e, signal)).rejects.toThrow('时长')
})

it.skipIf(!cli)(
  'uses the exact decoded sample count, trims codec padding on both ordered stems and refuses a broken pair',
  async ({ signal }) => {
    const { e, ffmpeg, work } = await execution(signal)
    const source = join(e.request.dir, 'source.wav')
    await ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=1200:sample_rate=48000:duration=0.755', source)
    e.request.media = [source]
    e.request.duration = 0.755
    const { args, duration } = await prepareRecording(e, work, await inspectRecording(e, signal))
    expect(duration).toBe(0.755)
    expect(args.some((arg) => arg.startsWith('reference_'))).toBe(false)
    const target = join(work, 'target.wav')
    const residual = join(work, 'residual.wav')
    await ffmpeg('-i', source, '-af', 'apad=whole_len=36480', target)
    await expect(finishPair(e, 'ffmpeg', work, e.request.dir, duration)).rejects.toMatchObject({ code: 'invalid_output' })
    await writeFile(residual, (await readFile(target)).subarray(0, -1))
    await expect(finishPair(e, 'ffmpeg', work, e.request.dir, duration)).rejects.toMatchObject({ code: 'invalid_output' })
    await ffmpeg('-y', '-i', target, '-af', 'volume=0', residual)
    const pair = await finishPair(e, 'ffmpeg', work, e.request.dir, duration)
    expect(pair.map((o) => basename(o.file))).toEqual(['target.wav', 'residual.wav'])
    for (const o of pair) {
      expect(await wavDuration(o.file)).toBe(duration)
      const bytes = await readFile(o.file)
      expect(bytes.readUInt16LE(22)).toBe(1)
      expect(bytes.readUInt32LE(24)).toBe(48000)
      expect(bytes.subarray(bytes.indexOf('data') + 8).some((b) => b !== 0)).toBe(o === pair[0])
    }
  },
)

it.skipIf(!cli || !weights)(
  'separates on CPU with an explicitly supplied verified GGUF, text, time hints and masked video',
  async ({ signal }) => {
    const { e, entries } = await videoFixture(signal, 'video')
    const info = await stat(e.model)
    const hash = createHash('sha256')
    for await (const part of createReadStream(e.model, { signal })) hash.update(part)
    const sha256 = hash.digest('hex')
    entries.push({
      id: `sha256:${sha256}`,
      kind: 'other',
      format: 'gguf',
      path: e.model,
      copies: [],
      size: info.size,
      modified: info.mtimeMs,
      downloaded: false,
      sha256,
      source: {},
      card: { name: basename(e.model) },
    })
    const choice = samChoices(entries, e.ctx.models.dir, e.device, AUDIO_VERSION).find((m) => m.file === e.model)
    if (!choice) throw new Error('The provided weights are not a supported SAM Audio digest')
    e.request.model = choice.id
    const made = await separateAudio(e)
    expect(made.seed).toBe(0)
    expect(made.outputs.map((o) => basename(o.file))).toEqual(['target.wav', 'residual.wav'])
    for (const o of made.outputs) expect(await wavDuration(o.file)).toBe(0.8)
    expect((await readdir(dirname(made.outputs[0]!.file))).sort()).toEqual(['residual.wav', 'target.wav'])
    expect(await readFile(made.outputs[0]!.file)).not.toEqual(await readFile(made.outputs[1]!.file))
  },
  300_000,
)
