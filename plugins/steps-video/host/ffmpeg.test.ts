import { describe, expect, it } from 'vitest'
import { cutArgs, encodersOf, joinArgs, muxArgs, probedOf, progressOf, type Clip, type Cut } from './ffmpeg.ts'

describe('ffmpeg', () => {
  it.each([
    ['a time into the run', 'out_time_us=500000', 0.25],
    ['the end of the run', 'progress=end', 1],
    ['a time past the end', 'out_time_us=2500000', 1],
    ['a time below 0 at the very start', 'out_time_us=-23220', 0],
    ['no time yet', 'out_time_us=N/A', null],
    ['a line of another key', 'frame=12', null],
  ])('progress lines become a fraction of the duration: %s', (_, line, fraction) => {
    expect(progressOf(line, 2)).toBe(fraction)
  })

  const cut = (c: Partial<Cut>): Cut => ({
    input: '/in/clip.webm',
    output: '/run/trimmed.mp4',
    start: 1.25,
    end: 3.5,
    encoders: ['libx264', 'h264_videotoolbox', 'libsvtav1', 'libvpx-vp9', 'aac'],
    ...c,
  })
  /** The value after `flag` in `args`. */
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

  it.each([
    ['H.264 where the FFmpeg has libx264', cut({}), 'libx264', ['-crf', '18', '-preset', 'medium']],
    [
      'H.264 by the system on a Mac, with the app’s LGPL build',
      cut({ encoders: ['h264_videotoolbox', 'libsvtav1', 'libvpx-vp9', 'aac'] }),
      'h264_videotoolbox',
      ['-allow_sw', '1', '-qmax', '32'],
    ],
    ['AV1 with the app’s LGPL build elsewhere', cut({ encoders: ['libsvtav1', 'libvpx-vp9', 'aac'] }), 'libsvtav1', ['-crf', '24']],
    ['VP9 when that is all there is', cut({ encoders: ['libvpx-vp9'] }), 'libvpx-vp9', ['-crf', '24', '-b:v', '0']],
  ])('arguments for a frame-accurate cut: %s', (_, c, encoder, quality) => {
    const args = cutArgs(c)
    // Seeking before the input, so the cut starts on the frame asked for and lasts the range.
    expect(args.slice(0, 6)).toEqual(['-ss', '1.25', '-i', '/in/clip.webm', '-t', '2.25'])
    expect(after(args, '-c:v')).toBe(encoder)
    expect(args.join(' ')).toContain(quality.join(' '))
    expect(after(args, '-pix_fmt')).toBe('yuv420p')
    // libx264 refuses an odd width or height in yuv420p, so the size is cropped to even first.
    expect(after(args, '-vf')).toBe('crop=trunc(iw/2)*2:trunc(ih/2)*2')
    expect(args.at(-1)).toBe('/run/trimmed.mp4')
  })

  it.each([
    ['none', undefined, ['copy']],
    ['AAC', 'aac', ['copy']],
    ['Vorbis, which MP4 does not hold', 'vorbis', ['aac', '-b:a', '192k']],
    ['AC-3, which MP4 holds but the page cannot play', 'ac3', ['aac', '-b:a', '192k']],
  ])('a cut keeps the audio as it is where MP4 holds it: %s', (_, audio, codec) => {
    const args = cutArgs(cut(audio ? { audio } : {}))
    expect(args.slice(args.indexOf('-c:a') + 1, args.indexOf('-c:a') + 1 + codec.length)).toEqual(codec)
  })

  it('a cut without a video encoder says which it needs', () => {
    expect(() => cutArgs(cut({ encoders: ['aac', 'mpeg4'] }))).toThrow('libx264、SVT-AV1 或 VP9')
  })

  it('the encoders are the rows of ffmpeg’s list, not its legend', () => {
    const listed = [
      'Encoders:',
      ' V..... = Video',
      ' A..... = Audio',
      ' ------',
      ' V....D libx264               libx264 H.264',
      ' A....D aac                  AAC',
    ]
    expect(encodersOf(listed)).toEqual(['libx264', 'aac'])
  })

  const stream = { codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '30000/1001', r_frame_rate: '30/1' }
  it.each([
    ['as stored', [stream], { width: 1920, height: 1080 }],
    ['turned by its display matrix', [{ ...stream, side_data_list: [{ rotation: -90 }] }], { width: 1080, height: 1920 }],
    ['turned by an older rotate tag', [{ ...stream, tags: { rotate: '270' } }], { width: 1080, height: 1920 }],
    ['at its nominal rate when the average is unknown', [{ ...stream, avg_frame_rate: '0/0' }], { fps: 30 }],
    ['with the codec of its audio', [stream, { codec_type: 'audio', codec_name: 'opus' }], { audio: 'opus' }],
  ])('a probe reads a video %s', (_, streams, expected) => {
    const probed = probedOf(JSON.stringify({ streams, format: { duration: '4.004000' } }))
    expect(probed).toMatchObject({ width: 1920, height: 1080, fps: 30000 / 1001, duration: 4.004, ...expected })
  })

  const clip = (c: Partial<Clip>): Clip => ({ path: '/in/clip.mp4', width: 1280, height: 720, fps: 25, duration: 4, codec: 'h264', ...c })

  it.each([
    ['both with sound', { audio: 'aac' }, { audio: 'aac' }, ['[0:a:0]aformat', '[1:a:0]aformat', 'concat=n=2:v=1:a=1']],
    ['silence for the part without', { audio: 'aac' }, {}, ['anullsrc=r=48000:cl=stereo,aformat', 'atrim=end=5[a1]', 'concat=n=2:v=1:a=1']],
    ['no sound when neither has any', {}, {}, ['concat=n=2:v=1:a=0']],
  ])('a join fits the continuation to the input’s size and rate, %s', (_, input, continuation, parts) => {
    const args = joinArgs({
      input: clip(input),
      continuation: clip({ path: '/run/more.mp4', width: 960, height: 960, fps: 16, duration: 5, ...continuation }),
      output: '/run/joined.mp4',
      encoders: ['libx264'],
    })
    expect(args.slice(0, 4)).toEqual(['-i', '/in/clip.mp4', '-i', '/run/more.mp4'])
    const graph = after(args, '-filter_complex') ?? ''
    expect(graph).toContain('[1:v:0]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720')
    expect(graph).toContain('fps=25')
    for (const part of parts) expect(graph).toContain(part)
    expect(args.includes('[a]')).toBe(parts.some((p) => p.includes('a=1')))
  })

  it.each([
    ['copies a picture MP4 plays, and mixes the video’s sound 6 dB down when kept', clip({ audio: 'aac' }), true, 'copy', true],
    ['replaces the video’s sound when it is not kept', clip({ audio: 'aac' }), false, 'copy', false],
    ['takes the new sound alone for a video without any', clip({}), true, 'copy', false],
    ['encodes again a picture MP4 would not play', clip({ codec: 'prores', audio: 'pcm_s16le' }), true, 'libx264', true],
  ])('a mux %s', (_, video, keep, codec, mixed) => {
    const args = muxArgs({ video, sound: '/run/voice.wav', keep, output: '/run/voiced.mp4', encoders: ['libx264'] })
    expect(after(args, '-c:v')).toBe(codec)
    expect(args.join(' ').includes('[0:a:0]volume=-6dB')).toBe(mixed)
    expect(args.slice(args.indexOf('-map', 5), args.indexOf('-map', 5) + 2)).toEqual(['-map', mixed ? '[a]' : '1:a:0'])
    expect(after(args, '-t')).toBe('4')
  })
})
