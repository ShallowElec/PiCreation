import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it } from 'vitest'
import { emptyCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { otio, portability } from './otio'

const video: FilmSource = {
  asset: `${'a'.repeat(64)}.mp4`,
  name: 'C:\\Users\\editor\\takes\\raw.mp4',
  kind: 'video',
  duration: 3,
  poster: `${'b'.repeat(64)}.jpg`,
}
const still: FilmSource = { asset: `${'c'.repeat(64)}.png`, name: '背景', kind: 'image' }
const music: FilmSource = { asset: `${'d'.repeat(64)}.wav`, name: '配乐', kind: 'audio' }
const unused: FilmSource = { ...video, asset: `${'e'.repeat(64)}.mp4` }
const picture: FilmClip = {
  id: 'shot',
  name: '镜头',
  source: video,
  frames: 12,
  inFrame: 9,
  speed: 2,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
}
const bed = (id: string, start: number, frames: number, inFrame: number): SoundClip => ({
  id,
  start,
  frames,
  inFrame,
  track: 'music',
  source: music,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
})
const cut: Cut = {
  ...emptyCut('cut', '/home/editor/scene'),
  fps: 25,
  clips: [
    { ...picture, trims: { [unused.asset]: 2 } },
    { ...picture, id: 'excluded', source: unused, excluded: true },
    { ...picture, id: 'gap', source: undefined, frames: 3, speed: 1 },
    { ...picture, id: 'still', source: still, frames: 5, speed: 1, inFrame: 0 },
  ],
  overlays: [{ ...picture, id: 'logo', start: 7, lane: 1, source: still, frames: 4, inFrame: 0, speed: 1 }],
  muted: ['music'],
  sounds: [bed('late', 12, 4, 8), bed('early', 3, 7, 1), bed('overlap', 8, 6, 2)],
  captions: [
    { id: 'line', start: ['shot', 1], frames: 3, text: '对白' },
    { id: 'tail', start: 25, frames: 5, lane: 1, text: '片尾' },
  ],
}

const range = (value: number, frames: number) => ({ start_time: { value, rate: 25 }, duration: { value: frames, rate: 25 } })
const gap = (frames: number) => ({ OTIO_SCHEMA: 'Gap.1', source_range: range(0, frames) })
const clip = (source: FilmSource, from: number, frames: number) => ({
  source_range: range(from, frames),
  media_references: { DEFAULT_MEDIA: { target_url: `media/${source.asset}` } },
})

function checkEdit(timeline: unknown) {
  const fast = { ...clip(video, 9, 12), effects: [{ OTIO_SCHEMA: 'LinearTimeWarp.1', time_scalar: 2 }] }
  expect(timeline).toMatchObject({
    name: 'scene',
    tracks: {
      children: [
        { kind: 'Video', children: [fast, gap(3), clip(still, 0, 5), gap(10)] },
        { kind: 'Video', children: [gap(7), clip(still, 0, 4), gap(19)] },
        { kind: 'Audio', enabled: true, children: [fast, gap(18)] },
        { kind: 'Audio', enabled: false, children: [gap(3), clip(music, 1, 7), gap(2), clip(music, 8, 4), gap(14)] },
        { kind: 'Audio', enabled: false, children: [gap(8), clip(music, 2, 6), gap(16)] },
      ],
      markers: [
        { name: '对白', marked_range: range(1, 3), metadata: { PiCreation: { kind: 'caption' } } },
        { name: '片尾', marked_range: range(25, 5), metadata: { PiCreation: { kind: 'title' } } },
      ],
    },
  })
}

it('keeps trims, overlaps and mute state aligned through the last title without naming private or unused media', () => {
  const result = otio(cut)
  checkEdit(result)
  const text = JSON.stringify(result)
  expect(text).toContain('raw.mp4')
  expect(text).not.toContain('editor')
  expect(text).not.toContain(unused.asset)
  expect(text).not.toContain(video.poster)
})

it('keeps a detached J-cut on its own trim without also adding the video sound', () => {
  const result = otio({
    ...emptyCut('edit'),
    fps: 25,
    clips: [
      { ...picture, id: 'blank', source: undefined, frames: 4 },
      { ...picture, frames: 8, speed: 1, inFrame: 5 },
    ],
    sounds: [{ id: 'own', start: ['shot', -2, 'cut', 'own'], track: 'dialogue', frames: 6, volume: 1, fadeIn: 0, fadeOut: 0 }],
  })
  expect(result).toMatchObject({
    tracks: {
      children: [
        { kind: 'Video', children: [gap(4), clip(video, 5, 8)] },
        { kind: 'Audio', children: [gap(2), clip(video, 3, 6), gap(4)] },
      ],
    },
  })
})

it('keeps overlay stacking order, holds and the source span of a reversed ramp even when the top layer starts earlier', () => {
  const edit: Cut = {
    ...emptyCut('edit'),
    fps: 25,
    overlays: [
      {
        ...picture,
        source: video,
        lane: 1,
        start: 10,
        frames: 10,
        volume: 0,
        retime: {
          reverse: true,
          phase: 0.5,
          curve: [
            { frame: 0, speed: 1 },
            { frame: 10, speed: 3 },
          ],
        },
      },
      { ...picture, id: 'hold', source: video, lane: 1, start: 5, frames: 10, retime: { freeze: true } },
      { ...picture, id: 'first', source: still, lane: 1, start: 0, frames: 3, inFrame: 0, speed: 1 },
    ],
  }
  expect(otio(edit)).toMatchObject({
    tracks: {
      children: [
        { children: [gap(20)] },
        { children: [clip(still, 0, 3), gap(7), { ...clip(video, 9.5, 10), effects: [{ time_scalar: -2 }] }] },
        { children: [gap(5), { ...clip(video, 9, 10), effects: [{ OTIO_SCHEMA: 'FreezeFrame.1' }] }, gap(5)] },
      ],
    },
  })
  expect(portability(edit).join('')).toContain('平均速度')
})

it('warns about edits that the recipient must rebuild, not excluded or disabled effects', () => {
  const edit: Cut = {
    ...emptyCut('edit'),
    clips: [
      { ...picture, source: still, speed: 1, effects: [{ type: 'grain', amount: 1, disabled: true }] },
      { ...picture, id: 'excluded', excluded: true, transition: 'fade', transitionFrames: 3 },
    ],
  }
  expect(portability(edit)).toEqual([])
  const review = portability({
    ...cut,
    clips: [
      {
        ...picture,
        group: 'group',
        transition: 'dissolve',
        transitionFrames: 3,
        effects: [{ type: 'mask', mask: { shape: 'ellipse', x: 0.5, y: 0.5, width: 1, height: 1 } }],
      },
    ],
    adjustments: [{ id: 'layer', name: 'layer', start: 0, frames: 4, effects: [{ type: 'flipX' }] }],
  }).join('')
  for (const lost of ['分组', '遮罩', '调整图层', '转场', '静音', '标记']) expect(review).toContain(lost)
})

const installed = ['otioconvert', 'otiostat'].every((name) =>
  (process.env['PATH'] ?? '').split(delimiter).some((dir) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))),
)
it.skipIf(!installed)('round-trips through OpenTimelineIO as equal-duration tracks at the cut rate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-otio-'))
  const processes = localProcesses(() => {})
  try {
    const input = join(dir, 'timeline.otio')
    const output = join(dir, 'imported.otio')
    await writeFile(input, JSON.stringify(otio(cut)))
    const converted = await processes.run({ name: 'OTIO', command: 'otioconvert', args: ['-i', input, '-o', output, '-m', 'None'] })
    expect(converted.code, converted.tail.join('\n')).toBe(0)
    checkEdit(JSON.parse(await readFile(output, 'utf8')))
    const report: string[] = []
    const stats = await processes.run({ name: 'OTIO', command: 'otiostat', args: [output], onLine: (_, line) => report.push(line) })
    expect(stats.code, stats.tail.join('\n')).toBe(0)
    expect(report).toContain('Tracks are the same length: True')
    expect(report).toContain('total duration: RationalTime(30, 25)')
  } finally {
    await processes.close()
    await rm(dir, { recursive: true, force: true })
  }
})
