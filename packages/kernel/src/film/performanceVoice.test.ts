import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { file, setup, shot } from '../fakeFilm'
import type { BackendInfo, BackendModel } from '../shared/api'
import { emptyEpisode } from '../shared/film'
import { performanceVoiceSchema, voiceValues } from '../shared/performanceVoice'
import { cutSchema, emptyCut, playedCut, type Cut } from '../shared/timeline'
import { localProcesses } from '../testing'
import { performanceVoice } from './performanceVoice'
import type { ProductionInput } from './productionInput'

const model: BackendModel = {
  id: 'voice',
  name: 'Reading',
  backend: 'local',
  tiers: ['standard'],
  capabilities: ['text-to-speech'],
  takes: ['prompt'],
  fields: [
    {
      id: 'voice',
      title: 'Voice',
      field: {
        type: 'choice',
        title: 'Voice',
        options: ['auto', 'af_one', 'zf_two', 'zm_three'].map((value) => ({ value, title: value })),
      },
    },
  ],
}
const backend: BackendInfo = {
  models: [model],
  runsOn: {},
  backends: [
    {
      id: 'local',
      name: 'Local',
      ready: true,
      plugin: 'studio',
      offers: { samplers: [], schedulers: [], controls: [], loras: [], vaes: [] },
    },
  ],
}
const role = { speaker: '岚', model: 'voice', voice: 'auto', emotion: '急切', speed: 1.2, pauseMs: 250, breath: 0.8 }
const noRun = () => {
  throw new Error('Unexpected provider, file or runtime access')
}
function target(cut: Cut): ProductionInput {
  const episode = emptyEpisode('second', 'Second')
  return {
    cut,
    episode,
    film: { episodes: [episode], entities: [], materials: [] },
    backend,
    offering: backend,
    doc: { nodes: {}, edges: {} },
    signal: new AbortController().signal,
    local: true,
    models: '',
    dir: '',
    runtime: noRun,
    put: noRun,
    resolve: noRun,
    deliver: noRun,
    generate: noRun,
    media: noRun,
    newId: noRun,
    room: async () => {},
    progress: () => {},
  }
}

it('persists concrete speaker presets through save and copies from another episode without silently recasting local roles', async () => {
  const project = setup([], { shots: [shot('pier', { sound: '岚：船来了。\n舟：快走。', duration: '2' })] })
  const first = { ...target(project.cut()), episode: project.episode() }
  const saved = await performanceVoice(
    first,
    performanceVoiceSchema.parse({ type: 'performanceVoice', action: 'cast', roles: [role, { ...role, speaker: '舟' }] }),
  )
  expect(project.editCut(() => saved.cut!).ok).toBe(true)
  const original = project.episode()
  const presets = [
    { ...role, voice: 'zf_two' },
    { ...role, speaker: '舟', voice: 'zm_three' },
  ]
  expect(original.cuts[0]!.cast).toEqual(presets)
  const revised = await performanceVoice(
    { ...first, cut: saved.cut! },
    { type: 'performanceVoice', action: 'cast', roles: [{ ...role, speed: 0.9 }] },
  )
  expect(revised.cut?.cast?.[0]).toEqual({ ...presets[0], speed: 0.9 })
  const local = { ...role, voice: 'zm_three', speed: 0.8 }
  const input = target({ ...emptyCut('other'), cast: [local] })
  input.film.episodes.push(original)
  const inherit = { type: 'performanceVoice', action: 'inherit', episodeId: original.id, cutId: original.activeCut } as const
  const merged = await performanceVoice(input, inherit)
  expect(merged.cut?.cast).toEqual([local, presets[1]])
  const recast = await performanceVoice({ ...input, cut: merged.cut! }, { ...inherit, overwrite: true })
  expect(recast.cut?.cast).toEqual(presets)
  const removed = await performanceVoice({ ...input, cut: recast.cut! }, { type: 'performanceVoice', action: 'remove', speaker: '岚' })
  expect(removed.cut?.cast).toEqual([presets[1]])
  expect(project.episode().cuts[0]!.cast).toEqual(presets)
})

it('accepts only the selected runnable speech backend and validates real voice, acting and numeric controls', async () => {
  const input = target(emptyCut('cut'))
  const native: BackendModel = {
    ...model,
    fields: [
      ...model.fields!,
      { id: 'emotion', title: 'Emotion', field: { type: 'text', title: 'Emotion' } },
      ...['speed', 'pauseMs', 'breath'].map((id) => ({
        id,
        title: id,
        field: { type: 'number' as const, title: id, max: id === 'speed' ? 1.25 : 1000 },
      })),
    ],
  }
  const fixed = { ...role, voice: 'zf_two' }
  expect(voiceValues(fixed, model)).toEqual({ voice: 'zf_two' })
  expect(voiceValues(fixed, native)).toEqual({ voice: 'zf_two', emotion: '急切', speed: 1.2, pauseMs: 250, breath: 0.8 })
  const cast = { type: 'performanceVoice', action: 'cast' } as const
  input.backend = { ...backend, models: [native] }
  await expect(performanceVoice(input, { ...cast, roles: [{ ...fixed, speed: 1.5 }] })).rejects.toThrow('speed')
  await expect(performanceVoice(input, { ...cast, roles: [{ ...fixed, voice: 'not-a-preset' }] })).rejects.toThrow('Voice')
  input.backend = { ...backend, models: [{ ...model, fields: [{ id: 'voice', title: 'Voice', field: { type: 'text', title: 'Voice' } }] }] }
  await expect(performanceVoice(input, { ...cast, roles: [{ ...fixed, voice: '/tmp/recording.wav' }] })).rejects.toThrow('路径')
  input.backend = { ...backend, backends: [{ ...backend.backends[0]!, machineOffline: true }] }
  await expect(performanceVoice(input, { ...cast, roles: [fixed] })).rejects.toThrow('不可用')
})

const sound = {
  id: 'line',
  track: 'dialogue',
  start: 24,
  inFrame: 12,
  frames: 24,
  volume: 0.6,
  fadeIn: 2,
  fadeOut: 3,
  transcript: '你好',
  source: { kind: 'audio', asset: file('a', 'wav'), name: 'Reading', duration: 2 },
} as const
const dialogue: Cut = {
  ...emptyCut('cut'),
  sounds: [sound],
  captions: [
    {
      id: 'cue',
      text: '你好',
      soundId: sound.id,
      start: [sound.id, 0],
      frames: 24,
      timings: [
        { from: 0, to: 1, start: 0, end: 12 },
        { from: 1, to: 2, start: 12, end: 24 },
      ],
    },
  ],
}
const pause = { type: 'performanceVoice', action: 'phrase', id: sound.id, at: 36, pauseMs: 250 } as const

it('refuses an invalid gap or locked dialogue and word highlights before decoding any material', async () => {
  await expect(performanceVoice(target(dialogue), { ...pause, at: 48 })).rejects.toThrow('断句点')
  await expect(performanceVoice(target(dialogue), { ...pause, pauseMs: 501 })).rejects.toThrow('一半')
  await expect(performanceVoice(target({ ...dialogue, locked: ['dialogue'] }), pause)).rejects.toThrow('对白轨已锁定')
  await expect(performanceVoice(target({ ...dialogue, locked: ['captions'] }), pause)).rejects.toThrow('字幕已锁定')
})

const installed = ['ffmpeg', 'ffprobe'].every((tool) => spawnSync(tool, ['-version']).status === 0)
it.skipIf(!installed)(
  'inserts a silent or audible breath between words of the trimmed recording without doubling its gain or changing its duration',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-voice-'))
    const process = localProcesses(() => {})
    try {
      const path = join(dir, 'line.wav')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.25|-0.125:s=48000:d=1.5', '-af', 'adelay=500:all=1', path])
      const input = target(dialogue)
      input.dir = dir
      input.runtime = async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [], process })
      input.resolve = async (asset) => (asset === sound.source.asset ? path : undefined)
      let output = ''
      input.put = async (result, origins) => {
        expect(origins).toEqual([sound.source.asset])
        output = result
        return file('b', 'wav')
      }
      const peaks: number[] = []
      for (const breath of [0, 0.8]) {
        const result = await performanceVoice(input, { ...pause, breath })
        const played = playedCut(cutSchema.parse(result.cut))
        expect(played.sounds[0]).toMatchObject({ ...sound, inFrame: 0, source: { asset: file('b', 'wav'), duration: 1 } })
        expect(played.captions[0]).toMatchObject({
          soundId: 'line',
          timings: [
            { start: 0, end: 9 },
            { start: 15, end: 24 },
          ],
        })
        expect(result.points[0]).toMatchObject({ frame: 33, end: 39, item: 'line' })
        const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', output, '-f', 'f32le', '-'])
        expect(pcm.length).toBe(48_000 * 8)
        expect(pcm.readFloatLE(4800 * 8)).toBeCloseTo(0.25, 2)
        expect(pcm.readFloatLE(36_000 * 8 + 4)).toBeCloseTo(-0.125, 2)
        let peak = 0
        for (let i = 18_000; i < 30_000; i++) peak = Math.max(peak, Math.abs(pcm.readFloatLE(i * 8)))
        peaks.push(peak)
      }
      expect(peaks[0]).toBe(0)
      expect(peaks[1]).toBeGreaterThan(0.005)
    } finally {
      await process.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
