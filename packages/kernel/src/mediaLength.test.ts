import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { storeFiles, storeMedia } from './mediaFiles'
import { mediaTiming } from './mediaLength'
import { Project } from './project'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-length-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const hex = (text: string) => Buffer.from(text.replaceAll(' ', ''), 'hex')
const u32 = (n: number) => hex(n.toString(16).padStart(8, '0'))
const u32le = (n: number) => u32(n).reverse()
const zeros = (n: number) => Buffer.alloc(n)

const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([u32(body.length + 8), Buffer.from(type), body])
}
const track = (kind: string, header: Buffer) => box('trak', box('tkhd', header), box('mdia', box('hdlr', zeros(8), Buffer.from(kind))))
const lasts = (units: number) => Buffer.concat([zeros(20), u32(units)])
const typed = box('ftyp', Buffer.from('isom'))
const movie = (...held: Buffer[]) => box('moov', box('mvhd', zeros(12), u32(1000)), ...held)
const mp4 = (...tracks: Buffer[]) => Buffer.concat([typed, box('mdat', zeros(99)), movie(...tracks)])
/** Version 1 of an MP4's headers, whose times take 64 bits, behind a box whose size does too. */
const long = Buffer.concat([
  ...[box('ftyp', Buffer.from('isom')), u32(1), Buffer.from('mdat'), u32(0), u32(20), zeros(4)],
  box('moov', box('mvhd', hex('01'), zeros(19), u32(24)), track('vide', Buffer.concat([hex('01'), zeros(27), u32(0), u32(49)]))),
])

/** An element of a WebM, by its id in hex; its size takes one byte. */
const element = (id: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([hex(id), Buffer.of(0x80 | body.length), body])
}
const float = (n: number) => {
  const out = zeros(8)
  out.writeDoubleBE(n)
  return out
}
const webm = (...info: Buffer[]) =>
  Buffer.concat([
    element('1a45dfa3', element('4282', Buffer.from('webm'))),
    element('18538067', element('1549a966', element('2ad7b1', hex('0f4240')), ...info), element('1f43b675', zeros(40))),
  ])

/** An RF64 has the size of its sound in the chunk `ds64`, and none before the sound. */
const ds64 = Buffer.concat([Buffer.from('ds64'), u32le(28), zeros(8), u32le(2500), zeros(16)])
const wav = (size: number, more = zeros(0)) =>
  Buffer.concat([
    ...[Buffer.from(more.length ? 'RF64' : 'RIFF'), u32le(size), Buffer.from('WAVE'), more],
    ...[Buffer.from('LIST'), u32le(3), zeros(4), Buffer.from('fmt '), u32le(16), zeros(8), u32le(1000), zeros(4)],
    ...[Buffer.from('data'), u32le(size), zeros(2500)],
  ])

/** Frames of an MP3 of 44.1 kHz in stereo, of 128 kbit or of 64. */
const frames = (count: number, half = false) =>
  Buffer.concat(Array.from({ length: count }, () => (half ? [hex('fffb5000'), zeros(204)] : [hex('fffb9000'), zeros(413)])).flat())
/** An MP3 of `count` frames after a tag of 200 bytes and a frame that counts them, which are one frame longer than the sound. */
const mp3 = (count: number) => {
  const says = [Buffer.from('Info'), u32(15), u32(count), zeros(4 + 100 + 4), Buffer.from('LAME3.100'), zeros(12), hex('240240')]
  const first = Buffer.concat([hex('fffb9000'), zeros(32), ...says])
  return Buffer.concat([Buffer.from('ID3'), zeros(3), hex('00000148'), zeros(200), first, zeros(417 - first.length), frames(count)])
}
/** A frame of one channel that counts the others as Fraunhofer's encoder does. */
const counted = Buffer.concat([hex('fffb90c0'), zeros(32), Buffer.from('VBRI'), zeros(377)])
const FRAME = 1152 / 44_100

it('uses the same video file for a generation and an edit, but trusts only the engine about the last frame', async () => {
  const project = await Project.open(dir, 'p', '0.1.0')
  const path = join(dir, 'movie')
  await writeFile(path, webm(element('4489', float(5000))))
  const video = { kind: 'video' as const, width: 640, height: 480, fps: 16, duration: 81 / 16 }
  const made = await storeMedia(project, { ...video, file: path, mime: 'video/webm' })
  const edited = await storeMedia(project, { ...video, path, seed: 7 })
  expect(made).toEqual({ ...video, asset: expect.stringMatching(/\.webm$/) })
  expect(edited).toEqual({ ...made, duration: 5 })
})

it.each([
  ['M4A', Buffer.concat([box('ftyp', Buffer.from('M4A ')), movie(track('soun', lasts(2500)))]), 2.5],
  ['audio-only MP4', mp4(track('soun', lasts(2500))), 2.5],
  ['fragmented audio-only MP4', mp4(track('soun', lasts(0)), box('mvex')), undefined],
] as const)('keeps %s as sound both on the card and for a paid edit', async (_, bytes, duration) => {
  const project = await Project.open(dir, 'p', '0.1.0')
  const file = join(dir, 'output')
  await writeFile(file, bytes)
  const output = { kind: 'audio' as const, file, mime: 'audio/mp4', duration: 3 }
  const sound = await storeMedia(project, output)
  expect(sound.kind).toBe('audio')
  expect(sound.asset).toMatch(/\.mp4$/)
  expect(sound.duration).toBe(duration)
  expect(await storeFiles(project, output)).toEqual({ asset: sound.asset })
})

it.each([
  ['an engine returning a video as sound', mp4(track('vide', lasts(1000))), 'audio'],
  ['an engine returning a film with a soundtrack as sound', mp4(track('soun', lasts(1500)), track('vide', lasts(1000))), 'audio'],
  ['an engine returning an audio-only MP4 as a video', mp4(track('soun', lasts(1000))), 'video'],
  ['an engine returning sound as a video', wav(2500), 'video'],
] as const)('rejects %s', async (_, bytes, kind) => {
  const project = await Project.open(dir, 'p', '0.1.0')
  const file = join(dir, 'output')
  await writeFile(file, bytes)
  const output =
    kind === 'audio'
      ? { kind, file, mime: 'audio/wav', duration: 1 }
      : { kind, file, mime: 'video/mp4', duration: 1, width: 640, height: 480, fps: 24 }
  await expect(storeMedia(project, output)).rejects.toThrow('引擎返回的文件类型不对')
})

it.each<[string, Buffer, number | undefined]>([
  ['an MP4 as its picture, not its longer sound', mp4(track('soun', lasts(5100)), track('vide', lasts(5063))), 5.063],
  ['an MP4 of sound alone', mp4(track('soun', lasts(2500))), 2.5],
  ['an MP4 whose headers count in 64 bits', long, 49 / 24],
  ['an MP4 written as it streams, by nothing', mp4(track('vide', lasts(0))), undefined],
  ['an MP4 in fragments, whose tables hold the first, by nothing', mp4(track('vide', lasts(1000)), box('mvex')), undefined],
  [
    'an MP4 cut short after its headers, by nothing',
    Buffer.concat([typed, movie(track('vide', lasts(5063))), box('mdat', zeros(99))]).subarray(0, -30),
    undefined,
  ],
  [
    'an MP4 behind boxes that take more than a page of it',
    Buffer.concat([typed, zeros(8 * 2000).fill(box('free')), movie(track('vide', lasts(5063)))]),
    5.063,
  ],
  [
    'an MP4 behind boxes without end, by nothing',
    Buffer.concat([typed, zeros(8 * 100_000).fill(box('free')), movie(track('vide', lasts(5063)))]),
    undefined,
  ],
  ['a WebM by its own unit', webm(element('4489', float(3042))), 3.042],
  ['a WebM without a length, by nothing', webm(), undefined],
  ['a WebM cut short, by nothing', webm(element('4489', float(3042))).subarray(0, -30), undefined],
  ['a WAV', wav(2500), 2.5],
  ['a WAV written as it streams, by what is there', wav(0xffffffff), 2.5],
  ['a WAV cut short, by what is there', wav(9000), 2.5],
  ['an RF64 by its chunk of sizes, not what follows its sound', Buffer.concat([wav(0xffffffff, ds64), zeros(900)]), 2.5],
  ['an MP3 whose frames differ in size', Buffer.concat([frames(30), frames(10, true)]), 40 * FRAME],
  ['two MP3s joined, less what their encoder put round each', Buffer.concat([mp3(20), mp3(31)]), 49 * FRAME],
  ['an MP3 of Fraunhofer’s encoder without the frame that counts the others', Buffer.concat([counted, frames(20)]), 20 * FRAME],
  ['an MP3 cut short, by the frames it has whole', frames(20).subarray(0, -9), 19 * FRAME],
  ['an MP3 with something else between its frames, by nothing', Buffer.concat([frames(5), zeros(9), frames(5)]), undefined],
  ['a file cut short, by nothing', mp4(track('vide', lasts(5063))).subarray(0, -30), undefined],
])('times %s', async (_, bytes, seconds) => {
  const file = join(dir, 'media')
  await writeFile(file, bytes)
  const { duration: found } = await mediaTiming(file)
  expect(found === undefined ? found : Number(found.toFixed(6))).toBe(seconds === undefined ? seconds : Number(seconds.toFixed(6)))
})

it.each<[string, { duration: number; fps?: number }, number]>([
  ['a frame more, as its file ends when its last one begins', { duration: 81 / 16, fps: 16 }, 81 / 16],
  ['more than a frame more', { duration: 5.2, fps: 16 }, 5],
  ['less', { duration: 4, fps: 16 }, 5],
  ['more of a sound, which has no frames', { duration: 5.05 }, 5],
])('times a video of 5 s whose engine tells %s', async (_, told, seconds) => {
  const file = join(dir, 'media')
  await writeFile(file, webm(element('4489', float(5000))))
  expect((await mediaTiming(file, told)).duration).toBe(seconds)
})
