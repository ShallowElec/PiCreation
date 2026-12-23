import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mediaSeconds } from './mediaLength'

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
const mp4 = (...tracks: Buffer[]) =>
  Buffer.concat([box('ftyp', Buffer.from('isom')), box('mdat', zeros(99)), box('moov', box('mvhd', zeros(12), u32(1000)), ...tracks)])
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
/** One whose segment, written before its end was known, has a size of all ones. */
const webm = (...info: Buffer[]) =>
  Buffer.concat([element('1a45dfa3', element('4282', Buffer.from('webm'))), hex('18538067 01ffffffffffffff'), element('1549a966', ...info)])

const wav = (size: number) =>
  Buffer.concat([
    ...[Buffer.from('RIFF'), u32le(size), Buffer.from('WAVE')],
    ...[Buffer.from('LIST'), u32le(3), zeros(4), Buffer.from('fmt '), u32le(16), zeros(8), u32le(1000), zeros(4)],
    ...[Buffer.from('data'), u32le(size), zeros(2500)],
  ])

/** The first frame of an MP3 of 128 kbit and 44.1 kHz in stereo, `counted` of them if it says, after a tag of 200 bytes. */
const mp3 = (counted?: number) => {
  const says = counted === undefined ? zeros(12) : Buffer.concat([Buffer.from('Xing'), u32(1), u32(counted)])
  return Buffer.concat([Buffer.from('ID3'), zeros(3), hex('00000148'), zeros(200), hex('fffb9000'), zeros(32), says, zeros(15_952)])
}

it.each<[string, Buffer, number | undefined]>([
  ['an MP4 as its picture, not its longer sound', mp4(track('soun', lasts(5100)), track('vide', lasts(5063))), 5.063],
  ['an MP4 of sound alone', mp4(track('soun', lasts(2500))), 2.5],
  ['an MP4 whose headers count in 64 bits', long, 49 / 24],
  ['an MP4 written as it streams, by nothing', mp4(track('vide', lasts(0))), undefined],
  ['a WebM by its own unit', webm(element('2ad7b1', hex('0f4240')), element('4489', float(3042))), 3.042],
  ['a WebM without a length, by nothing', webm(element('2ad7b1', hex('0f4240'))), undefined],
  ['a WAV', wav(2500), 2.5],
  ['a WAV written as it streams, by what is there', wav(0xffffffff), 2.5],
  ['an MP3 that counts its frames', mp3(98), (98 * 1152) / 44_100],
  ['an MP3 that does not, by its size', mp3(), 1],
  ['a file cut short, by nothing', mp4(track('vide', lasts(5063))).subarray(0, -30), undefined],
])('times %s', async (_, bytes, seconds) => {
  const file = join(dir, 'media')
  await writeFile(file, bytes)
  const found = await mediaSeconds(file)
  expect(found === undefined ? found : Number(found.toFixed(6))).toBe(seconds === undefined ? seconds : Number(seconds.toFixed(6)))
})
