import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as AiLabel from '../shared/aiLabel'
import { aiLabel, labelledPicture } from '../shared/aiLabel'
import { fileSays, labelFile } from './file'

vi.mock('../shared/aiLabel', async (original) => {
  const real = await original<typeof AiLabel>()
  return { ...real, labelledPicture: vi.fn(real.labelledPicture) }
})

const LABEL = aiLabel('PiCreation', '0123456789abcdef0123456789abcdef')
const SAMPLES = 'what plays'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-label-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))
async function fileOf(bytes: Buffer): Promise<string> {
  const path = join(dir, 'made')
  await writeFile(path, bytes)
  return path
}

const u32 = (n: number) => Buffer.of(n >>> 24, n >>> 16, n >>> 8, n)
const box = (type: string, ...parts: (Buffer | string)[]) => {
  const data = Buffer.concat(parts.map((part) => Buffer.from(part)))
  return Buffer.concat([u32(8 + data.length), Buffer.from(type, 'latin1'), data])
}
/** An `ilst` item, by its type or the number of its key. */
const item = (type: string, value: string) => box(type, box('data', u32(1), u32(0), value))
const FIRST_KEY = '\0\0\0\x01'
const keys = (...names: string[]) => box('keys', u32(0), u32(names.length), ...names.map((name) => box('mdta', name)))

/**
 * An MP4 whose table, `stco` or `co64`, says where its samples are, or `off` by so much, with its tables first or last and
 * `inside` among them; the size of its `mdat` in 64 bits when `wide`.
 */
function mp4({ last = false, table = 'stco', wide = false, off = 0, inside = [] as Buffer[], after = [] as Buffer[] } = {}): Buffer {
  const moov = (place: number) => {
    const places = box(table, u32(0), u32(1), ...(table === 'co64' ? [u32(0)] : []), u32(place + off))
    return box('moov', box('mvhd', Buffer.alloc(100)), box('trak', box('mdia', box('minf', box('stbl', places)))), ...inside)
  }
  const type = box('ftyp', 'isom\0\0\x02\0isommp41')
  const head = wide ? Buffer.concat([u32(1), Buffer.from('mdat'), u32(0), u32(16 + SAMPLES.length)]) : box('mdat', SAMPLES).subarray(0, 8)
  const at = type.length + (last ? 0 : moov(0).length) + head.length
  return Buffer.concat([type, ...(last ? [] : [moov(at)]), head, Buffer.from(SAMPLES), ...(last ? [moov(at)] : []), ...after])
}
const mp4Plays = (b: Buffer) => {
  const wide = b.indexOf('co64') >= 0
  const at = b.readUInt32BE(b.indexOf(wide ? 'co64' : 'stco') + (wide ? 16 : 12))
  return b.toString('utf8', at, at + SAMPLES.length)
}

const element = (id: string, ...parts: (Buffer | string)[]) => {
  const data = Buffer.concat(parts.map((part) => Buffer.from(part)))
  return Buffer.concat([Buffer.from(id, 'hex'), Buffer.from('01000000', 'hex'), u32(data.length), data])
}
const CLUSTER = '1f43b675'
/**
 * A WebM with `room` bytes to spare after its index, which says where its samples are, or `off` by so much; `live`, of a
 * length not known.
 */
function webm({ room = 80, live = false, off = 0, after = [] as Buffer[] } = {}): Buffer {
  const index = (place: number) =>
    element('114d9b74', element('4dbb', element('53ab', Buffer.from(CLUSTER, 'hex')), element('53ac', u32(place + off))))
  const spare = room ? [element('ec', Buffer.alloc(room))] : []
  const at = Buffer.concat([index(0), ...spare]).length
  const segment = element('18538067', index(at), ...spare, element(CLUSTER, SAMPLES), ...after)
  if (live) segment.fill(0xff, 5, 12)
  return Buffer.concat([element('1a45dfa3', 'webm'), segment])
}
/** The elements in `b`: the id of each, where it starts and what it holds. */
function elements(b: Buffer): { id: string; at: number; held: Buffer }[] {
  const found = []
  for (let at = 0; at < b.length;) {
    const from = at + Math.clz32(b[at]!) - 23
    const short = b[from]! > 0x7f
    const data = from + (short ? 1 : 8)
    const end = short ? data + (b[from]! & 0x7f) : b[from + 2] === 0xff ? b.length : data + b.readUIntBE(from + 2, 6)
    found.push({ id: b.toString('hex', at, from), at, held: b.subarray(data, end) })
    at = end
  }
  return found
}
/** The samples, reached through the index as a player does, which must also know where the tags are. */
const webmPlays = (b: Buffer) => {
  const [, segment] = elements(b)
  const inside = elements(segment!.held)
  const seeks = elements(inside[0]!.held).map((seek) => elements(seek.held).map((x) => x.held))
  for (const [id, place] of seeks) {
    const at = place!.readUIntBE(0, place!.length)
    expect(inside.find((x) => x.at === at)?.id).toBe(id!.toString('hex'))
  }
  expect(seeks.map(([id]) => id!.toString('hex'))).toContain('1254c367')
  return inside.find((x) => x.id === CLUSTER)?.held.toString()
}

const le32 = (n: number) => u32(n).reverse()
const riff = (type: string, data: string, length = data.length) => Buffer.concat([Buffer.from(type), le32(length), Buffer.from(data)])
const wav = (length: number | undefined, ...chunks: Buffer[]) => {
  const body = Buffer.concat([Buffer.from('WAVE'), riff('fmt ', 'x'.repeat(16)), ...chunks])
  return Buffer.concat([Buffer.from('RIFF'), le32(length ?? body.length), body])
}
const wavPlays = (b: Buffer) => {
  for (let at = 12; at < b.length;) {
    const length = b.readUInt32LE(at + 4)
    if (b.toString('latin1', at, at + 4) === 'data') {
      // Before a sound of a length not known, that of the whole is not known either, or ends with the header.
      expect(length === 0 || length === 0xffffffff ? [0, 0xffffffff, at] : [b.length - 8]).toContain(b.readUInt32LE(4))
      return b.toString('utf8', at + 8, at + 8 + SAMPLES.length)
    }
    at += 8 + length + (length % 2)
  }
  return undefined
}

/** An ID3v2 tag of `version` that holds `frames` and `padding` bytes more, before the sound. */
const mp3 = (version: number, frames: Buffer, padding = 0) =>
  Buffer.concat([Buffer.from('ID3'), Buffer.of(version, 0, 0, 0, 0, 0, frames.length + padding), frames, Buffer.alloc(padding), SOUND])
const SOUND = Buffer.concat([Buffer.of(0xff, 0xfb), Buffer.from(SAMPLES)])
const frame = (type: string, text: string) => {
  const data = Buffer.from(`\0${text}`)
  return Buffer.concat([Buffer.from(type), u32(data.length), Buffer.alloc(2), data])
}
const mp3Plays = (b: Buffer) => {
  const length = b.subarray(6, 10).reduce((n, byte) => n * 128 + byte, 0)
  return b.toString('utf8', 10 + length + 2)
}

describe('labelFile', () => {
  const own = box('udta', box('meta', u32(0), keys('title'), box('ilst', item(FIRST_KEY, '灯塔'))))
  const tags = box('udta', box('meta', u32(0), box('ilst', item('©nam', '灯塔'))))
  it.each<[string, Buffer, (b: Buffer) => string | undefined, string?]>([
    ['an MP4 with its samples last', mp4(), mp4Plays],
    ['an MP4 with its samples first', mp4({ last: true }), mp4Plays],
    ['a long MP4', mp4({ table: 'co64' }), mp4Plays],
    ['an MP4 with an mdat of 64 bits', mp4({ wide: true }), mp4Plays],
    ['an MP4 with keys of its own', mp4({ inside: [own] }), mp4Plays, '灯塔'],
    ['an MP4 with a title', mp4({ inside: [tags] }), mp4Plays, '灯塔'],
    ['a WebM', webm(), webmPlays],
    ['a WebM recorded live', webm({ live: true }), webmPlays],
    ['a WAV', wav(undefined, riff('data', SAMPLES)), wavPlays],
    ['a WAV recorded live', wav(0xffffffff, riff('data', SAMPLES, 0xffffffff)), wavPlays],
    ['a WAV whose lengths were left at 0', wav(0, riff('data', SAMPLES, 0)), wavPlays],
    ['a WAV that begins with the header of an empty one', wav(36, riff('data', SAMPLES, 0)), wavPlays],
    ['a WAV without its last pad byte', wav(undefined, riff('data', `${SAMPLES}.`)), wavPlays],
    ['an MP3 without a tag', SOUND, mp3Plays],
    ['an MP3 with a title', mp3(4, frame('TIT2', '灯塔'), 10), mp3Plays, '灯塔'],
    ['an MP3 with an older tag', mp3(3, frame('TIT2', '灯塔')), mp3Plays, '灯塔'],
  ])('labels %s, which plays what it did and keeps its tags, the same each time', async (_, bytes, plays, kept = '') => {
    const made = await fileOf(bytes)
    const [once, again] = [join(dir, 'once'), join(dir, 'again')]
    await labelFile(made, once, LABEL)
    await labelFile(made, again, LABEL)
    const labelled = await readFile(once)
    expect(await fileSays(once)).toEqual({ label: LABEL })
    expect(plays(labelled)).toBe(SAMPLES)
    expect(labelled.toString()).toContain(kept)
    expect(await readFile(again)).toEqual(labelled)
  })

  it.each([
    ['an MP4 cut off in the middle', mp4().subarray(0, -5)],
    ['an MP4 whose table leads outside its media', mp4({ off: SAMPLES.length })],
    ['an MP4 in fragments, which name places of their own', mp4({ after: [box('moof', '')] })],
    ['an MP4 whose tags name places of their own', mp4({ inside: [box('udta', box('meta', u32(0), box('iloc', '')))] })],
    ['an MP4 with two tables of contents', mp4({ after: [box('moov', '')] })],
    ['an MP4 without tables', box('ftyp', 'isom')],
    ['a WebM cut off in the middle', webm({ live: true }).subarray(0, -5)],
    ['a WebM whose index leads elsewhere', webm({ off: 1 })],
    ['a WebM with no room in its index', webm({ room: 0 })],
    ['a WebM with room after its second index only', webm({ room: 0, after: [element('114d9b74'), element('ec', Buffer.alloc(80))] })],
    ['a WAV cut off in the middle', wav(undefined, riff('data', SAMPLES)).subarray(0, -5)],
    ['an MP3 cut off in its tag', mp3(4, frame('TIT2', '灯塔'), 99).subarray(0, 50)],
    ['an MP3 with a tag of another version', mp3(2, frame('TIT2', '灯塔'))],
  ])('refuses %s, and leaves no copy', async (_, bytes) => {
    const copy = join(dir, 'copy')
    await expect(labelFile(await fileOf(bytes), copy, LABEL)).rejects.toThrow()
    expect(existsSync(copy)).toBe(false)
  })

  it.each(['png', 'jpeg', 'webp'] as const)('refuses a %s of which anything but its label would change', async (format) => {
    const picture = sharp({ create: { width: 9, height: 7, channels: 3, background: '#38c' } })
    const made = await fileOf(await picture[format]().toBuffer())
    const copy = join(dir, 'copy')
    await labelFile(made, copy, LABEL)
    expect(await fileSays(copy)).toEqual({ label: LABEL })
    const { labelledPicture: real } = await vi.importActual<typeof AiLabel>('../shared/aiLabel')
    vi.mocked(labelledPicture).mockImplementationOnce(async (bytes, label) => {
      const written = Buffer.from(await real(bytes, label))
      const at = written.indexOf(Buffer.from(bytes).subarray(-24, -16))
      written[at]! ^= 1
      return written
    })
    await expect(labelFile(made, copy, LABEL)).rejects.toThrow('its media would be lost')
    expect(existsSync(copy)).toBe(false)
  })
})

describe('a file FFmpeg wrote', () => {
  const run = promisify(execFile)
  /** A second of picture and sound with a title and a chapter, in a file of the kind `extension` says, written with `args`. */
  async function written(extension: string, args: string[]): Promise<string> {
    const [about, path] = [join(dir, 'about'), join(dir, `made.${extension}`)]
    await writeFile(about, ';FFMETADATA1\ntitle=灯塔\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=海边\n')
    const inputs = ['-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=24:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-f', 'ffmetadata', '-i', about]
    await run('ffmpeg', ['-v', 'error', ...inputs, '-map_metadata', '2', ...args, path])
    return path
  }
  /** What ffprobe tells of a file, but for its size and places in it: each packet by its hash, each stream, chapter and tag. */
  async function probed(path: string) {
    const show = ['-show_packets', '-show_data_hash', 'sha256', '-show_streams', '-show_chapters', '-show_format']
    const { stdout } = await run('ffprobe', ['-v', 'error', ...show, '-of', 'json', path], { maxBuffer: 2 ** 26 })
    const { format, packets, ...rest } = JSON.parse(stdout) as {
      format: { duration: string; tags?: Record<string, string> }
      packets: Record<string, unknown>[]
      streams: object[]
      chapters: object[]
    }
    const { AIGC, ...tags } = format.tags ?? {}
    return { label: AIGC, plays: { ...rest, tags, duration: format.duration, packets: packets.map(({ pos: _, ...packet }) => packet) } }
  }

  const VIDEO = ['-c:v', 'mpeg4', '-c:a', 'aac']
  it.each<[string, string, string[], string?]>([
    ['an MP4', 'mp4', VIDEO, LABEL],
    ['an MP4 that starts with its tables', 'mp4', [...VIDEO, '-movflags', 'faststart'], LABEL],
    ['an MP4 with keys of its own', 'mp4', [...VIDEO, '-metadata', 'scene=海边', '-movflags', 'use_metadata_tags'], LABEL],
    ['a WebM', 'webm', ['-c:v', 'libvpx-vp9', '-c:a', 'libopus'], LABEL],
    ['an MP3', 'mp3', ['-vn', '-c:a', 'libmp3lame'], LABEL],
    ['an MP3 with an older tag', 'mp3', ['-vn', '-c:a', 'libmp3lame', '-id3v2_version', '3'], LABEL],
    // Of a chunk it does not know it says nothing.
    ['a WAV', 'wav', ['-vn']],
  ])('keeps all that ffprobe reads of %s, and has the label beside it', async (_, extension, args, told) => {
    const [made, copy] = [await written(extension, args), join(dir, 'copy')]
    await labelFile(made, copy, LABEL)
    const before = await probed(made)
    expect(before.plays.packets.length).toBeGreaterThan(10)
    expect(await probed(copy)).toEqual({ label: told, plays: before.plays })
    expect(await fileSays(copy)).toEqual({ label: LABEL })
  })

  const THEIRS = '{"Label":"1","ContentProducer":"某平台"}'
  it.each([
    ['an MP4', 'mp4', [...VIDEO, '-movflags', 'use_metadata_tags']],
    ['a WebM', 'webm', ['-vn', '-c:a', 'libopus']],
    ['an MP3', 'mp3', ['-vn', '-c:a', 'libmp3lame']],
    ['an MP3 with an older tag, in UTF-16', 'mp3', ['-vn', '-c:a', 'libmp3lame', '-id3v2_version', '3']],
  ])('tells the label it put into %s', async (_, extension, args) => {
    expect(await fileSays(await written(extension, [...args, '-metadata', `AIGC=${THEIRS}`]))).toEqual({ label: THEIRS })
  })
})

describe('fileSays', () => {
  const THEIRS = '{"Label":"1","ContentProducer":"001191110102MA01"}'
  const meta = (...inside: Buffer[]) => box('meta', box('hdlr', Buffer.alloc(25)), ...inside)
  it.each<[string, Buffer, object]>([
    ['the label a platform wrote as QuickTime does', meta(keys('AIGC'), box('ilst', item(FIRST_KEY, THEIRS))), { label: THEIRS }],
    ['the label a platform wrote without a key', box('udta', meta(box('ilst', item('\0\0\0\0', THEIRS)))), { label: THEIRS }],
    ['the label a platform wrote into its comment', box('udta', meta(box('ilst', item('©cmt', `{"AIGC":${THEIRS}}`)))), { label: THEIRS }],
    ['the same where the comment has a key', meta(keys('comment'), box('ilst', item(FIRST_KEY, `{"AIGC": ${THEIRS}}`))), { label: THEIRS }],
    ['nothing of what another key holds', meta(keys('comment'), box('ilst', item(FIRST_KEY, THEIRS))), {}],
    ['nothing of a workflow in a comment', box('udta', meta(box('ilst', item('©cmt', '{"1":{"Label":"2"}}')))), {}],
  ])('tells of an MP4 %s', async (_, inside, says) => {
    expect(await fileSays(await fileOf(mp4({ inside: [inside] })))).toEqual(says)
  })

  const c2pa = Buffer.from('d8fec3d61b0e483c92975828877ec481', 'hex')
  /** What a manifest says of how its file was made, as CBOR: the length of each text before it, and the next key right after. */
  const source = (type: string) => {
    const url = `http://cv.iptc.org/newscodes/digitalsourcetype/${type}`
    return `qdigitalSourceTypex${String.fromCharCode(url.length)}${url}kdescription`
  }
  describe.each<[string, (manifest: string) => Buffer, object]>([
    ['an MP4', (manifest) => mp4({ after: [box('uuid', c2pa, manifest)] }), { credentials: true }],
    ['a WAV', (manifest) => wav(undefined, riff('data', SAMPLES), riff('C2PA', manifest)), { credentials: true }],
    ['an MP3', (manifest) => mp3(4, frame('GEOB', `application/c2pa\0\0\0${manifest}`)), { credentials: true }],
    ['a picture', (manifest) => Buffer.from(`\x89PNG\r\n\x1a\n${manifest}`, 'latin1'), {}],
  ])('tells of %s that carries content credentials', (_, signed, says) => {
    it.each(['trainedAlgorithmicMedia', 'compositeWithTrainedAlgorithmicMedia'])('that a model made it: %s', async (type) => {
      expect(await fileSays(await fileOf(signed(source(type))))).toEqual({ ...says, generated: true })
    })
    it.each(['digitalCapture', 'computationalCapture', 'algorithmicMedia'])('nothing of a model: %s', async (type) => {
      expect(await fileSays(await fileOf(signed(source(type))))).toEqual(says)
    })
  })
})
