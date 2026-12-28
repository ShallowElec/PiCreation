import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { whiteOf } from '../label/testing'
import { localProcesses } from '../testing'
import { loadSharp } from '../loadSharp'
import { playedCut, type Cut, type FilmSource } from '../shared/timeline'
import { fakeFfmpeg } from './fakeFfmpeg'
import { preflightCut, renderCut, renderedFrames, renderStills, srtOf, type FilmRuntime } from './render'

vi.mock(import('node:os'), async (original) => ({ ...(await original()), availableParallelism: () => 32 }))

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

let folder: string
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'picreation-render-'))
})
afterAll(() => rm(folder, { recursive: true, force: true }))

describe('film render', () => {
  it('refuses a main-track-only movie or still when the cut includes another picture', async () => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    value.overlays = [{ ...value.clips[0]!, source, id: 'overlay', lane: 1, start: 0 }]
    const { runtime, runs } = fakeFfmpeg(value, ['libx264', 'aac'])
    const film = { cut: value, runtime, resolve: () => '/approved/media', dir: folder, format: 'mp4', captions: 'none' } as const
    const reason = /支持多轨.*版本.*导出/
    expect((await preflightCut(value, film.resolve, film)).errors[0]?.message).toMatch(reason)
    await expect(renderCut(film)).rejects.toThrow(reason)
    await expect(renderStills(film, [0])).rejects.toThrow(reason)
    expect(runs).toHaveLength(0)
  })

  it.each([
    ['cut', { adjustments: [{ id: 'a1', name: '镜像', start: 0, frames: 24, effects: [{ type: 'flipX' }] }] }],
    ['cut', { captionStyle: { color: '#FF0000' } }],
    ['clips', { transition: 'push', transitionFrames: 6 }],
    ['clips', { transform: { x: 0, y: 0, scale: 1, rotation: 90, opacity: 1 } }],
    ['clips', { grade: { exposure: 1, temperature: 0, contrast: 1, saturation: 1 } }],
    ['clips', { effects: [{ type: 'flipX' }] }],
    ['clips', { blend: 'multiply' }],
    ['clips', { retime: { reverse: true } }],
    ['clips', { retime: { freeze: true } }],
    ['sounds', { retime: { curve: [{ frame: 0, speed: 0.5 }] } }],
    ['sounds', { retime: { preservePitch: false } }],
    ['sounds', { keyframes: [{ frame: 0, volume: 0 }] }],
    ['sounds', { spatial: { pan: 1, distance: 0 } }],
    ['sounds', { master: { gain: 1, enhance: false, denoise: true } }],
    ['captions', { style: { size: 8 } }],
    ['captions', { animation: { type: 'rise' } }],
    ['captions', { positions: [{ frame: 0, x: 0, y: 0 }] }],
    ['captions', { timings: [{ from: 0, to: 1, start: 0, end: 6 }] }],
  ] as const)('blocks an export that would ignore edits on %s: %o', async (track, edit) => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    Object.assign(track === 'cut' ? value : value[track][0]!, edit)
    expect((await preflightCut(value, (asset) => asset)).errors[0]?.message).toMatch(/支持多轨/)
  })

  it('allows editing notes, unused presets and inactive layers on a legacy cut', async () => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    value.direction = '保留原声'
    value.chapters = [{ id: 'opening', name: '序幕', kind: 'chapter', start: 0, frames: 24 }]
    value.effectPresets = [{ name: '镜像', effects: [{ type: 'flipX' }] }]
    value.adjustments = [{ ...value.effectPresets[0]!, id: 'a1', disabled: true, start: 0, frames: 24 }]
    value.overlays = [{ ...value.clips[0]!, source, id: 'overlay', lane: 1, start: 0, excluded: true }]
    value.clips[0] = { ...value.clips[0]!, protected: true, group: 'pair', blend: 'normal', keyframes: [] }
    value.captions[0]!.template = { id: 'opening', part: 'titles', source: 'first' }
    value.captionStyle = {}
    expect((await preflightCut(value, (asset) => asset)).errors).toEqual([])
  })

  it('skips muted audio and unrequested subtitles but never drops a title with them', async () => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    value.muted = ['dialogue']
    value.sounds[0]!.spatial = { pan: 1, distance: 0 }
    value.captions[0]!.animation = { type: 'rise' }
    const check = () => preflightCut(value, (asset) => asset, { captions: 'none' })
    expect((await check()).errors).toEqual([])
    value.captions[0]!.lane = 1
    expect((await check()).errors[0]?.message).toMatch(/支持多轨/)
  })

  it.each([
    ['names a blank cue it leaves out', 'srt' as const, ['caption']],
    ['does not look at cues that are not exported', 'none' as const, []],
  ])('%s, and accepts audio rounded to the nearest sample', async (_, captions, named) => {
    const frame = video(media('mp4', 'd'))
    const value = cut(frame, frame, sound(media('wav', 'b')))
    Object.assign(value.captions[0]!, { text: '  ', review: true, start: 40 })
    value.sounds[0]!.source!.duration = 1.5 - 0.00001
    const issues = await preflightCut(value, async () => '/approved/media', { captions })
    expect([issues.errors, issues.warnings.map(({ code, item }) => [code, item])]).toEqual([[], named.map((id) => ['empty-caption', id])])
  })
  it('keeps dissolve timing equal to the sequential picture timeline and rejects overflow', async () => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    value.captions[0]!.start = 47
    const check = await preflightCut(value, async () => '/approved/media')
    expect(renderedFrames(value)).toBe(48)
    expect(check.durationFrames).toBe(48)
    expect(check.errors).toContainEqual(expect.objectContaining({ code: 'caption-overflow' }))
    expect(srtOf(playedCut(cut(source, source, sound(media('wav', 'b')))))).toContain('00:00:00,250 --> 00:00:01,250')
    // What a split has parted is read as one line while it meets.
    const halves = cut(source, source, sound(media('wav', 'b')))
    halves.captions = [6, 18, 32].map((start, i) => ({ ...halves.captions[0]!, id: `half-${i}`, start, frames: 12 }))
    expect(srtOf(playedCut(halves)).match(/.* --> .*/g)).toEqual(['00:00:00,250 --> 00:00:01,250', '00:00:01,333 --> 00:00:01,833'])
  })

  it('numbers SRT cues in playback order after a clip moves, keeping simultaneous lines in order', () => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    value.captions = [
      { id: 'a1', start: ['a', 0], frames: 24, text: '回去敲门' },
      { id: 'b1', start: ['b', 0], frames: 24, text: '还有一封信' },
      { id: 'b2', start: ['b', 0], frames: 12, text: '车铃响' },
    ]
    value.clips.reverse()
    expect(srtOf(playedCut(value)).trim().split('\n\n')).toEqual([
      '1\n00:00:00,000 --> 00:00:01,000\n还有一封信',
      '2\n00:00:00,000 --> 00:00:00,500\n车铃响',
      '3\n00:00:01,000 --> 00:00:02,000\n回去敲门',
    ])
  })

  it('keeps two separate calls in the SRT when an edit puts identical dialogue back to back', () => {
    const source = video(media('mp4', 'a'))
    const value = cut(source, source, sound(media('wav', 'b')))
    value.captions = [
      { id: 'call', start: ['a', 0], frames: 24, text: '听得见吗？' },
      { id: 'echo', start: ['b', 0], frames: 24, text: '听得见吗？' },
    ]
    expect(srtOf(playedCut(value)).trim().split('\n\n')).toEqual([
      '1\n00:00:00,000 --> 00:00:01,000\n听得见吗？',
      '2\n00:00:01,000 --> 00:00:02,000\n听得见吗？',
    ])
  })

  it('preflights missing assets, encoder availability, source windows and audio overflow', async () => {
    const source = video(media('mp4', 'c'))
    const voice = sound(media('wav', 'd'))
    const value = cut(source, source, voice)
    value.clips[0]!.inFrame = 24
    value.sounds[0]!.start = 30
    const check = await preflightCut(value, async () => undefined, { runtime: fakeFfmpeg(value, []).runtime, format: 'mp4' })
    expect(check.errors.map((error) => error.code)).toEqual(
      expect.arrayContaining(['missing-media', 'source-range', 'audio-overflow', 'encoder']),
    )
  })

  it('exports a clip whose version is too short for it, and says by how much its last picture is held', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    value.clips[0]!.frames = 36
    const { errors, warnings } = await preflightCut(value, async () => '/approved/media')
    expect(errors).toEqual([])
    expect(warnings).toEqual([{ code: 'source-range', message: '素材比镜头短 0.5s，最后一帧会停住', item: 'a' }])
  })

  it('does not block an export on a muted sound and warns about unreviewed subtitle delivery', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    value.sounds[0] = { ...value.sounds[0]!, start: 30 }
    value.captions[0] = { ...value.captions[0]!, review: true }
    value.muted = ['dialogue']
    const checked = await preflightCut(value, async () => '/approved/media', { captions: 'burn' })
    expect(checked.errors).not.toContainEqual(expect.objectContaining({ code: 'audio-overflow' }))
    expect(checked.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'muted-sound' }),
        expect.objectContaining({ code: 'caption-review', item: 'caption' }),
      ]),
    )
  })

  it('preflights the required audio encoder only for audible sounds', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    const { runtime } = fakeFfmpeg(value, ['libx264'])
    const withAudio = await preflightCut(value, async () => '/approved/media', { runtime, format: 'mp4' })
    expect(withAudio.errors).toContainEqual(expect.objectContaining({ code: 'encoder', message: '没有可用的音频编码器' }))

    value.muted = ['dialogue']
    const silent = await preflightCut(value, async () => '/approved/media', { runtime, format: 'mp4' })
    expect(silent.errors).not.toContainEqual(expect.objectContaining({ message: '没有可用的音频编码器' }))
  })

  it.each([
    ['refuses captions to be burned in', 'burn', 1, ['当前 FFmpeg 不支持烧录字幕，请改用「内嵌字幕」或「单独 SRT」']],
    ['takes captions to be embedded', 'embedded', 1, []],
    ['takes a film without captions', 'burn', 0, []],
  ] as const)('%s when FFmpeg cannot draw them', async (_, captions, count, said) => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    value.captions.length = count
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, { 'filter=subtitles': 'an unknown filter' })
    const { errors } = await preflightCut(value, async () => '/approved/media', { runtime, captions })
    expect(errors.map(({ message }) => message)).toEqual(said)
  })

  it.each([
    ['refuses captions to be burned in', 'burn', 1, ['当前 FFmpeg 不支持烧录字幕，请改用「内嵌字幕」或「单独 SRT」']],
    ['takes captions to be embedded', 'embedded', 1, []],
    ['takes a film without captions', 'burn', 0, []],
  ] as const)('%s when FFmpeg cannot draw them', async (_, captions, count, said) => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    value.captions.length = count
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, { 'filter=subtitles': 'an unknown filter' })
    const { errors } = await preflightCut(value, async () => '/approved/media', { runtime, captions })
    expect(errors.map(({ message }) => message)).toEqual(said)
  })

  const h264 = ['libsvtav1', 'libx264', 'h264_videotoolbox', 'h264_mf', 'h264_amf', 'h264_vaapi', 'h264_qsv', 'h264_nvenc']
  it.each([
    { listed: h264, broken: [], encoder: 'h264_nvenc', codec: 'H.264' },
    { listed: h264, broken: ['h264_nvenc'], encoder: 'h264_qsv', codec: 'H.264' },
    { listed: h264, broken: h264.slice(6), encoder: 'h264_vaapi', codec: 'H.264' },
    { listed: h264, broken: h264.slice(5), encoder: 'h264_amf', codec: 'H.264' },
    { listed: h264, broken: h264.slice(4), encoder: 'h264_mf', codec: 'H.264' },
    { listed: h264, broken: h264.slice(3), encoder: 'h264_videotoolbox', codec: 'H.264' },
    { listed: h264, broken: h264.slice(2), encoder: 'libx264', codec: 'H.264' },
    { listed: ['mpeg4', 'libsvtav1', 'h264_nvenc'], broken: ['h264_nvenc'], encoder: 'libsvtav1', codec: 'AV1' },
  ])('makes an MP4 with $encoder when $broken do not work here', async ({ listed, broken, encoder, codec }) => {
    const source = video(media('mp4', 'c'))
    const value = { ...cut(source, source, sound(media('wav', 'd'))), sounds: [] }
    const { runtime, encoded } = fakeFfmpeg(value, [...listed, 'aac'], (name) => broken.includes(name))
    const check = await preflightCut(value, async () => '/approved/media', { runtime, format: 'mp4' })
    expect(check).toMatchObject({ codec, errors: [] })
    expect(check.warnings.map((warning) => warning.message)).toEqual(
      codec === 'AV1' ? ['没有可用的 H.264 编码器，将使用 AV1，旧设备可能无法播放'] : [],
    )
    await renderCut({ cut: value, runtime, resolve: () => '/approved/media', dir: join(folder, encoder), format: 'mp4', captions: 'none' })
    expect(encoded().map((args) => args[args.indexOf('-c:v') + 1])).toEqual([encoder])
  })

  it('lets a Mac without a hardware encoder make its H.264 in software', async () => {
    const source = video(media('mp4', 'c'))
    const value = { ...cut(source, source, sound(media('wav', 'd'))), sounds: [] }
    // Asked for a constant quality, as it is first, Apple's encoder does not open there.
    let trials = 0
    const { runtime, encoded } = fakeFfmpeg(value, ['libsvtav1', 'h264_videotoolbox', 'aac'], (name) => {
      return name === 'h264_videotoolbox' && ++trials === 1
    })
    await renderCut({ cut: value, runtime, resolve: () => '/approved/media', dir: join(folder, 'mac'), format: 'mp4', captions: 'none' })
    expect(encoded()).toHaveLength(1)
    expect(encoded()[0]!.join(' ')).toMatch(/-c:v h264_videotoolbox -allow_sw 1 (?!.*-q:v)/)
  })

  it('says there is no encoder when neither H.264 nor AV1 works, whatever else FFmpeg lists', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    const { runtime } = fakeFfmpeg(value, ['mpeg4', 'h264_nvenc', 'aac'], (name) => name === 'h264_nvenc')
    const check = await preflightCut(value, async () => '/approved/media', { runtime, format: 'mp4' })
    expect(check.errors).toEqual([{ code: 'encoder', message: '没有可用的视频编码器' }])
    expect(check.codec).toBeUndefined()
  })

  it('tries the encoders once for each size, and again when the FFmpeg in use changes', async () => {
    const source = video(media('mp4', 'c'))
    const hd = { ...cut(source, source, sound(media('wav', 'd'))), width: 1920, height: 1080 }
    const listed = ['h264_nvenc', 'libx264', 'aac']
    const { runtime, tried } = fakeFfmpeg(hd, listed, (name, width) => name === 'h264_nvenc' && width > 4096)
    const check = (value: Cut, tools: FilmRuntime = runtime) => preflightCut(value, async () => '/approved/media', { runtime: tools })
    await check(hd)
    await check(hd)
    expect(tried()).toEqual(['h264_nvenc'])
    await check({ ...hd, width: 7680, height: 4320 })
    expect(tried()).toEqual(['h264_nvenc', 'h264_nvenc', 'libx264'])
    await check(hd, { ...runtime, encoders: [...listed] })
    expect(tried()).toHaveLength(4)
  })

  it('tries an encoder that failed again after a minute, and the first of all only once when it works', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => void vi.useRealTimers())
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    let full = true
    const { runtime, tried } = fakeFfmpeg(value, ['h264_nvenc', 'libsvtav1', 'aac'], (name) => name === 'h264_nvenc' && full)
    const codecAfter = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms)
      return (await preflightCut(value, async () => '/approved/media', { runtime })).codec
    }
    expect(await codecAfter(0)).toBe('AV1')
    full = false
    expect(await codecAfter(50_000)).toBe('AV1')
    expect(await codecAfter(20_000)).toBe('H.264')
    expect(await codecAfter(86_400_000)).toBe('H.264')
    expect(tried()).toEqual(['h264_nvenc', 'libsvtav1', 'h264_nvenc'])
  })

  it('tries the next encoder when one hangs in its driver, where not even a kill ends it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    const { runtime } = fakeFfmpeg(value, ['h264_nvenc', 'libsvtav1', 'aac'], (name) => name === 'h264_nvenc' && 'hangs')
    const check = preflightCut(value, async () => '/approved/media', { runtime })
    await vi.advanceTimersByTimeAsync(35_000)
    expect((await check).codec).toBe('AV1')
  })

  it('tries an encoder that hung no more, whatever the size, as each trial leaves an FFmpeg in the driver', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    const { runtime, tried } = fakeFfmpeg(value, ['h264_nvenc', 'libsvtav1', 'aac'], (name) => name === 'h264_nvenc' && 'hangs')
    for (const width of [64, 64, 128]) {
      const check = preflightCut({ ...value, width }, async () => '/approved/media', { runtime })
      await vi.advanceTimersByTimeAsync(86_400_000)
      await check
    }
    expect(tried()).toEqual(['h264_nvenc', 'libsvtav1', 'libsvtav1', 'libsvtav1'])
  })

  it('starts the film over with the next encoder when one that passed its trial gives up in the middle, and tells of AV1', async () => {
    const source = video(media('mp4', 'c'))
    const short = cut(source, source, sound(media('wav', 'd')))
    const value = { ...short, clips: Array.from({ length: 17 }, (_, i) => ({ ...short.clips[i % 2]!, id: `clip ${i}` })) }
    let parts = 0
    const { runtime, encoded } = fakeFfmpeg(value, ['h264_nvenc', 'libsvtav1', 'aac'], (name, _, trial) => {
      return name === 'h264_nvenc' && !trial && ++parts > 1
    })
    const film = { cut: value, resolve: () => '/approved/media', dir: join(folder, 'over'), format: 'mp4', captions: 'none' } as const
    const { inspection } = await renderCut({ ...film, runtime })
    expect(encoded().map((args) => `${args[args.indexOf('-c:v') + 1]} ${args.at(-1)}`)).toEqual([
      ...['h264_nvenc part-0.mp4', 'h264_nvenc part-1.mp4'],
      ...['libsvtav1 part-0.mp4', 'libsvtav1 part-1.mp4', 'libsvtav1 part-2.mp4'],
    ])
    expect(inspection.warnings).toEqual([{ code: 'encoder', message: '视频使用 AV1 编码，旧设备可能无法播放' }])
  })

  it('says that no encoder got through the film, and starts with the first again next time', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    let full = true
    const { runtime, encoded } = fakeFfmpeg(value, ['h264_nvenc', 'libsvtav1', 'aac'], (_name, _width, trial) => full && !trial)
    const film = { cut: value, resolve: () => '/approved/media', dir: join(folder, 'none'), format: 'mp4', captions: 'none' } as const
    await expect(renderCut({ ...film, runtime })).rejects.toThrow('视频编码失败，请关闭占用显存或内存的程序后重试')
    full = false
    await renderCut({ ...film, runtime })
    expect(encoded().map((args) => args[args.indexOf('-c:v') + 1])).toEqual(['h264_nvenc', 'libsvtav1', 'h264_nvenc'])
  })

  it('blames no clip when FFmpeg is gone as it looks for the one that broke the encoding', async () => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    const { runtime, encoded } = fakeFfmpeg(value, ['libx264', 'aac'], (_name, _width, trial) => !trial)
    const process: FilmRuntime['process'] = {
      run: (spec) => (encoded().length ? Promise.reject(new Error('spawn ffmpeg ENOENT')) : runtime.process.run(spec)),
    }
    const film = { cut: value, resolve: () => '/approved/media', dir: join(folder, 'gone'), format: 'mp4', captions: 'none' } as const
    await expect(renderCut({ ...film, runtime: { ...runtime, process } })).rejects.toThrow('FFmpeg 无法启动，请重试')
  })

  it.each(['part-0.mp4', 'film.mp4'])('says that the disk is full when %s does not fit, and tries no other encoder', async (file) => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    const { runtime, encoded } = fakeFfmpeg(value, ['h264_nvenc', 'libsvtav1', 'aac'], undefined, { [file]: 'too large for the disk' })
    const film = { cut: value, resolve: () => '/approved/media', dir: join(folder, 'disk'), format: 'mp4', captions: 'none' } as const
    await expect(renderCut({ ...film, runtime })).rejects.toThrow('磁盘空间不足，腾出空间后重试')
    expect(encoded()).toHaveLength(1)
  })

  it.each([
    ['libx264', /-threads:v [1-8] /],
    ['libsvtav1', /-svtav1-params lp=[1-3] /],
  ] as const)('bounds filter and %s parallelism in the HD trial and the export on a many-core host', async (encoder, limit) => {
    const source = video(media('mp4', 'c'))
    const value = { ...cut(source, source, sound(media('wav', 'd'))), width: 1920, height: 1080 }
    const { runtime, runs } = fakeFfmpeg(value, [encoder, 'aac'])
    await renderCut({
      cut: value,
      runtime,
      resolve: () => '/approved/media',
      dir: join(folder, `hd-${encoder}`),
      format: 'mp4',
      captions: 'none',
    })
    const pictures = runs.filter((args) => args.includes(encoder))
    expect(pictures.map((args) => args.at(-1))).toEqual(['-', 'part-0.mp4'])
    for (const args of pictures) {
      const output = args.slice(args.lastIndexOf('-i') + 1).join(' ')
      expect(output).toMatch(/-filter_complex_threads [1-8] /)
      expect(output).toMatch(limit)
    }
  })

  it('shares a WebM out among the cores, which libvpx leaves to be asked for', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    const { runtime, encoded } = fakeFfmpeg(value, ['libvpx-vp9', 'libopus'])
    await renderCut({ cut: value, runtime, resolve: () => '/approved/media', dir: join(folder, 'webm'), format: 'webm', captions: 'none' })
    expect(encoded()[0]!.join(' ')).toMatch(/-deadline realtime .*-row-mt 1/)
  })

  it('opens few of the files of a long film at a time, and decodes each video with one thread', async () => {
    const source = video(media('mp4', 'c'))
    const short = cut(source, source, sound(media('wav', 'd')))
    const value: Cut = {
      ...short,
      clips: Array.from({ length: 120 }, (_, i) => ({ ...short.clips[i % 2]!, id: `clip ${i}` })),
      sounds: Array.from({ length: 100 }, (_, i) => ({ ...short.sounds[0]!, id: `sound ${i}`, start: 24 * i })),
    }
    const { runtime, runs, encoded } = fakeFfmpeg(value, ['libx264', 'aac'])
    const path = `C:/Users/${'a'.repeat(150)}.mp4`
    await renderCut({ cut: value, runtime, resolve: () => path, dir: join(folder, 'long'), format: 'mp4', captions: 'none' })
    for (const args of encoded()) {
      const line = args.join(' ')
      const videos = line.split(`-i ${path}`).length - 1
      expect(videos).toBeLessThanOrEqual(9)
      expect(line.split(`-threads 1 -noaccurate_seek -ss 0 -i ${path}`).length - 1).toBe(videos)
    }
    // As much as a command may hold on Windows.
    expect(Math.max(...runs.map((args) => args.join(' ').length))).toBeLessThan(32_767)
    // Mixed in groups, no sound starts before the group it is mixed in.
    expect(runs.join(' ')).not.toContain('adelay=-')
    // Every sound of the film goes into one mix, every mix but the last into one more, and none is timed by its first sound.
    const mixes = runs.filter((args) => /^(sound-\d+\.wav|film\.mp4)$/.test(args.at(-1)!))
    const groups = mixes.slice(0, -1).map((args) => args.at(-1)!)
    const mixed = mixes.flatMap((args) => args.slice(0, -1).filter((arg) => arg === path || arg.startsWith('sound-')))
    expect(mixed.sort()).toEqual([...Array.from({ length: 120 + 100 }, () => path), ...groups].sort())
    for (const args of mixes) expect(args.join(' ')).toMatch(/amix=[^;]*,asetpts=N\/SR\/TB\[mix\]/)
  })

  it('places and times every sound by its samples, and stretches only what plays at another speed', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    value.clips[0]!.frames = 20
    value.clips[1]!.speed = 0.5
    const { runtime, runs } = fakeFfmpeg(value, ['libx264', 'aac'])
    await renderCut({ cut: value, runtime, resolve: () => '/approved/media', dir: join(folder, 'sound'), format: 'mp4', captions: 'none' })
    const film = runs.find((args) => args.at(-1) === 'film.mp4')!
    const [first, voice, second, mix] = film[film.indexOf('-filter_complex') + 1]!.split(';')
    expect(first).not.toContain('atempo')
    expect(voice).toContain('adelay=12000S')
    expect(second).toMatch(/atempo=0.5,.*adelay=40000S/)
    expect(mix).toMatch(/amix=.*,asetpts=N\/SR\/TB\[mix\]$/)
  })

  /** What the last FFmpeg of an export of `value` mixes its sound from. */
  const mixed = async (value: Cut, state?: Parameters<typeof fakeFfmpeg>[3]) => {
    const { runtime, runs } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, state)
    await renderCut({ cut: value, runtime, resolve: (asset) => asset, dir: join(folder, 'mixed'), format: 'mp4', captions: 'none' })
    const film = runs.find((args) => args.at(-1) === 'film.mp4')!
    return film[film.indexOf('-filter_complex') + 1]!
  }

  it('plays a detached sound out of the file of its clip, at the speed of the clip, and leaves it out with the clip', async () => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, source)
    Object.assign(value.clips[0]!, { inFrame: 6, speed: 0.5 })
    const { source: _source, inFrame: _inFrame, ...sound } = value.sounds[0]!
    value.sounds = [{ ...sound, start: ['a', 0, 'cut', 'own'], frames: 24, cutEnd: true }]
    const heard =
      'atrim=start=0.25:duration=0.5,asetpts=PTS-0.25/TB,aresample=async=1:first_pts=0,atempo=0.5,volume=0.4,afade=t=in:st=0:d=0.125,afade=t=out:st=0.875:d=0.125'
    expect(await mixed(value)).toContain(heard)
    value.clips[0]!.excluded = true
    expect(await mixed(value)).not.toContain('volume=0.4')
  })

  it('goes on without a detached sound whose clip has been given a take without one, and says which', async () => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'd')), sound(media('wav', 'e')))
    const { source: _source, inFrame: _inFrame, ...own } = value.sounds[0]!
    value.sounds.push({ ...own, id: 'own', start: ['a', 0, 'cut', 'own'], frames: 24, volume: 0.7, track: 'effects' })
    expect(await mixed(value)).toContain('volume=0.7')
    const state = { [media('mp4', 'c')]: 'without a sound' } as const
    const graph = await mixed(value, state)
    expect(graph).toContain('volume=0.4')
    expect(graph).not.toContain('volume=0.7')
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, state)
    const check = await preflightCut(value, (asset) => asset, { runtime })
    expect(check).toMatchObject({ errors: [], warnings: [{ code: 'sound-review', item: 'own' }] })
    value.muted = ['effects']
    expect((await preflightCut(value, (asset) => asset, { runtime })).warnings).toEqual([])
  })

  it.each(['subtitles', 'font', 'audio'])('stops the %s preflight process without starting another probe', async (step) => {
    const value = cut(video(media('mp4', 'a')), video(media('mp4', 'b')), sound(media('wav', 'c')))
    const { source: _source, inFrame: _inFrame, ...own } = value.sounds[0]!
    value.sounds = value.clips.map(({ id, frames }): Cut['sounds'][number] => ({
      ...own,
      id: `own-${id}`,
      start: [id, 0, 'cut', 'own'],
      frames,
    }))
    value.captions = [{ id: 'cue', start: 0, frames: 12, text: 'Signal' }]
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'])
    const controller = new AbortController()
    const events: string[] = []
    const run: typeof runtime.process.run = async (request) => {
      const phase = request.command === 'ffprobe' ? 'audio' : request.args.includes('verbose') ? 'font' : 'subtitles'
      if (request.args.includes('-c:v')) return runtime.process.run(request)
      events.push(phase)
      if (phase === step) {
        request.signal?.addEventListener('abort', () => events.push('stopped'))
        controller.abort()
      }
      return runtime.process.run(request)
    }
    const check = preflightCut(value, (asset) => asset, {
      runtime: { ...runtime, process: { run } },
      captions: 'burn',
      signal: controller.signal,
    })
    await expect(check).rejects.toMatchObject({ code: 'refused' })
    expect(events.slice(-2)).toEqual([step, 'stopped'])
  })

  it('refuses a sound whose own file has no audio', async () => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'd')), sound(media('wav', 'e')))
    await expect(mixed(value, { [media('wav', 'e')]: 'without a sound' })).rejects.toThrow('声音「录音」没有音频')
  })

  it.each([4 / 3, 1.5, 3])('plays a sound at %f times the speed no further than its file of two seconds goes', async (speed) => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'd')))
    value.sounds[0]!.speed = speed
    expect(await mixed(value)).toContain('atrim=start=0:duration=2,')
  })

  it('refuses a film whose sound ends before the last one of the cut does', async () => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    const dir = join(folder, 'short')
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, { [join(dir, 'film.mp4')]: 'short of sound' })
    await expect(renderCut({ cut: value, runtime, resolve: (asset) => asset, dir, format: 'mp4', captions: 'none' })).rejects.toThrow(
      '导出声音与时间线不一致',
    )
  })

  it('makes the film stereo whatever starts it, and plays a sound of one channel in both as loud as it is', async () => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'c')), sound(media('wav', 'd')))
    value.sounds[0]!.start = 0
    const { runtime, runs } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, { [media('wav', 'd')]: 'in mono' })
    const dir = join(folder, 'stereo')
    await renderCut({ cut: value, runtime, resolve: (asset) => asset, dir, format: 'mp4', captions: 'none' })
    const film = runs.find((args) => args.at(-1) === 'film.mp4')!
    const [clip, voice] = film[film.indexOf('-filter_complex') + 1]!.split(';')
    expect(clip).toContain('aformat=channel_layouts=stereo')
    expect(voice).toContain('pan=stereo|c0=c0|c1=c0')
  })

  it('exports a video and its own sound up to where its last frame ends, though its file ends as that begins', async () => {
    const source = { ...video(media('mp4', 'c')), duration: 81 / 16 }
    const value = { ...cut(source, source, source), fps: 60, captions: [] }
    value.clips = [{ ...value.clips[0]!, frames: 303 }]
    const { source: _source, inFrame: _inFrame, ...own } = value.sounds[0]!
    value.sounds = [{ ...own, start: ['a', 0, 'cut', 'own'], frames: 303, cutEnd: true }]
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'])
    const run: FilmRuntime['process']['run'] = (job) => {
      const slow = (line: string) => line.replace('"duration":"10"', '"duration":"5"').replace('60/1', '16/1')
      const own = job.args.at(-1) === source.asset
      return runtime.process.run({ ...job, onLine: (stream, line) => job.onLine?.(stream, own ? slow(line) : line) })
    }
    const film = { cut: value, dir: join(folder, 'last'), format: 'mp4', captions: 'none' } as const
    const made = await renderCut({ ...film, runtime: { ...runtime, process: { run } }, resolve: (asset) => asset })
    expect(made.inspection.frames).toBe(303)
  })

  const damaged = (state: NonNullable<Parameters<typeof fakeFfmpeg>[3]>[string], file = media('mp4', 'd')) => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'd')), sound(media('wav', 'e')))
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, { [file]: state })
    const dir = join(folder, 'damaged')
    return renderCut({ cut: value, runtime, resolve: (asset) => asset, dir, format: 'mp4', captions: 'none' })
  }
  it('exports a video that ffprobe warns about', async () => {
    expect((await damaged('warned about')).inspection.frames).toBe(48)
  })
  it.each([
    ['镜头「B」', 'broken off', media('mp4', 'd')],
    ['声音「录音」', 'broken off', media('wav', 'e')],
    ['部分素材', 'broken off, says FFmpeg 8.0', media('mp4', 'd')],
  ] as const)('warns once of %s when a file is %s', async (what, state, file) => {
    const { inspection } = await damaged(state, file)
    expect(inspection.warnings).toEqual([{ code: 'incomplete-media', message: `${what}的文件不完整，请检查后再发布` }])
  })
  it.each(['of no known kind', 'without a picture that decodes', 'cut off'] as const)('names the clip whose file is %s', async (state) => {
    await expect(damaged(state)).rejects.toThrow('镜头「B」无法读取')
  })

  it('turns every source into BT.709, an untagged video from what a player takes it for by its height', async () => {
    const sharp = await loadSharp()
    const picture = join(folder, 'picture.png')
    await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).toFile(picture)
    const chains = async (height: number) => {
      const value = { ...cut(video(media('mp4', 'c')), video(media('mp4', 'd')), sound(media('wav', 'e'))), height }
      value.clips.push({ ...value.clips[0]!, id: 'c', source: { asset: `${'f'.repeat(64)}.png`, kind: 'image', name: '图片' } })
      const { runtime, encoded } = fakeFfmpeg(value, ['libx264', 'aac'], undefined, { [media('mp4', 'd')]: 'tagged' })
      const dir = join(folder, `colours-${height}`)
      const resolve = (asset: string) => (asset.endsWith('png') ? picture : asset)
      await renderCut({ cut: value, runtime, resolve, dir, format: 'mp4', captions: 'none' })
      const [args] = encoded()
      return args![args!.indexOf('-filter_complex') + 1]!.split(';').slice(0, 3)
    }
    for (const chain of [...(await chains(576)), ...(await chains(720))]) {
      expect(chain).toContain('out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int')
      expect(chain).toContain('setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709')
    }
    const assumed = (chain: string) => chain.includes(':in_color_matrix=bt709')
    expect((await chains(576)).map(assumed)).toEqual([false, false, false])
    expect((await chains(720)).map(assumed)).toEqual([true, false, false])
  })

  it('gives FFmpeg no markup in a caption to draw into the picture, and leaves the text alone in a file of captions', async () => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'd')), sound(media('wav', 'e')))
    value.captions[0]!.text = '{旁白}<轻声>C:\\new'
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'])
    const written = async (captions: 'burn' | 'srt') => {
      const dir = join(folder, captions)
      await renderCut({ cut: value, runtime, resolve: (asset) => asset, dir, format: 'mp4', captions })
      return readFile(join(dir, 'captions.srt'), 'utf8')
    }
    // Between what opens a code or a tag and the text stands a word joiner, which shows as nothing.
    expect(await written('burn')).toContain('\n\\{\u2060旁白}<\u2060轻声>C:\\\u2060new\n')
    expect(await written('srt')).toContain('\n{旁白}<轻声>C:\\new\n')
  })

  /** A font file with a face for each of `faces`: its names, and the height of its line where its em is 1000. */
  const fontFile = (faces: { full: string; postscript: string; line: number }[], outlines = 'glyf') => {
    const parts: Buffer[] = []
    let end = 12 + 4 * faces.length
    const put = (part: Buffer) => {
      parts.push(part)
      end += part.length
      return end - part.length
    }
    const starts = faces.map(({ full, postscript, line }) => {
      const [head, windows, names] = [Buffer.alloc(54), Buffer.alloc(78), Buffer.alloc(30)]
      head.writeUInt16BE(1000, 18)
      windows.writeInt16BE(line - 200, 74)
      windows.writeInt16BE(200, 76)
      const texts = [full, postscript].map((text) => Buffer.from(text, 'utf16le').swap16())
      ;[0, 2, 30, 3, 1, 0x409, 4, texts[0]!.length, 0, 3, 1, 0x409, 6, texts[1]!.length, texts[0]!.length].forEach((value, i) =>
        names.writeUInt16BE(value, 2 * i),
      )
      const tables = Object.entries({ 'OS/2': windows, [outlines]: Buffer.alloc(0), head, name: Buffer.concat([names, ...texts]) })
      const list = Buffer.alloc(12 + 16 * tables.length)
      list.writeUInt16BE(tables.length, 4)
      tables.forEach(([tag, table], i) => {
        list.write(tag, 12 + 16 * i, 'latin1')
        list.writeUInt32BE(put(table), 20 + 16 * i)
        list.writeUInt32BE(table.length, 24 + 16 * i)
      })
      return put(list)
    })
    const top = Buffer.alloc(12 + 4 * faces.length)
    top.write('ttcf', 'latin1')
    ;[faces.length, ...starts].forEach((value, i) => top.writeUInt32BE(value, 8 + 4 * i))
    return Buffer.concat([top, ...parts])
  }
  const arial = { full: 'Arial Bold', postscript: 'Arial-BoldMT', line: 1117 }
  const hei = { full: 'Hei Bold', postscript: 'Hei-Bold', line: 1500 }

  // 4.4 % of 288 lines is 12.672, the em; what FFmpeg is told is the height of a line.
  it.each<[string, string, string, string[], string]>([
    ['Latin letters', 'glyf', 'fonts.ttc', ['{}, 0, Arial-BoldMT'], 'Fontname=Arial Bold,Fontsize=14.154624,'],
    ['Chinese that Arial lacks', 'glyf', 'fonts.ttc', ['{}, 0, Arial-BoldMT', '{}, 1, Hei-Bold'], 'Fontname=Hei Bold,Fontsize=19.008,'],
    ['a font with PostScript outlines', 'CFF ', 'fonts.otc', ['{}, -1, Hei-Bold'], 'Fontname=Hei-Bold,Fontsize=19.008,'],
    ['a font on Windows', 'glyf', 'Fonts/fonts.ttc', ['Hei-Bold, 0, Hei-Bold'], 'Fontname=Hei Bold,Fontsize=19.008,'],
    ['a font whose file is gone', 'glyf', 'fonts.ttc', ['/gone.ttf, 0, Hei-Bold'], 'Fontsize=12.672,'],
  ])('burns captions in as large as the preview shows them, in %s', async (what, outlines, file, chosen, style) => {
    const root = await mkdtemp(join(folder, 'fonts-'))
    const path = join(root, file)
    await mkdir(join(root, 'Fonts'))
    await writeFile(path, fontFile([arial, hei], outlines))
    vi.stubEnv('WINDIR', root)
    onTestFinished(() => void vi.unstubAllEnvs())
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'd')), sound(media('wav', 'e')))
    const { runtime, encoded } = fakeFfmpeg(value, ['libx264', 'aac'])
    const said = chosen.map((font) => `[Parsed_subtitles_0 @ 0x55] fontselect: (Arial, 700, 0) -> ${font.replace('{}', path)}`)
    const run: typeof runtime.process.run = (options) => {
      if (options.args.includes('verbose')) for (const line of said) options.onLine?.('stderr', line)
      return runtime.process.run(options)
    }
    const burning = { runtime: { ...runtime, process: { run } }, resolve: (asset: string) => asset, dir: join(root, 'film') }
    const { inspection } = await renderCut({ cut: value, ...burning, format: 'mp4', captions: 'burn' })
    expect(encoded()[0]!.join(' ')).toContain(`force_style='${style}`)
    expect(inspection.warnings.map(({ code }) => code)).toEqual(what.endsWith('gone') ? ['caption-size'] : [])
  })

  it.each([
    [
      'refuses to burn in captions no font has the letters of',
      ['706F', '5854'],
      ['没有能显示这些字幕的字体，请安装后重试，或改用「内嵌字幕」'],
      [],
    ],
    ['refuses it where there is no font at all', ['0'], ['没有能显示这些字幕的字体，请安装后重试，或改用「内嵌字幕」'], []],
    ['names the odd letter that no font has', ['706F'], [], ['没有字体能显示「灯」']],
  ])('%s', async (_, codes, errors, warnings) => {
    const source = video(media('mp4', 'c'))
    const value = cut(source, source, sound(media('wav', 'e')))
    value.captions[0]!.text = '灯塔a'.slice(0, codes.length > 1 ? 2 : 3)
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'])
    const run: typeof runtime.process.run = (options) => {
      if (options.args.includes('verbose'))
        for (const code of codes)
          options.onLine?.('stderr', `[sub @ 0x55] fontselect: failed to find any fallback with glyph 0x${code} for font: (Arial, 700, 0)`)
      return runtime.process.run(options)
    }
    const check = await preflightCut(value, async () => '/media', { runtime: { ...runtime, process: { run } }, captions: 'burn' })
    const said = (issues: typeof check.errors) => issues.filter(({ code }) => code === 'caption-font').map(({ message }) => message)
    expect([said(check.errors), said(check.warnings)]).toEqual([errors, warnings])
  })

  it('asks for the captions’ font by the letters they have most of, not by one that comes first', async () => {
    const value = cut(video(media('mp4', 'c')), video(media('mp4', 'd')), sound(media('wav', 'e')))
    value.captions[0]!.text = '한灯塔，灯塔'
    const dir = join(folder, 'letters')
    const { runtime } = fakeFfmpeg(value, ['libx264', 'aac'])
    await renderCut({ cut: value, runtime, resolve: (asset) => asset, dir, format: 'mp4', captions: 'burn' })
    expect(await readFile(join(dir, 'letters.srt'), 'utf8')).toMatch(/灯塔.*한/)
  })
})

describe('real FFmpeg export', () => {
  let directory = ''
  let processes: ReturnType<typeof localProcesses> | undefined
  const encoders = ['libsvtav1', 'libvpx-vp9', 'aac', 'libopus']
  const runtime = (): FilmRuntime => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders, process: processes! })
  afterAll(async () => {
    await processes?.close()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  const a = video(media('mp4', 'e'))
  const b = video(media('mp4', 'f'))
  const voice = sound(media('wav', '0'))
  const paths = new Map<string, string>()
  const make = async (args: string[]) => {
    const result = await processes!.run({ name: 'fixture', command: 'ffmpeg', args, onLine: () => {} })
    expect(result.code).toBe(0)
  }
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'picreation-film-'))
    processes = localProcesses(() => {})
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
    const late = join(directory, 'late.mp4')
    await make([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      red,
      '-i',
      wav,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      late,
    ])
    paths.set(media('mp4', '1'), late)
    paths.set(a.asset, red)
    paths.set(b.asset, blue)
    paths.set(voice.asset, wav)
  })

  it.each([
    ['mp4', 'embedded'],
    ['webm', 'none'],
    ['mp4', 'burn'],
  ] as const)('decodes the exported %s with the %s subtitle option', async (format, captions) => {
    const timeline = cut(a, b, voice)
    // Not every computer has a font for the Chinese, without which it is not burnt in.
    if (captions === 'burn') timeline.captions[0]!.text = 'Letters by tide\nHis recordings'
    const exported = await renderCut({
      cut: timeline,
      runtime: runtime(),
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

  it.each(['mp4', 'webm'] as const)('embeds a caption in %s with all of its text, also what looks like markup', async (format) => {
    const timeline = cut(a, b, voice)
    timeline.captions[0]!.text = '<music> C:\\new 1<2 & 3'
    const film = { cut: timeline, dir: join(directory, `markup-${format}`), format, captions: 'embedded' } as const
    const { output } = await renderCut({ ...film, runtime: runtime(), resolve: (asset) => paths.get(asset) })
    const read: string[] = []
    const args = ['-loglevel', 'error', '-i', output, '-map', '0:s', '-f', 'srt', '-']
    await processes!.run({ name: 'captions', command: 'ffmpeg', args, onLine: (_, line) => read.push(line) })
    expect(read.join('\n').replaceAll('\u2060', '')).toContain('\n<music> C:\\new 1<2 & 3\n')
  })

  it.each(['mp4', 'webm'] as const)('takes nothing into %s of what a clip’s file says of itself, such as its chapters', async (format) => {
    const [about, private_] = [join(directory, 'about'), join(directory, 'private.mp4')]
    await writeFile(about, ';FFMETADATA1\ntitle=录音\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=和妈妈的电话\n')
    const inputs = ['-i', paths.get(a.asset)!, '-f', 'ffmetadata', '-i', about]
    await make(['-loglevel', 'error', '-y', ...inputs, '-map', '0', '-map_metadata', '1', '-c', 'copy', private_])
    const film = { cut: cut(a, b, voice), dir: join(directory, `private-${format}`), format, captions: 'none' } as const
    const resolve = (asset: string) => (asset === a.asset ? private_ : paths.get(asset))
    const { output } = await renderCut({ ...film, runtime: runtime(), resolve })
    let said = ''
    const args = ['-v', 'error', '-show_chapters', '-show_entries', 'stream=codec_type:format_tags', '-of', 'json', output]
    await processes!.run({ name: 'ffprobe', command: 'ffprobe', args, onLine: (_, line) => (said += line) })
    expect(JSON.parse(said)).toMatchObject({ chapters: [], streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] })
    expect(said).not.toMatch(/录音|电话/)
  })

  it('gives an MP4 that opens on a picture the sound of the clip after it, up to the end', async () => {
    const still: FilmSource = { asset: `${'a'.repeat(64)}.png`, kind: 'image', name: '图片' }
    const path = join(directory, 'still.png')
    const white = { width: 64, height: 36, channels: 3 as const, background: 'white' }
    await (await loadSharp())({ create: white }).png().toFile(path)
    const timeline = cut(still, a, voice)
    timeline.clips[0]!.frames = 48
    // From inside its file: FFmpeg makes the silence before a sound without waiting for the first of it.
    Object.assign(timeline.clips[1]!, { inFrame: 6, frames: 12 })
    timeline.sounds = []
    const { inspection } = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => (asset === still.asset ? path : paths.get(asset)),
      dir: join(directory, 'picture-first'),
      format: 'mp4',
      captions: 'none',
    })
    const silent = inspection.warnings.filter(({ code }) => code === 'silence')
    expect(silent).toEqual([expect.objectContaining({ start: 0, end: expect.closeTo(2, 1) as number })])
    expect(inspection.soundEnd).toBeCloseTo(2.5, 1)
  })

  it.each(['mp4', 'webm'] as const)('has the sound of %s last as long as its picture, silent after the last of it', async (format) => {
    const still: FilmSource = { asset: `${'c'.repeat(64)}.png`, kind: 'image', name: '图片' }
    const path = join(directory, 'last.png')
    await (
      await loadSharp()
    )({ create: { width: 64, height: 36, channels: 3, background: 'white' } })
      .png()
      .toFile(path)
    const timeline = cut(a, still, voice)
    const [first, second] = timeline.clips
    timeline.clips = [
      { ...first!, frames: 24, transition: 'cut', transitionFrames: 0 },
      { ...second!, frames: 48, transition: 'cut', transitionFrames: 0 },
    ]
    timeline.sounds = []
    const { inspection } = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => (asset === still.asset ? path : paths.get(asset)),
      dir: join(directory, `silent-end-${format}`),
      format,
      captions: 'none',
    })
    expect(inspection.soundEnd).toBeCloseTo(3, 1)
    const silent = inspection.warnings.filter(({ code }) => code === 'silence')
    expect(silent).toEqual([expect.objectContaining({ start: expect.closeTo(1, 1) as number, end: expect.closeTo(3, 1) as number })])
  })

  it.each(['clip', 'sound track'])('has a sound begin as long after its picture as in its file, on a %s', async (place) => {
    const path = join(directory, 'microphone.mp4')
    const inputs = ['-i', paths.get(a.asset)!, '-itsoffset', '1.5', '-i', paths.get(voice.asset)!]
    await make(['-loglevel', 'error', '-y', ...inputs, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', path])
    const recording = { ...video(media('mp4', '2')), duration: 3.5 }
    const timeline = cut(recording, b, recording)
    const [clip, next] = timeline.clips
    // Two seconds from a quarter of one on; the clip after them is silent, so that nothing of them may be heard there.
    const taken = { inFrame: 6, frames: 48 }
    timeline.clips = [
      { ...clip!, ...taken, volume: place === 'clip' ? 1 : 0 },
      { ...next!, frames: 36, speed: 0.5, volume: 0, transition: 'cut', transitionFrames: 0 },
    ]
    timeline.sounds = place === 'clip' ? [] : [{ ...timeline.sounds[0]!, ...taken, start: 0 }]
    const { inspection } = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => (asset === recording.asset ? path : paths.get(asset)),
      dir: join(directory, `late-${place}`),
      format: 'mp4',
      captions: 'none',
    })
    const silent = inspection.warnings.filter(({ code }) => code === 'silence')
    expect(silent).toEqual([
      expect.objectContaining({ start: 0, end: expect.closeTo(1.25, 1) as number }),
      expect.objectContaining({ start: expect.closeTo(2, 1) as number, end: expect.closeTo(3.5, 1) as number }),
    ])
  })

  it.each([
    ['at the foot of the picture', 1280, 720, undefined],
    ['where the person put it', 640, 360, 50],
    ['as high in an upright picture', 360, 640, 50],
  ])('burns a caption in %s, %i × %i, as the preview shows it', async (_, width, height, captionHeight) => {
    const timeline: Cut = { ...cut(a, b, voice), width, height, ...(captionHeight !== undefined && { captionHeight }) }
    // Which FFmpeg takes for a tag, and would leave out.
    timeline.captions[0]!.text = '<Ferry>'
    const exported = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => paths.get(asset),
      dir: await mkdtemp(join(directory, 'caption-')),
      format: 'webm',
      captions: 'burn',
    })
    const { data, info } = await (
      await loadSharp()
    )(exported.inspection.framesAt.middle)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const lines = new Set<number>()
    for (let i = 0; i < data.length; i += info.channels) {
      if (Math.min(data[i]!, data[i + 1]!, data[i + 2]!) > 180) lines.add(Math.floor(i / info.channels / info.width))
    }
    // The line of text is 1.28 × 4.4 % high and ends at the height asked for; its letters stand inside it.
    const foot = height * (1 - (captionHeight ?? 8) / 100)
    expect(lines.size).toBeGreaterThan(5)
    expect(Math.min(...lines)).toBeGreaterThan(foot - height * 0.07)
    expect(Math.max(...lines)).toBeLessThan(foot)
    expect(Math.max(...lines)).toBeGreaterThan(foot - height * 0.03)
  })

  describe('captions set higher than they have room', () => {
    /** The rows of the picture halfway that have letters, of an upright film with `texts` one after another at 90 %. */
    const rows = async (captionHeight: number, ...texts: string[]) => {
      const timeline: Cut = { ...cut(a, b, voice), width: 360, height: 640, captionHeight }
      timeline.captions = texts.map((text, i) => ({ id: `line-${i}`, start: i ? 20 : 0, frames: i || texts.length < 2 ? 28 : 12, text }))
      const { inspection } = await renderCut({
        cut: timeline,
        runtime: runtime(),
        resolve: (asset) => paths.get(asset),
        dir: await mkdtemp(join(directory, 'high-')),
        format: 'webm',
        captions: 'burn',
      })
      const sharp = await loadSharp()
      const { data, info } = await sharp(inspection.framesAt.middle).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      const lit = new Set<number>()
      for (let i = 0; i < data.length; i += info.channels)
        if (Math.min(data[i]!, data[i + 1]!, data[i + 2]!) > 180) lit.add(Math.floor(i / info.channels / info.width))
      return { count: lit.size, top: Math.min(...lit), foot: Math.max(...lit), warnings: inspection.warnings.map(({ code }) => code) }
    }

    it.each([
      ['of three lines', 'Ferry\nFerry\nFerry'],
      ['of one line FFmpeg breaks', 'Ferry ferry ferry ferry ferry ferry ferry ferry ferry ferry ferry ferry'],
    ])('%s come down until all their lines are in the picture', async (_, text) => {
      const [middle, high] = [await rows(40, text), await rows(90, text)]
      expect(Math.abs(high.count - middle.count)).toBeLessThan(4)
      expect(high.top).toBeLessThan(640 * 0.03)
      expect(high.warnings).not.toContain('caption-height')
    })

    it('leave others of the film where the person put them', async () => {
      const { foot } = await rows(90, 'Ferry\nFerry\nFerry\nFerry', 'Ferry')
      // FFmpeg takes the height in 288ths of the picture.
      expect(foot).toBeLessThan(640 * (0.1 + 1 / 288))
      expect(foot).toBeGreaterThan(640 * 0.07)
    })
  })

  it('joins a dissolve followed by a dip to black without skipping its outgoing fade', async () => {
    const timeline = cut(a, b, voice)
    timeline.clips.push({ ...timeline.clips[0]!, id: 'c', transition: 'fade', transitionFrames: 6 })
    const exported = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => paths.get(asset),
      dir: join(directory, 'dissolve-and-fade'),
      format: 'webm',
      captions: 'none',
    })
    expect(exported.inspection.frames).toBe(72)
  })

  it.each([24, 1])('keeps the exact frame count when a clip of %i frames and a hard cut precede a dissolve', async (frames) => {
    const timeline = cut(a, b, voice)
    timeline.clips[0]!.frames = frames
    timeline.clips[1] = { ...timeline.clips[1]!, transition: 'cut', transitionFrames: 0 }
    timeline.clips.push({ ...timeline.clips[0]!, id: 'c', frames: 24, transition: 'dissolve', transitionFrames: 8 })
    const result = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => paths.get(asset),
      dir: join(directory, `cut-then-dissolve-${frames}`),
      format: 'webm',
      captions: 'none',
    })
    expect(result.inspection).toMatchObject({ frames: frames + 48, fps: 24, audio: true })
  })

  it('holds the last picture of a video whose sound goes on after it', async () => {
    const source = { ...video(media('mp4', '1')), duration: 2 }
    const timeline = cut(source, b, voice)
    timeline.clips[0]!.frames = 48
    const result = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => paths.get(asset),
      dir: join(directory, 'long-sound'),
      format: 'webm',
      captions: 'none',
    })
    expect(result.inspection.frames).toBe(72)
  })

  it.each([
    // The film's first, middle and last frame fall on the source's pictures 36.25, 42.5 and 47.5.
    {
      what: 'of another rate, from past its first second',
      file: 'faster.mp4',
      rate: 30,
      moves: 60,
      from: 29,
      frames: 10,
      seen: [36, 42, 47],
    },
    { what: 'after a half-frame split', file: 'split.mp4', rate: 48, moves: 96, from: 24, phase: 0.5, frames: 3, seen: [49, 51, 53] },
    { what: 'whose times are rounded, as WebM does', file: 'rounded.webm', rate: 24, moves: 48, from: 0, frames: 3, seen: [0, 1, 2] },
    { what: 'that stands still in the clip', file: 'still.mp4', rate: 24, moves: 6, from: 30, frames: 10, seen: [5, 5, 5] },
    { what: 'that ends before the clip', file: 'short.mp4', rate: 24, moves: 48, from: 44, frames: 9, seen: [44, 47, 47] },
  ])('shows what a player does of a video $what', async ({ file, rate, moves, from, phase, frames, seen }) => {
    const path = join(directory, file)
    // Each picture is lighter than the one before it, over and over.
    const drawn = `color=s=64x36:r=${rate}:d=2,format=yuv420p,geq=lum='16+8*mod(N,27)':cb=128:cr=128,select='lt(n,${moves})'`
    const codec = file.endsWith('mp4') ? ['-c:v', 'mpeg4', '-q:v', '1'] : ['-c:v', 'libvpx-vp9', '-lossless', '1']
    const inputs = ['-f', 'lavfi', '-i', drawn, '-f', 'lavfi', '-i', 'sine=duration=2']
    await make(['-loglevel', 'error', '-y', ...inputs, '-fps_mode', 'vfr', ...codec, path])
    const timeline = cut({ ...a, duration: 2 }, b, voice)
    Object.assign(timeline, { clips: [{ ...timeline.clips[0]!, inFrame: from, frames }], sounds: [], captions: [] })
    if (phase) timeline.clips[0]!.retime = { phase }
    const dir = join(directory, `${file} film`)
    const { inspection } = await renderCut({ cut: timeline, runtime: runtime(), resolve: () => path, dir, format: 'mp4', captions: 'none' })
    expect(inspection.frames).toBe(frames)
    const sharp = await loadSharp()
    const lights = Object.values(inspection.framesAt).map(async (still) => (await sharp(still).raw().toBuffer())[0]!)
    expect((await Promise.all(lights)).map((light) => Math.round((light * 219) / 255 / 8))).toEqual(seen.map((n) => n % 27))
  })

  it('dissolves between two clips that are encoded apart', async () => {
    const sharp = await loadSharp()
    const files = new Map<string, string>()
    for (const [name, background] of Object.entries({ c: 'red', d: 'blue' })) {
      files.set(`${name.repeat(64)}.png`, join(directory, `${background}.png`))
      await sharp({ create: { width: 64, height: 36, channels: 3, background } })
        .png()
        .toFile(join(directory, `${background}.png`))
    }
    const [red, blue] = [...files.keys()].map((asset): FilmSource => ({ asset, kind: 'image', name: '画面' }))
    const timeline = cut(a, b, voice)
    const clip = { ...timeline.clips[0]!, frames: 4 }
    // Ten clips are encoded in halves; the second opens on the dissolve, and the film's middle is half-way through it.
    timeline.clips = Array.from({ length: 10 }, (_, i) => ({ ...clip, id: `${i}`, source: i < 5 ? red! : blue! }))
    timeline.clips[5] = { ...timeline.clips[5]!, transition: 'dissolve', transitionFrames: 4 }
    timeline.clips[9] = { ...timeline.clips[9]!, frames: 8 }
    timeline.sounds = []
    const result = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => files.get(asset),
      dir: join(directory, 'in-parts'),
      format: 'webm',
      captions: 'none',
    })
    expect(result.inspection.frames).toBe(44)
    const [r, , b2] = await sharp(result.inspection.framesAt.middle).removeAlpha().raw().toBuffer()
    expect(Math.abs(r! - b2!)).toBeLessThan(40)
    expect(r).toBeGreaterThan(80)
  })

  it('shows 「AI 生成」 at the top right, away from the captions, through the first 3 s, also where the film is encoded apart', async () => {
    const file = join(directory, 'grey.png')
    await (
      await loadSharp()
    )({ create: { width: 64, height: 36, channels: 3, background: '#405060' } })
      .png()
      .toFile(file)
    const timeline = cut({ asset: `${'8'.repeat(64)}.png`, kind: 'image', name: '画面' }, b, voice)
    // Nine clips are encoded in halves; the second starts at frame 50 and opens on the dissolve.
    const clips = Array.from({ length: 9 }, (_, i) => ({ ...timeline.clips[0]!, id: `${i}`, frames: 10 }))
    clips[5] = { ...clips[5]!, transition: 'dissolve', transitionFrames: 4 }
    Object.assign(timeline, { width: 1280, height: 720, clips, sounds: [], captions: [] })
    const film = { cut: timeline, dir: join(directory, 'mark'), format: 'webm', captions: 'none', mark: true } as const
    const { output } = await renderCut({ ...film, runtime: runtime(), resolve: () => file })
    const frames = [0, 49, 50, 71, 72]
    const select = `select='${frames.map((n) => `eq(n,${n})`).join('+')}'`
    await make(['-loglevel', 'error', '-i', output, '-vf', select, '-fps_mode', 'passthrough', join(film.dir, 'frame-%d.png')])
    const part = expect.closeTo(0.05, 2)
    const mark = { high: part, right: part, top: part }
    expect(await Promise.all(frames.map((_, i) => whiteOf(join(film.dir, `frame-${i + 1}.png`))))).toMatchObject([
      ...Array<typeof mark>(4).fill(mark),
      undefined,
    ])
  })

  it('crops a padded edge out of an enlarged picture without changing its frame count', async () => {
    const sharp = await loadSharp()
    const file = join(directory, 'edge.png')
    const stripe = await sharp({ create: { width: 64, height: 10, channels: 3, background: 'green' } })
      .png()
      .toBuffer()
    await sharp({ create: { width: 64, height: 36, channels: 3, background: 'red' } })
      .composite([{ input: stripe, gravity: 'south' }])
      .png()
      .toFile(file)
    const asset = 'b'.repeat(64) + '.png'
    const timeline = cut(a, b, voice)
    timeline.clips[0] = { ...timeline.clips[0]!, source: { asset, kind: 'image', name: '边缘' }, zoom: 2, panY: -1 }
    const result = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (id) => (id === asset ? file : paths.get(id)),
      dir: join(directory, 'enlarged'),
      format: 'webm',
      captions: 'none',
    })
    const pixels = await sharp(result.inspection.framesAt.first).removeAlpha().raw().toBuffer()
    expect(result.inspection.frames).toEqual(48)
    expect(pixels.at(-3)).toBeGreaterThan(190)
    expect(pixels.at(-2)).toBeLessThan(30)
  })

  it('shows black where a picture is cut out, whatever colour is left underneath', async () => {
    const sharp = await loadSharp()
    const path = join(directory, 'cut-out.png')
    const light = Buffer.from(Array.from({ length: 64 * 36 }, (_, i) => [224, 224, 224, i % 64 < 32 ? 0 : 255]).flat())
    await sharp(light, { raw: { width: 64, height: 36, channels: 4 } }).toFile(path)
    const timeline = cut({ asset: `${'9'.repeat(64)}.png`, kind: 'image', name: '抠图' }, b, voice)
    Object.assign(timeline, { clips: [{ ...timeline.clips[0]!, frames: 4 }], sounds: [], captions: [] })
    const film = { cut: timeline, dir: join(directory, 'cut-out'), format: 'webm', captions: 'none' } as const
    const { inspection } = await renderCut({ ...film, runtime: runtime(), resolve: () => path })
    const { data, info } = await sharp(inspection.framesAt.first).raw().toBuffer({ resolveWithObject: true })
    expect(data[8 * info.channels]).toBeLessThan(8)
    expect(data[56 * info.channels]).toBeGreaterThan(215)
  })

  it('renders a configured first-shot dip at the requested frame rate and dimensions', async () => {
    const timeline = cut(a, b, voice)
    timeline.clips[0] = { ...timeline.clips[0]!, transition: 'fade', transitionFrames: 12 }
    timeline.clips[1] = { ...timeline.clips[1]!, transition: 'cut', transitionFrames: 0 }
    const exported = await renderCut({
      cut: timeline,
      runtime: runtime(),
      resolve: (asset) => paths.get(asset),
      dir: join(directory, 'first-fade'),
      format: 'webm',
      captions: 'none',
    })
    expect(exported.inspection).toMatchObject({ width: 64, height: 36, fps: 24, frames: 48 })
    const pixels = await (await loadSharp())(exported.inspection.framesAt.first).raw().toBuffer()
    expect(Math.max(...pixels.subarray(0, 3))).toBeLessThan(8)
  })
})
