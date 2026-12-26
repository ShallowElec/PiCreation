import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localProcesses } from '@picreation/kernel/testing'
import type { GenerateRequest, PluginContext, ProcessService, RunSpec } from '@picreation/plugin-api'
import { requestFor } from '@picreation/provider-kit/testing'
import { audioProblem, generateAudio } from './audioRun.ts'
import type { AudioId, AudioRun } from './audioTypes.ts'
import { executable } from './unpack.ts'

// Four mono samples at 16 kHz, with an odd-length metadata chunk and its padding before the samples.
const wav = Buffer.from(
  '524946463600000057415645666d74201000000001000100803e0000007d0000020010004a554e4b01000000000064617461080000000100020003000400',
  'hex',
)
const ok = { code: 0, tail: [] }
const fixtures = process.env.PICREATION_MEDIA_FIXTURES

async function execution(
  id: AudioId,
  input: Partial<GenerateRequest>,
  run: ProcessService['run'],
  signal = new AbortController().signal,
): Promise<AudioRun> {
  const request = await requestFor({ model: id, kind: 'video', task: 'text-to-speech', prompt: '', seed: 0, ...input })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  return {
    ctx: { process: { run }, components: { need: async () => 'ffmpeg' } } as unknown as PluginContext,
    job: { signal, credentials: {}, progress: vi.fn(), submitted: vi.fn() },
    id,
    request,
    model: join(request.dir, 'model.gguf'),
    command: executable(join(request.dir, 'cli'), 'audio-cpp'),
    device: 'cpu',
  }
}

function arg(args: string[], flag: string) {
  const index = args.indexOf(flag)
  if (index < 0) throw new Error(`Missing ${flag}`)
  return args[index + 1]!
}

it.each([
  ['kokoro', '你好', 'auto', 'kokoro_tts', '--voice-id', 'zf_xiaobei'],
  ['kokoro', 'Hello', undefined, 'kokoro_tts', '--voice-id', 'af_heart'],
  ['kokoro', '你好', 'zm_yunxi', 'kokoro_tts', '--voice-id', 'zm_yunxi'],
  ['qwen3-tts', '你好', undefined, 'qwen3_tts', '--request-option', 'voice_id=vivian'],
  ['qwen3-tts', 'Hello', 'auto', 'qwen3_tts', '--request-option', 'voice_id=ryan'],
  ['qwen3-tts', 'Hello', 'Serena', 'qwen3_tts', '--request-option', 'voice_id=serena'],
] as const)(
  'narrates with %s in a preset voice, returning the WAV length rather than that of the video (%s, %s)',
  async (id, prompt, voice, family, flag, expected) => {
    const calls: RunSpec[] = []
    const e = await execution(id, { prompt, duration: 4, ...(voice && { params: { voice } }) }, async (spec) => {
      calls.push(spec)
      await writeFile(arg(spec.args, '--out'), wav)
      return ok
    })
    e.device = 'metal'
    const made = await generateAudio(e)
    const { args } = calls[0]!
    expect(arg(args, '--task')).toBe('tts')
    expect(arg(args, '--family')).toBe(family)
    expect(arg(args, '--backend')).toBe('metal')
    expect(arg(args, '--text')).toBe(prompt)
    expect(arg(args, flag)).toBe(expected)
    expect(arg(args, '--seed')).toBe('0')
    expect(args).not.toContain('--voice-ref')
    expect(made).toMatchObject({ seed: 0, outputs: [{ kind: 'audio', mime: 'audio/wav', duration: 4 / 16000 }] })
    expect(await readdir(e.request.dir)).toEqual([basename(made.outputs[0]!.file)])
  },
)

it.each([
  ['kokoro', 'text-to-speech'],
  ['qwen3-tts', 'text-to-speech'],
  ['controlfoley', 'video-to-audio'],
  ['dbs-tiger', 'isolate-speech'],
  ['overtone', 'restore-audio'],
] as const)('checks a %s video plan before it has inputs but never runs it without them', async (id, task) => {
  const run = vi.fn<ProcessService['run']>()
  const e = await execution(id, { task }, run)
  expect(audioProblem(id, e.request)).toBeUndefined()
  expect(audioProblem(id, { ...e.request, task: 'video-upscale' })).toBeTruthy()
  await expect(generateAudio(e)).rejects.toMatchObject({ code: 'invalid_input' })
  expect(run).not.toHaveBeenCalled()
})

it('rejects mismatched voices, reference recordings and unsupported input before starting a model', async () => {
  const { request } = await execution('kokoro', { prompt: '你好' }, vi.fn())
  expect(audioProblem('kokoro', { ...request, params: { voice: 'vivian' } })).toContain('音色')
  expect(audioProblem('qwen3-tts', { ...request, media: ['voice.wav'] })).toContain('参考音频')
  expect(audioProblem('kokoro', { ...request, prompt: 'a\0b' })).toContain('空字符')
  expect(audioProblem('controlfoley', { ...request, task: 'video-to-audio', duration: 0.5 })).toContain('0.64')
})

it.each([
  ['std::bad_alloc', 'out_of_memory'],
  ['Could not load eSpeak-ng', 'missing_runtime'],
  ['unexpected failure', 'engine_error'],
] as const)('classifies %s without disclosing the private script or retaining partial output', async (reason, code) => {
  const prompt = 'private script\nsecond line'
  const run = vi.fn<ProcessService['run']>(async ({ args, onLine }) => {
    await writeFile(arg(args, '--out'), wav)
    onLine?.('stdout', prompt)
    onLine?.('stderr', `${reason}: ${prompt}`)
    return { code: 1, tail: [prompt] }
  })
  const e = await execution('kokoro', { prompt }, run)
  const error = await generateAudio(e).catch((error: unknown) => error)
  expect(error).toMatchObject({ code, message: expect.not.stringMatching(/private script|second line/) })
  expect(error).not.toHaveProperty('said')
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ signal: e.job.signal, log: { skip: true } }))
  expect(await readdir(e.request.dir)).toEqual([])
})

it('does not publish a truncated WAV even if the engine exited successfully', async () => {
  const e = await execution('kokoro', { prompt: '你好' }, async ({ args }) => {
    await writeFile(arg(args, '--out'), wav.subarray(0, -1))
    return ok
  })
  await expect(generateAudio(e)).rejects.toMatchObject({ code: 'invalid_output' })
  expect(await readdir(e.request.dir)).toEqual([])
})

it.each([
  ['dbs-tiger', 'isolate-speech', 'sep', 'dbs', '44100', '1'],
  ['overtone', 'restore-audio', 's2s', 'overtone', '48000', '2'],
] as const)('decodes the audio track for %s and keeps only the requested sound', async (id, task, mode, family, rate, channels) => {
  const calls: RunSpec[] = []
  const e = await execution(id, { task, media: ['clip.mp4'] }, async (spec) => {
    calls.push(spec)
    const { args } = spec
    if (spec.command === 'ffmpeg') await writeFile(args.at(-1)!, wav)
    else if (args.includes('--out-dir')) {
      const dir = arg(args, '--out-dir')
      await writeFile(join(dir, 'music.wav'), 'other stem')
      await writeFile(join(dir, 'sfx.wav'), 'other stem')
      await writeFile(join(dir, 'speech.wav'), wav)
    } else await writeFile(arg(args, '--out'), wav)
    return ok
  })
  const { outputs } = await generateAudio(e)
  const decode = calls[0]!.args
  const cli = calls[1]!.args
  expect(arg(decode, '-map')).toBe('0:a:0')
  expect(arg(decode, '-ar')).toBe(rate)
  expect(arg(decode, '-ac')).toBe(channels)
  expect(arg(cli, '--task')).toBe(mode)
  expect(arg(cli, '--family')).toBe(family)
  expect(arg(cli, '--audio')).toBe(decode.at(-1))
  expect(await readFile(outputs[0]!.file)).toEqual(wav)
  expect(await readdir(e.request.dir)).toEqual([basename(outputs[0]!.file)])
})

it('uses video-only ControlFoley conditioning without a built-in video decoder and removes frames on cancellation', async () => {
  const cancel = new AbortController()
  const reason = new Error('cancelled')
  const calls: RunSpec[] = []
  const run: ProcessService['run'] = async (spec) => {
    calls.push(spec)
    if (spec.command === 'ffmpeg') {
      for (let i = 1; i <= 30; ++i) await writeFile(spec.args.at(-1)!.replace('%08d', String(i).padStart(8, '0')), '')
    } else cancel.abort(reason)
    return ok
  }
  const e = await execution('controlfoley', { task: 'video-to-audio', media: ['clip.mp4'] }, run, cancel.signal)
  await expect(generateAudio(e)).rejects.toBe(reason)
  const decode = calls[0]!.args
  expect(arg(decode, '-vf')).toContain('fps=30')
  expect(calls[1]!.args).toEqual(expect.arrayContaining(['gen', 'controlfoley', `video_file=${dirname(decode.at(-1)!)}`, 'duration_sec=1']))
  expect(calls[1]!.args).not.toContain('--text')
  expect(calls.map((call) => call.log?.skip)).toEqual([true, true])
  expect(await readdir(e.request.dir)).toEqual([])
})

it.skipIf(!fixtures)('prepares a 25 fps clip for ControlFoley’s 30 fps directory reader with real FFmpeg', async ({ signal }) => {
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const calls: RunSpec[] = []
  let frames: string[] = []
  const run: ProcessService['run'] = async (spec) => {
    if (spec.command === 'ffmpeg') return processes.run(spec)
    calls.push(spec)
    const source = spec.args.find((value) => value.startsWith('video_file='))!
    frames = (await readdir(source.slice('video_file='.length))).sort()
    await writeFile(arg(spec.args, '--out'), wav)
    return ok
  }
  const e = await execution('controlfoley', { task: 'video-to-audio', prompt: 'wind' }, run, signal)
  const clip = join(e.request.dir, 'video.mp4')
  const args = ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=25:duration=0.8', '-c:v', 'mpeg4', clip]
  expect((await processes.run({ name: 'FFmpeg', command: 'ffmpeg', args, signal, log: { skip: true } })).code).toBe(0)
  e.request.media = [clip]
  await generateAudio(e)
  expect(frames).toHaveLength(24)
  expect(frames.at(-1)).toBe('00000024.png')
  expect(calls[0]!.args).toContain('duration_sec=0.8')
  expect(arg(calls[0]!.args, '--text')).toBe('wind')
})

it.skipIf(!fixtures)(
  'synthesizes Chinese with Kokoro and extracts and restores speech from a short video on CPU',
  async ({ signal }) => {
    const processes = localProcesses(() => {})
    onTestFinished(() => processes.close())
    const render = async (id: AudioId, model: string, input: Partial<GenerateRequest>) => {
      const e = await execution(id, input, processes.run, signal)
      e.command = executable(join(fixtures!, 'cli'), 'audio-cpp')
      e.model = join(fixtures!, model)
      const [out] = (await generateAudio(e)).outputs
      if (out?.kind !== 'audio') throw new Error('No audio')
      return out
    }
    const speech = await render('kokoro', 'kokoro-82m-q8_0.gguf', { prompt: '你好，世界。' })
    expect(speech.duration).toBeGreaterThan(0.5)
    const clip = join(dirname(speech.file), 'clip.mkv')
    // A real speech track with a narrower bandwidth than either audio model takes.
    // prettier-ignore
    const args = [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=size=64x64:rate=25:duration=1', '-i', speech.file,
    '-t', '0.8', '-c:v', 'mpeg4', '-af', 'apad', '-c:a', 'pcm_s16le', '-ar', '16000', clip,
  ]
    expect((await processes.run({ command: 'ffmpeg', name: 'FFmpeg', args, signal, log: { skip: true } })).code).toBe(0)
    for (const [id, task, model, channels, rate] of [
      ['dbs-tiger', 'isolate-speech', 'dbs-tiger-dnr-f32.gguf', 1, 44100],
      ['overtone', 'restore-audio', 'overtone-small-f16.gguf', 2, 48000],
    ] as const) {
      const out = await render(id, model, { task, media: [clip] })
      const bytes = await readFile(out.file)
      expect(out.duration).toBeCloseTo(0.8, 2)
      expect(bytes.readUInt16LE(22)).toBe(channels)
      expect(bytes.readUInt32LE(24)).toBe(rate)
      expect(bytes.subarray(44).some((byte) => byte !== 0)).toBe(true)
      expect(await readdir(dirname(out.file))).toEqual([basename(out.file)])
    }
  },
  60_000,
)
