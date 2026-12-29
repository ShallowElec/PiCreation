import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it } from 'vitest'
import { refOf } from '../shared/creationMedia'
import { exchangeInfo, exchangeSchema, readExchange, type ExchangeOp } from '../shared/exchange'
import { emptyCut, playedCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { localProcesses } from '../testing'
import { exchange } from './exchange'
import { otio } from './otio'

const video: FilmSource = { asset: `${'a'.repeat(64)}.mp4`, kind: 'video', name: 'Take', duration: 12 }
const still: FilmSource = { asset: `${'b'.repeat(64)}.png`, kind: 'image', name: 'Logo' }
const audio: FilmSource = { asset: `${'c'.repeat(64)}.wav`, kind: 'audio', name: 'Sound', duration: 4 }
const media = [video, still, audio].map((source) => ({ ref: refOf(source.asset), source, description: '', uses: [] }))
function input() {
  let n = 0
  return {
    cut: emptyCut('active'),
    media: () => media,
    newId: () => `new-${n++}`,
    signal: new AbortController().signal,
    async resolve(asset: string) {
      return media.find((item) => item.source.asset === asset)?.source.asset
    },
  }
}
const operation = (timeline: string, mapping: ExchangeOp['mapping'] = []) =>
  exchangeSchema.parse({ type: 'exchange', action: 'import', timeline, mapping })
const picture: FilmClip = {
  id: 'not-shared',
  name: 'Cut',
  source: video,
  inFrame: 2,
  frames: 24,
  speed: 1,
  fit: 'cover',
  volume: 0.75,
  transition: 'fade',
  transitionFrames: 3,
  grade: { exposure: 0.5, contrast: 1.2, saturation: 1, temperature: 0 },
  keyframes: [
    { frame: 0, scale: 1 },
    { frame: 16, scale: 2 },
  ],
  effects: [{ type: 'grain', amount: 0.3 }],
  retime: {
    phase: 0.5,
    curve: [
      { frame: 0, speed: 0.5 },
      { frame: 24, speed: 1.5 },
    ],
  },
  group: 'not-shared-group',
  template: { id: 'not-shared-template', part: 'intro', source: 'not-shared-episode' },
}
const rich: Cut = {
  ...emptyCut('private', 'Example'),
  width: 1280,
  height: 720,
  fps: 25,
  memory: [{ key: 'not-shared', value: 'private' }],
  direction: 'private',
  locked: ['captions'],
  muted: ['music'],
  clips: [picture, { ...picture, id: 'not-shared-hidden', source: still, excluded: true }],
  overlays: [{ ...picture, id: 'overlay', lane: 2, source: still, inFrame: 0, frames: 5, start: 1, blend: 'screen' }],
  sounds: [
    {
      id: 'bed',
      source: audio,
      start: ['not-shared', 1],
      track: 'music',
      inFrame: 2,
      frames: 16,
      fadeIn: 1,
      fadeOut: 3,
      volume: 0.4,
      spatial: { pan: 0.8, distance: 0.3 },
    },
  ],
  captions: [
    {
      id: 'line',
      start: ['bed', 1],
      soundId: 'bed',
      text: '字幕',
      frames: 8,
      style: { color: '#FFEE00' },
      animation: { type: 'rise' },
      timings: [{ from: 0, to: 1, start: 0, end: 4 }],
    },
  ],
  chapters: [
    { id: 'not-shared-chapter', kind: 'chapter', name: 'First', start: 1, frames: 19 },
    { id: 'mark', kind: 'marker', name: 'Here', start: 15, frames: 1 },
  ],
  adjustments: [{ id: 'layer', start: 1, frames: 19, name: 'Look', effects: [{ type: 'blur', amount: 0.2 }] }],
}

async function expectRestored(text: string) {
  const { timeline } = exchangeInfo(text, media)
  const result = await exchange(input(), operation(timeline))
  const restored = result.versions![0]!
  expect(result.cut).toBeUndefined()
  expect(restored.id).not.toBe('active')
  expect(restored).toMatchObject({
    width: 1280,
    height: 720,
    fps: 25,
    locked: ['captions'],
    muted: ['music'],
    clips: [
      {
        name: 'Cut',
        source: video,
        grade: picture.grade,
        keyframes: picture.keyframes,
        retime: picture.retime,
        volume: 0.75,
        effects: picture.effects,
      },
    ],
    overlays: [{ source: still, lane: 2, start: 1, blend: 'screen' }],
    sounds: [{ source: audio, fadeIn: 1, fadeOut: 3, volume: 0.4, spatial: { pan: 0.8 } }],
    captions: [{ text: '字幕', style: { color: '#FFEE00' }, animation: { type: 'rise' }, timings: rich.captions[0]!.timings }],
    adjustments: [{ name: 'Look', effects: [{ type: 'blur', amount: 0.2 }] }],
    chapters: [
      { kind: 'chapter', name: 'First', start: 1, frames: 19 },
      { kind: 'marker', name: 'Here', start: 15, frames: 1 },
    ],
  })
  expect(restored.sounds[0]!.start).toEqual([restored.clips[0]!.id, 1])
  expect(restored.captions[0]!.soundId).toBe(restored.sounds[0]!.id)
  expect(restored.clips[0]!.group).toBe(restored.overlays![0]!.group)
  expect(result.notices.join('')).toContain('恢复')
}

it('round-trips only the live edit and its presentation without copying private graph or template links', async () => {
  const text = JSON.stringify(otio(rich))
  expect(text).not.toMatch(/not-shared|private/)
  await expectRestored(text)
})

it('retains extension data when the user adds matching originals to a new bin after choosing the timeline', async () => {
  const chosen = exchangeInfo(JSON.stringify(otio(rich)), [])
  expect(chosen.files.every((file) => !file.ref)).toBe(true)
  const op = operation(
    chosen.timeline,
    chosen.files.map(({ key, name }) => ({ key, ref: media.find((m) => m.source.name === name)!.ref })),
  )
  const result = await exchange(input(), op)
  expect(result.versions![0]!.clips[0]).toMatchObject({ retime: picture.retime, grade: picture.grade, volume: 0.75 })
})

it('keeps a detached J-cut attached and never doubles original sound', async () => {
  const cut: Cut = {
    ...emptyCut('cut'),
    clips: [{ ...picture, inFrame: 4, retime: undefined }],
    sounds: [{ id: 'own', track: 'dialogue', start: [picture.id, -2, 'cut', 'own'], frames: 20, fadeIn: 0, fadeOut: 1, volume: 0.7 }],
  }
  const result = await exchange(input(), operation(JSON.stringify(otio(cut))))
  const edit = result.versions![0]!
  expect(edit.sounds[0]?.start).toEqual([edit.clips[0]!.id, -2, 'cut', 'own'])
  expect(playedCut(edit)).toMatchObject({ clips: [{ volume: 0 }], sounds: [{ inFrame: 4, frames: 18, start: 0, volume: 0.7 }] })
})

const time = (value: number, rate = 24) => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate })
const range = (from: number, frames: number, rate = 24) => ({
  OTIO_SCHEMA: 'TimeRange.1',
  start_time: time(from, rate),
  duration: time(frames, rate),
})
const external = (url: string) => ({ OTIO_SCHEMA: 'ExternalReference.1', target_url: url, available_range: range(86400, 240) })
const clip = {
  OTIO_SCHEMA: 'Clip.2',
  name: 'Shot',
  source_range: range(86404, 12),
  active_media_reference_key: 'proxy',
  media_references: { proxy: external('file:///private/location/take.mov'), other: external('https://invalid.example/secret') },
}
const foreign = JSON.stringify({
  OTIO_SCHEMA: 'Timeline.1',
  name: 'Foreign',
  global_start_time: time(120),
  tracks: {
    OTIO_SCHEMA: 'Stack.1',
    children: [
      {
        OTIO_SCHEMA: 'Track.1',
        kind: 'Video',
        children: [
          { OTIO_SCHEMA: 'Gap.1', source_range: range(0, 8, 48) },
          {
            ...clip,
            effects: [
              { OTIO_SCHEMA: 'LinearTimeWarp.1', time_scalar: -2 },
              { OTIO_SCHEMA: 'Effect.1', effect_name: 'vendor' },
            ],
          },
          { OTIO_SCHEMA: 'Transition.1', transition_type: 'SMPTE_Dissolve', in_offset: time(1), out_offset: time(2) },
          clip,
        ],
      },
      {
        OTIO_SCHEMA: 'Track.1',
        kind: 'Audio',
        name: 'SFX',
        children: [
          { OTIO_SCHEMA: 'Clip.1', media_reference: external('file:///private/location/take.mov'), source_range: range(86408, 24) },
        ],
      },
    ],
    markers: [{ OTIO_SCHEMA: 'Marker.2', name: 'Note', marked_range: range(12, 0) }],
  },
})

it('imports real track layout, source timecode, active references, fractional track rates, transitions and an external marker', async () => {
  const info = exchangeInfo(foreign, media)
  expect(info.files).toEqual([{ key: 'm1', name: 'Shot', kind: 'video' }])
  expect(info.timeline).not.toMatch(/location|private|secret|file:|https:/)
  const result = await exchange(input(), operation(info.timeline, [{ key: 'm1', ref: refOf(video.asset) }]))
  expect(result.versions).toMatchObject([
    {
      name: 'Foreign',
      fps: 24,
      clips: [
        { frames: 4 },
        { source: video, frames: 12, inFrame: 4, speed: 2, retime: { reverse: true }, volume: 0 },
        { source: video, transition: 'dissolve', transitionFrames: 3 },
      ],
      sounds: [{ source: video, inFrame: 8, track: 'effects', frames: 24 }],
      chapters: [{ kind: 'marker', start: 12, frames: 1, name: 'Note' }],
    },
  ])
  expect(result.notices.join('')).toContain('第三方效果')
  expect(result.points).toContainEqual({ frame: 4, end: 16, label: '未转换的第三方效果' })
})

it('matches relative aliases once and keeps the same key after preparing a private-path-free request', () => {
  const original = `media/${video.asset}`
  const doc = {
    OTIO_SCHEMA: 'Timeline.1',
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      children: [
        {
          OTIO_SCHEMA: 'Track.1',
          kind: 'Video',
          children: [original, `./${original}`].map((url) => ({ ...clip, media_references: { proxy: external(url) } })),
        },
      ],
    },
  }
  const chosen = exchangeInfo(JSON.stringify(doc), media)
  expect(chosen.files).toEqual([{ key: 'm1', kind: 'picture', name: 'Shot', ref: refOf(video.asset) }])
  expect(exchangeInfo(chosen.timeline, media).files).toEqual(chosen.files)
})

it('takes revised OTIO edits over old metadata and reports what cannot be restored', async () => {
  const { doc } = readExchange(otio(rich), media)
  const revised = doc.tracks.children[0]!.children[0]!
  revised.source_range!.duration.value = 12
  revised.source_range!.start_time.value = 8
  revised.name = 'New take'
  doc.tracks.markers![0]!.name = '新字幕'
  const result = await exchange(input(), operation(JSON.stringify(doc)))
  const cut = result.versions![0]!
  expect(cut.clips[0]).toMatchObject({ inFrame: 8, frames: 12, name: 'New take', volume: 0 })
  expect(cut.captions[0]?.text).toBe('新字幕')
  expect(cut.clips[0]!.grade).toBeUndefined()
  expect(cut.overlays![0]).toMatchObject({ grade: picture.grade, blend: 'screen', keyframes: picture.keyframes })
  expect(cut.sounds.some((s) => s.source?.asset === video.asset && s.frames === 24)).toBe(true)
  expect(result.notices.join('')).toContain('外部修改')
})

it('does not accept hidden files or project links from forged effect metadata', async () => {
  const text = JSON.stringify(otio(rich), (key, value: unknown) =>
    key === 'edit'
      ? { ...(typeof value === 'object' ? value : {}), direction: 'not-shared', source: { asset: '../../outside.mp4' } }
      : value,
  )
  const info = exchangeInfo(text, media)
  expect(info.timeline).not.toMatch(/outside|not-shared/)
  const result = await exchange(input(), operation(info.timeline))
  expect(result.versions![0]).not.toHaveProperty('direction')
  expect(result.notices.join('')).toContain('无效')
})

it('refuses malformed timecodes and requires one real project file compatible with every use', async () => {
  expect(() => exchangeInfo(foreign.replace('"rate":24', '"rate":0'), media)).toThrow('时间参数')
  await expect(exchange(input(), operation(foreign))).rejects.toThrow('对应')
  const choice = { key: 'm1', ref: refOf(audio.asset) }
  await expect(exchange(input(), operation(foreign, [choice]))).rejects.toThrow('类型')
  await expect(exchange(input(), operation(foreign, [choice, choice]))).rejects.toThrow('重复')
  await expect(
    exchange({ ...input(), resolve: async () => undefined }, operation(foreign, [{ key: 'm1', ref: refOf(video.asset) }])),
  ).rejects.toThrow('丢失')
})

const installed = (process.env['PATH'] ?? '')
  .split(delimiter)
  .some((dir) => existsSync(join(dir, process.platform === 'win32' ? 'otioconvert.exe' : 'otioconvert')))
it.skipIf(!installed)('restores the rich edit after a real OpenTimelineIO read and rewrite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-exchange-'))
  const processes = localProcesses(() => {})
  try {
    const from = join(dir, 'timeline.otio'),
      to = join(dir, 'converted.otio')
    await writeFile(from, JSON.stringify(otio(rich)))
    const converted = await processes.run({ name: 'OTIO', command: 'otioconvert', args: ['-i', from, '-o', to, '-m', 'None'] })
    expect(converted.code, converted.tail.join('\n')).toBe(0)
    await expectRestored(await readFile(to, 'utf8'))
  } finally {
    await processes.close()
    await rm(dir, { recursive: true, force: true })
  }
})
