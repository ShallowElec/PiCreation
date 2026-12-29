import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { alignWordsSchema } from '../shared/alignWords'
import { emptyEpisode } from '../shared/film'
import { NOTHING_OFFERED } from '../shared/image'
import { cutSchema, emptyCut, playedCut, type Cut, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { alignWords } from './alignWords'
import type { ProductionInput } from './productionInput'

const source = { kind: 'audio', name: 'Speech', asset: 'c'.repeat(64) + '.wav', duration: 6 } as const
const voice: SoundClip = {
  id: 'voice',
  source,
  track: 'dialogue',
  start: 40,
  inFrame: 20,
  speed: 2,
  frames: 50,
  fadeIn: 0,
  fadeOut: 0,
  volume: 1,
}
const file = { type: 'alignWords', action: 'timestamps', captions: ['line'], clock: 'cut' } as const
function job(cut: Cut): ProductionInput {
  const episode = emptyEpisode('episode', 'Film')
  const unexpected = () => {
    throw new Error('Unexpected external work')
  }
  return {
    cut,
    episode,
    doc: { nodes: {}, edges: {} },
    film: { episodes: [episode], entities: [], materials: [] },
    offering: NOTHING_OFFERED,
    media: unexpected,
    newId: unexpected,
    models: tmpdir(),
    dir: tmpdir(),
    local: true,
    room: async () => {},
    put: unexpected,
    deliver: unexpected,
    progress: () => {},
    runtime: unexpected,
    resolve: unexpected,
    signal: new AbortController().signal,
  }
}
function timeline(text: string): Cut {
  return { ...emptyCut('edit'), fps: 20, sounds: [voice], captions: [{ id: 'line', start: 40, frames: 50, text }] }
}

it('keeps a linked cue, its display lead, original graphemes and color when mapping trimmed double-speed word times', async () => {
  const text = '“Cafe\u0301”\n𠀀，回来！'
  const cut = timeline(text)
  cut.captions[0] = {
    id: 'line',
    soundId: 'voice',
    start: ['voice', 3],
    frames: 32,
    lead: 2,
    trail: 4,
    text,
    animation: { type: 'highlight', color: '#88ff88' },
  }
  const words = [
    { word: 'before', start: 0, end: 0.9 },
    { word: ' CAFÉ', start: 1.4, end: 1.9 },
    { word: '𠀀', start: 2.6, end: 2.9 },
    { word: '回来。', start: 3.6, end: 4.5 },
  ]
  const result = await alignWords(
    job(cut),
    alignWordsSchema.parse({ ...file, text: JSON.stringify({ segments: [{ words }] }), clock: 'source', sound: 'voice' }),
  )
  const next = cutSchema.parse(result.cut)
  expect(next.captions[0]).toEqual({
    ...cut.captions[0],
    timings: [
      { from: 1, to: 6, start: 3, end: 8 },
      { from: 8, to: 10, start: 15, end: 18 },
      { from: 11, to: 13, start: 25, end: 34 },
    ],
  })
  expect(result.points[0]).toMatchObject({ item: 'line', frame: 44, end: 75 })
  expect(cut.captions[0]?.timings).toBeUndefined()
  expect(next.sounds).toEqual(cut.sounds)
})

it('clips file time at a source trim and inverts the phase and variable speed of the playing sound', async () => {
  const cut = timeline('风，雨')
  cut.sounds[0] = {
    ...voice,
    retime: {
      phase: 0.5,
      curve: [
        { frame: 0, speed: 1 },
        { frame: 20, speed: 3 },
      ],
    },
  }
  const text = '1\n00:00:00,800 --> 00:00:01,265\n风\n\n2\n00:00:02,465 --> 00:00:03,325\n雨'
  const result = await alignWords(job(cut), alignWordsSchema.parse({ ...file, text, clock: 'source', sound: 'voice' }))
  expect(result.cut!.captions[0]?.timings).toEqual([
    { from: 0, to: 1, start: 0, end: 4 },
    { from: 2, to: 3, start: 16, end: 22 },
  ])
})

it('keeps cut-clock evidence on its original UTF-16 substring when the linked sound clips the front of the cue', async () => {
  const cut = timeline('The sea, the sea')
  cut.captions[0] = { ...cut.captions[0]!, soundId: 'voice', start: ['voice', -6], frames: 30 }
  cut.captions.push({ id: 'another', text: 'other', start: 60, frames: 30, animation: { type: 'pop' } })
  const text = 'WEBVTT\n\n00:02.100 --> 00:02.350\nhe\n\n00:02.550 --> 00:02.750\nsea\n\n00:02.850 --> 00:03.000\nthe'
  const result = await alignWords(job(cut), alignWordsSchema.parse({ ...file, captions: ['another', 'line'], text }))
  expect(result.cut!.captions[0]).toMatchObject({
    review: true,
    animation: { type: 'highlight' },
    timings: [
      { from: 4, to: 7, start: 17, end: 21 },
      { from: 9, to: 12, start: 23, end: 26 },
    ],
  })
  expect(playedCut(result.cut!).captions[0]?.timings).toEqual([
    { from: 4, to: 7, start: 11, end: 15 },
    { from: 9, to: 12, start: 17, end: 20 },
  ])
  expect(result.notices.join('')).toContain('部分匹配')
  expect(result.cut!.captions[1]).toEqual(cut.captions[1])
  const cleared = await alignWords(job(result.cut!), { type: 'alignWords', action: 'clear', captions: ['line', 'another'] })
  expect(cleared.cut!.captions).toEqual([{ ...cut.captions[0], review: true }, cut.captions[1]])
})

it.each([
  ['sentence times', '1\n00:00:02,000 --> 00:00:03,000\nsome words'],
  ['segment JSON', '{"segments":[{"start":2,"end":3,"text":"some words"}]}'],
  ['overlap', '[{"start":2,"end":2.5,"word":"some"},{"start":2.4,"end":3,"word":"words"}]'],
  ['reversed', '[{"start":3,"end":2,"word":"some"}]'],
  ['wrong clock', '[{"start":0,"end":1,"word":"some"}]'],
  ['non-matching text', '[{"start":2,"end":3,"word":"word"}]'],
])('does not fabricate word intervals from %s', async (_, text) => {
  await expect(alignWords(job(timeline('some words')), alignWordsSchema.parse({ ...file, text }))).rejects.toMatchObject({
    code: 'invalid',
  })
})

it('refuses a locked lane, an unowned Whisper runtime, and an aborted job before opening any audio', async () => {
  const input = job(timeline('hello'))
  const op = { type: 'alignWords', action: 'whisper', sound: 'voice', captions: ['line'] } satisfies Parameters<typeof alignWords>[1]
  input.cut.locked.push('captions')
  await expect(alignWords(input, op)).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('锁定') })
  input.cut.locked = []
  input.local = false
  await expect(alignWords(input, op)).rejects.toMatchObject({ code: 'refused' })
  input.signal = AbortSignal.abort(new Error('cancelled'))
  await expect(alignWords(input, op)).rejects.toThrow('cancelled')
})

const available = ['ffmpeg', 'ffprobe'].every((command) => !spawnSync(command, ['-version']).error)
describe.skipIf(!available)('alignment on the decoded playing trim', () => {
  const processes = localProcesses(() => {})
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-words-'))
    const intervals = 'between(t,0,0.4)+between(t,1.15,1.45)+between(t,2,2.15)+between(t,2.65,3)+between(t,4.1,5.9)'
    const audio = `aevalsrc='0.5*sin(2*PI*300*t)*(${intervals})':s=48000:d=6`
    const result = await processes.run({
      name: 'fixture',
      command: 'ffmpeg',
      args: ['-v', 'error', '-f', 'lavfi', '-i', audio, join(dir, source.asset)],
    })
    expect(result.code, result.tail.join('\n')).toBe(0)
  })
  afterAll(async () => {
    await processes.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })
  function local(text: string): ProductionInput {
    const cut = timeline(text)
    cut.sounds[0] = { ...voice, speed: 1 }
    return {
      ...job(cut),
      dir,
      models: dir,
      resolve: async (asset) => join(dir, asset),
      runtime: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [], process: processes }),
    }
  }

  it('marks uneven attacks and pauses, leaves silence alone and labels the result as an estimate', async () => {
    const input = local('去，海边！')
    const result = await alignWords(input, { type: 'alignWords', action: 'speech', sound: 'voice', captions: ['line'] })
    expect(result.cut!.captions[0]).toMatchObject({
      review: true,
      timings: [
        { from: 0, to: 1, start: 3, end: 9 },
        { from: 2, to: 3, start: 20, end: 23 },
        { from: 3, to: 4, start: 33, end: 40 },
      ],
    })
    expect(result.notices.join('')).toContain('估计')
    expect(result.points[0]).toMatchObject({ frame: 43, end: 80 })
  })

  it('does not divide one sustained sound into three invented words', async () => {
    const input = local('no fake times')
    input.cut.sounds[0] = { ...voice, inFrame: 80, speed: 1, frames: 40 }
    await expect(alignWords(input, { type: 'alignWords', action: 'speech', sound: 'voice', captions: ['line'] })).rejects.toThrow('起音')
  })

  it('aligns a local recognition to the original text without copying spurious words or BPE boundaries', async () => {
    const input = local('Look again, then.')
    await mkdir(join(dir, 'whisper'))
    await writeFile(join(dir, 'whisper', 'ggml-base.bin'), 'test boundary')
    const runtime = await input.runtime()
    input.runtime = async () => ({
      ...runtime,
      process: {
        async run(spec) {
          if (spec.command !== 'whisper-cli') return processes.run(spec)
          if (spec.args.includes('--help')) {
            spec.onLine?.('stderr', '--model --file --language --no-gpu --output-json-full --output-file --max-len --split-on-word --dtw')
          } else {
            const tokens = [
              { text: ' Look', id: 5, t_dtw: 15, offsets: { from: 0, to: 450 } },
              { text: ' uh', id: 12, t_dtw: 55, offsets: { from: 500, to: 800 } },
              { text: ' ag', id: 23, t_dtw: 100, offsets: { from: 900, to: 1050 } },
              { text: 'ain', id: 26, t_dtw: 105, offsets: { from: 1050, to: 1150 } },
              { text: ' then', id: 33, t_dtw: -1, offsets: { from: 1400, to: 1700 } },
            ]
            const output = spec.args[spec.args.indexOf('--output-file') + 1]!
            await writeFile(output + '.json', JSON.stringify({ transcription: [{ tokens }] }))
          }
          return { code: 0, tail: [] }
        },
      },
    })
    const result = await alignWords(input, { type: 'alignWords', action: 'whisper', sound: 'voice', captions: ['line'] })
    expect(result.cut!.captions[0]).toMatchObject({
      text: 'Look again, then.',
      review: true,
      timings: [
        { from: 0, to: 4, start: 3, end: 9 },
        { from: 5, to: 10, start: 20, end: 23 },
      ],
    })
    expect(result.notices.join('')).toContain('估计')
  })
})
