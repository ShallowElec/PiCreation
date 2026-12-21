import { access, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localProcesses } from '../testing'
import type { Cut, FilmSource } from '../shared/timeline'
import { preflightCut, renderCut, renderedFrames, srtOf } from './render'

const media = (ext: 'mp4' | 'wav', letter: string) => letter.repeat(64) + '.' + ext
const video = (asset: string): FilmSource => ({ asset, kind: 'video', duration: 1, name: '画面' })
const sound = (asset: string): FilmSource => ({ asset, kind: 'audio', duration: 2, name: '录音' })

function cut(a: FilmSource, b: FilmSource, voice: FilmSource): Cut {
  return {
    id: 'cut',
    name: '测试剪辑',
    fps: 24,
    width: 64,
    height: 36,
    clips: [
      { id: 'a', name: 'A', source: a, inFrame: 0, frames: 24, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 },
      {
        id: 'b',
        name: 'B',
        source: b,
        inFrame: 0,
        frames: 24,
        speed: 1,
        fit: 'cover',
        transition: 'dissolve',
        transitionFrames: 6,
        volume: 1,
      },
    ],
    sounds: [{ id: 'voice', start: 6, frames: 36, track: 'dialogue', source: voice, inFrame: 0, volume: 0.4, fadeIn: 3, fadeOut: 3 }],
    captions: [{ id: 'caption', start: 6, frames: 24, text: '潮汐来信\n父亲的录音', soundId: 'voice' }],
    locked: [],
    muted: [],
    solo: [],
    sync: [],
  }
}

describe('film render', () => {
  it('locates blank cues and accepts audio rounded to the nearest sample', async () => {
    const frame = video(media('mp4', 'd'))
    const value = cut(frame, frame, sound(media('wav', 'b')))
    value.captions[0]!.text = '  '
    value.sounds[0]!.source.duration = 1.5 - 0.00001
    const issues = await preflightCut(value, async () => '/approved/media')
    expect(issues.errors).toEqual([expect.objectContaining({ code: 'empty-caption', item: 'caption' })])
  })
  it('keeps dissolve timing equal to the sequential picture timeline and rejects overflow', async () => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    value.captions[0]!.start = 47
    const check = await preflightCut(value, async () => '/approved/media')
    expect(renderedFrames(value)).toBe(48)
    expect(check.durationFrames).toBe(48)
    expect(check.errors).toContainEqual(expect.objectContaining({ code: 'caption-overflow' }))
    expect(srtOf(cut(source, source, sound(media('wav', 'b'))))).toContain('00:00:00,250 --> 00:00:01,250')
  })

  it('preflights missing assets, encoder availability, source windows and audio overflow', async () => {
    const source = video(media('mp4', 'c'))
    const voice = sound(media('wav', 'd'))
    const value = cut(source, source, voice)
    value.clips[0]!.inFrame = 24
    value.sounds[0]!.start = 30
    const check = await preflightCut(value, async () => undefined, { encoders: [], format: 'mp4' })
    expect(check.errors.map((error) => error.code)).toEqual(
      expect.arrayContaining(['missing-media', 'source-range', 'audio-overflow', 'encoder']),
    )
  })
})

describe('real FFmpeg export', () => {
  let directory = ''
  let processes: ReturnType<typeof localProcesses> | undefined
  afterAll(async () => {
    await processes?.close()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  const a = video(media('mp4', 'e'))
  const b = video(media('mp4', 'f'))
  const voice = sound(media('wav', '0'))
  const paths = new Map<string, string>()
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'picreation-film-'))
    processes = localProcesses(() => {})
    const make = async (args: string[]) => {
      const result = await processes!.run({ name: 'fixture', command: 'ffmpeg', args, onLine: () => {} })
      expect(result.code).toBe(0)
    }
    const red = join(directory, 'red.mp4')
    const blue = join(directory, 'blue.mp4')
    const wav = join(directory, 'voice.wav')
    await make([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=64x36:r=24:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-shortest',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      red,
    ])
    await make([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=64x36:r=24:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:duration=1',
      '-shortest',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      blue,
    ])
    await make(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', wav])
    paths.set(a.asset, red)
    paths.set(b.asset, blue)
    paths.set(voice.asset, wav)
  })

  it.each([
    ['mp4', 'embedded'],
    ['webm', 'none'],
    ['mp4', 'burn'],
  ] as const)('decodes the exported %s with the %s subtitle option', async (format, captions) => {
    const exported = await renderCut({
      cut: cut(a, b, voice),
      runtime: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['mpeg4', 'libvpx-vp9', 'aac', 'libopus'], process: processes! },
      resolve: (asset) => paths.get(asset),
      dir: join(directory, captions),
      format,
      captions,
    })
    expect((await stat(exported.output)).size).toBeGreaterThan(1_000)
    expect(exported.inspection).toMatchObject({ width: 64, height: 36, audio: true })
    expect(exported.inspection.frames).toBeGreaterThanOrEqual(47)
    expect(exported.inspection.frames).toBeLessThanOrEqual(49)
    expect(Math.abs(exported.inspection.duration - 2)).toBeLessThanOrEqual(1 / 24 + 0.001)
    await Promise.all(Object.values(exported.inspection.framesAt).map((path) => access(path)))
  })
})
