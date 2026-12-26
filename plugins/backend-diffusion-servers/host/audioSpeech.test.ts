import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { ModelEntry, PluginContext, RunSpec } from '@picreation/plugin-api'
import { requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { studioDevice } from './audioRun.ts'
import { extractRecording, inspectRecording } from './audioSeparate.ts'
import { alignedWords, generateSpeech, speechModels } from './audioSpeech.ts'
import type { AudioRun, SpeechKind } from './audioTypes.ts'
import { executable } from './unpack.ts'
import { wavDuration } from './wav.ts'

const fixtures = process.env.PICREATION_MEDIA_FIXTURES
const cli = process.env.PICREATION_AUDIO_CLI ?? (fixtures && executable(join(fixtures, 'cli'), 'audio-cpp'))
const weights = { voice: process.env.PICREATION_QWEN_VOICE_DESIGN, align: process.env.PICREATION_QWEN_ALIGNER }
const ok = { code: 0, tail: [] }
const row = (word: string, start_sample: number, end_sample: number) => ({ word, start_sample, end_sample, confidence: 0 })

it('preserves the exact writing while flagging native one-tick repairs, overlaps and out-of-bounds words', () => {
  const words = alignedWords(
    [row('小', 0, 160), row('派', 160, 240), row('dont', 240, 450), row('stop', 440, 440), row('now', 1500, 2000)],
    '小派，\ndon’t stop now!',
    1,
    1000,
  )
  expect(words.map((w) => w.text)).toEqual(['小', '派，', 'don’t', 'stop', 'now!'])
  expect(words[0]).toEqual({ text: '小', start: 0, end: 0.16 })
  expect(words.slice(1).every((word) => word.uncertain)).toBe(true)
  for (const [i, word] of words.entries()) {
    expect(word.start).toBeGreaterThanOrEqual(words[i - 1]?.end ?? 0)
    expect(word.end).toBeGreaterThan(word.start)
    expect(word.end).toBeLessThanOrEqual(1)
  }
})

it('keeps long unbroken text without reporting guessed sub-word boundaries as reliable cuts', () => {
  const text = 'a'.repeat(520)
  const words = alignedWords([row(text, 1200, 48000)], text, 1, 48000)
  expect(words.map((w) => w.text).join('')).toBe(text)
  expect(words.every((w) => w.text.length <= 256 && w.uncertain && w.end > w.start)).toBe(true)
  expect(words[0]!.start).toBe(0.025)
  expect(words.at(-1)!.end).toBe(1)
})

it('never treats missing, truncated or unrelated timestamps as a successful alignment', () => {
  for (const rows of [[], null, [row('text', 0, NaN)], [row('wrong', 0, 10)], [row('text', 0, 10)]])
    expect(() => alignedWords(rows, 'text ends', 1, 16000)).toThrow('完整时码')
})

async function execution(id: SpeechKind, signal: AbortSignal, real = false) {
  const spec = speechModels.find((m) => m.kind === id)!
  const request = await requestFor({
    model: spec.id,
    kind: 'audio',
    seed: 0,
    media: [],
    prompt: '你好，世界。',
    creation: {
      studio:
        id === 'voice'
          ? { kind: id, language: 'zh', description: '温暖、清晰、平静的成年女声。' }
          : { kind: id, language: 'zh', transcript: '你好，世界。' },
    },
  })
  const root = request.dir
  const processes = localProcesses(() => {})
  onTestFinished(async () => {
    await processes.close()
    await rm(root, { recursive: true, force: true })
  })
  request.dir = await mkdtemp(join(root, 'private project '))
  const model = real ? weights[id]! : join(root, 'model.gguf')
  if (real) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(model, { signal })) hash.update(chunk)
    expect(hash.digest('hex')).toBe(spec.sha256)
  } else {
    // A sparse library fixture; never pass it to the native model loader.
    await writeFile(model, '')
    await truncate(model, spec.size)
  }
  const info = await stat(model)
  const entry: ModelEntry = {
    id: `sha256:${spec.sha256}`,
    path: model,
    modified: info.mtimeMs,
    format: 'gguf',
    size: info.size,
    sha256: spec.sha256,
    kind: 'other',
    copies: [],
    downloaded: false,
    source: {},
    card: { name: basename(model) },
  }
  const e: AudioRun<SpeechKind> = {
    id,
    model,
    device: 'cpu',
    command: cli ?? executable(root, 'audio-cpp'),
    request,
    job: { signal, credentials: {}, progress: () => {}, submitted: () => {} },
    ctx: { process: processes, components: { need: async () => 'ffmpeg' }, models: { list: () => [entry] } } as unknown as PluginContext,
  }
  const ffmpeg = async (...args: string[]) => {
    const result = await processes.run({
      name: 'FFmpeg',
      command: 'ffmpeg',
      args: ['-v', 'error', '-nostdin', ...args],
      signal,
      log: { skip: true },
    })
    expect(result.code).toBe(0)
  }
  return { e, root, processes, ffmpeg }
}

const sequence = async (args: string[]) =>
  JSON.parse(await readFile(args[args.indexOf('--request-sequence') + 1]!, 'utf8')) as Record<string, unknown>[]

it('synthesizes from an instruction only, keeping flag-shaped dialogue off argv and returning actual WAV length', async ({ signal }) => {
  const { e } = await execution('voice', signal)
  const prompt = '--help\n第二句，第三句。'
  const description = '--voice-ref'
  e.request.prompt = prompt
  e.request.creation = { studio: { kind: 'voice', language: 'zh', description } }
  const calls: RunSpec[] = []
  let inputs: Record<string, unknown>[] = []
  e.ctx = {
    ...e.ctx,
    process: {
      ...e.ctx.process,
      run: async (spec) => {
        calls.push(spec)
        const { args, onLine } = spec
        if (args.includes('--list-loaders'))
          onLine?.('stdout', JSON.stringify({ loaders: { qwen3_tts: { tasks: { vdes: ['offline'] } } } }))
        else if (args.includes('--list-devices')) onLine?.('stdout', JSON.stringify({ devices: [{ backend: 'cpu', index: 0 }] }))
        else {
          inputs = await sequence(args)
          const wav = Buffer.from(
            '524946462c00000057415645666d74201000000001000100803e0000007d00000200100064617461080000000100020003000400',
            'hex',
          )
          await writeFile(join(args[args.indexOf('--out-dir') + 1]!, 'take.wav'), wav)
        }
        return ok
      },
    },
  }
  const made = await generateSpeech(e)
  expect(made).toMatchObject({ seed: 0, outputs: [{ kind: 'audio', mime: 'audio/wav', duration: 4 / 16000 }] })
  expect(inputs).toEqual([{ id: 'take', text: prompt, instruct: description, language: 'zh', seed: 0, text_chunk_size: 240 }])
  expect(
    calls.every((call) => call.signal === signal && call.log?.skip && !call.args.includes(prompt) && !call.args.includes(description)),
  ).toBe(true)
  expect(calls.at(-1)!.args).toEqual(expect.arrayContaining(['vdes', 'qwen3_tts']))
  expect(await readdir(e.request.dir)).toEqual([basename(made.outputs[0]!.file)])
})

it('rejects even a working TTS loader when the installed binary lacks offline VoiceDesign', async ({ signal }) => {
  const { e } = await execution('voice', signal)
  e.ctx = {
    ...e.ctx,
    process: {
      ...e.ctx.process,
      run: async ({ onLine }) => {
        onLine?.('stdout', JSON.stringify({ loaders: { qwen3_tts: { tasks: { tts: ['offline'], vdes: ['streaming'] } } } }))
        return ok
      },
    },
  }
  await expect(studioDevice(e, signal)).rejects.toMatchObject({ code: 'missing_runtime', message: expect.stringContaining('声音设计') })
})

it.skipIf(!cli)('probes both offline tasks and CPU directly on the installed portable CLI without loading weights', async ({ signal }) => {
  const { e } = await execution('voice', signal)
  for (const id of ['align', 'voice'] as const) expect(await studioDevice({ ...e, id }, signal)).toMatchObject({ backend: 'cpu', index: 0 })
})

it.skipIf(!cli)(
  'preserves a delayed video soundtrack with real FFmpeg and exposes repaired words on that sample clock',
  async ({ signal }) => {
    const { e, ffmpeg, processes, root } = await execution('align', signal)
    const source = join(root, 'source.mp4')
    await ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=red:size=96x64:rate=25:duration=1',
      '-itsoffset',
      '0.2',
      '-f',
      'lavfi',
      '-i',
      'sine=duration=0.6:sample_rate=48000',
      '-c:v',
      'mpeg4',
      '-c:a',
      'pcm_s16le',
      '-f',
      'mov',
      source,
    )
    e.request.media = [source]
    e.request.duration = 1
    let inputs: Record<string, unknown>[] = []
    e.ctx = {
      ...e.ctx,
      process: {
        ...e.ctx.process,
        run: async (spec) => {
          const { args } = spec
          if (!args.includes('--request-sequence')) return processes.run(spec)
          inputs = await sequence(args)
          const words = [row('你', 9600, 19200), row('好', 19200, 19200), row('世', 24000, 31200), row('界', 31200, 38400)]
          const path = args[args.indexOf('--words-out') + 1]!.replace(/\.json$/, '_take.json')
          await writeFile(path, JSON.stringify(words))
          return ok
        },
      },
    }
    const made = await generateSpeech(e)
    expect(inputs).toEqual([{ id: 'take', language: 'zh', text: '你好，世界。', audio: 'input.wav', audio_chunk_mode: 'none' }])
    expect(made.studioData?.words?.[0]).toEqual({ text: '你', start: 0.2, end: 0.4 })
    expect(made.studioData?.words?.[1]).toMatchObject({ text: '好，', uncertain: true })
    expect(made.note).toContain('核对')
    expect(await wavDuration(made.outputs[0]!.file)).toBe(1)
    const wav = await readFile(made.outputs[0]!.file)
    const pcm = wav.subarray(wav.indexOf('data') + 8)
    expect(pcm.subarray(0, 9600 * 2).every((b) => b === 0)).toBe(true)
    expect(pcm.subarray(9600 * 2, 38400 * 2).some((b) => b !== 0)).toBe(true)
    expect(pcm.subarray(38400 * 2).every((b) => b === 0)).toBe(true)
    expect(await readdir(e.request.dir)).toEqual([basename(made.outputs[0]!.file)])
  },
)

it.skipIf(!cli)('keeps a longer-than-one-minute recording intact rather than applying the SAM Audio cutoff', async ({ signal }) => {
  const { e, ffmpeg, root } = await execution('align', signal)
  const source = join(root, 'source.wav')
  await ffmpeg('-f', 'lavfi', '-i', 'sine=duration=60.125:sample_rate=16000', source)
  e.request.media = [source]
  e.request.duration = 60.125
  const recording = await inspectRecording(e, signal)
  const { audio } = await extractRecording(e, e.request.dir, recording)
  expect(await wavDuration(audio)).toBe(60.125)
})

it.skipIf(!cli || !weights.voice || !weights.align)(
  'designs a voice and aligns its exact script using both verified Qwen GGUFs on CPU',
  async ({ signal }) => {
    const speaker = await execution('voice', signal, true)
    const { e } = await execution('align', signal, true)
    const sound = (await generateSpeech(speaker.e)).outputs[0]!
    if (sound.kind !== 'audio') throw new Error('VoiceDesign failed to produce speech')
    e.request.media = [sound.file]
    e.request.duration = sound.duration
    const made = await generateSpeech(e)
    expect(await wavDuration(made.outputs[0]!.file)).toBeCloseTo(sound.duration, 4)
    expect(made.studioData?.words?.map((w) => w.text).join('')).toBe(speaker.e.request.prompt)
  },
  300_000,
)
