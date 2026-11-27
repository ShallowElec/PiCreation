import { describe, expect, it } from 'vitest'
import { cutArgs, encodersOf, probedOf, progressOf, type Cut } from './ffmpeg.ts'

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
    encoders: ['libx264', 'libsvtav1', 'libvpx-vp9', 'aac'],
    ...c,
  })
  /** The value after `flag` in `args`. */
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

  it.each([
    ['H.264 where the FFmpeg has libx264', cut({}), 'libx264', ['-crf', '18', '-preset', 'medium']],
    ['AV1 with the app’s LGPL build', cut({ encoders: ['libsvtav1', 'libvpx-vp9', 'aac'] }), 'libsvtav1', ['-crf', '24']],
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
})
