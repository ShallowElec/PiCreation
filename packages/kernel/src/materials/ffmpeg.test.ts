import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IndexerProcess, type IndexerRequest } from '../materialsIndexer'
import type { Found } from '../runtimes'
import { MATERIAL_FORMATS } from '../shared/materials'
import { ffmpegIndexers } from './ffmpeg'

let dir = ''
/** The FFmpeg there is; null for none, which downloading does not change. */
let found: Found | null
/** What ffprobe tells of the file. */
let probed: object
/** What ffmpeg prints while it goes through all of the file. */
let through: string[]
/** The seconds of the last frame in the file. */
let last: number
/** What ffmpeg says of a file it cannot read. */
let refused: string[] | null
/** How long each run takes, in minutes. */
let minutes: number
/** The pictures FFmpeg made that were given to be read. */
let given: IndexerRequest[]

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  dir = await mkdtemp(join(tmpdir(), 'picreation-ffmpeg-'))
  ;[found, probed, through, last, refused] = [{ path: join(dir, 'ffmpeg'), version: '9.0.2' }, {}, [], Infinity, null]
  ;[minutes, given] = [0, []]
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const readers = ffmpegIndexers({
  need: () => (found ? Promise.resolve(found) : Promise.reject(new Error('getaddrinfo ENOTFOUND github.com'))),
  async run({ name, args }, heard) {
    vi.setSystemTime(Date.now() + minutes * 60_000)
    if (minutes >= 10) return { code: null, tail: [] }
    if (name === 'ffprobe') for (const line of JSON.stringify(probed, null, 1).split('\n')) heard('stdout', line)
    else if (refused) {
      for (const line of refused) heard('stderr', line)
      return { code: 69, tail: refused.slice(-8) }
    } else if (args.at(-1) === '-') for (const line of through) heard('stdout', line)
    else {
      // Looking behind the last frame ends well, with nothing written.
      const at = Number(args[args.indexOf('-ss') + 1]) || 0
      if (at <= last) await writeFile(args.at(-1)!, `the frame at ${at}`)
    }
    return { code: 0, tail: [] }
  },
  async picture(request) {
    given.push(request)
    return { width: 640, height: 360, look: await readFile(request.path, 'utf8') }
  },
})
const read = (name: string) => {
  const reader = readers.find((one) => one.formats.includes(name.split('.')[1]!))!
  return reader.read(join(dir, name), join(dir, 'small.webp'))
}

const VIDEO = { codec_type: 'video', width: 640, height: 360, disposition: { attached_pic: 0 } }
const COVER = { codec_type: 'video', width: 300, height: 300, disposition: { attached_pic: 1 } }
const SOUND = { codec_type: 'audio', sample_rate: '48000' }
const peak = (level: string) => ['frame:0    pts:0       pts_time:0', `lavfi.astats.Overall.Peak_level=${level}`]

it('knows, together with the process that reads the other pictures, every format there is', () => {
  const known = [new IndexerProcess(() => {}), ...readers].flatMap((reader) => reader.formats)
  expect(known.toSorted()).toEqual(Object.keys(MATERIAL_FORMATS).toSorted())
})

it('has a phone’s photo, made another shape to be read sooner, take the shape its file tells', async () => {
  await read('图.heic')
  expect(given).toMatchObject([{ of: join(dir, '图.heic'), squashed: true }])
})

describe('a video', () => {
  it('shows what it has a little way in, and leaves nothing behind', async () => {
    probed = { streams: [SOUND, VIDEO], format: { duration: '20.000000' } }
    expect(await read('片.mp4')).toEqual({ kind: 'video', duration: 20, width: 640, height: 360, look: 'the frame at 2' })
    expect(await readdir(dir)).toEqual([])
  })

  it('shows its start when it was cut off before that', async () => {
    probed = { streams: [VIDEO], format: { duration: '20.000000' } }
    last = 1
    expect(await read('片.mp4')).toMatchObject({ duration: 20, look: 'the frame at 0' })
  })

  it('has its length measured when it does not say it, as a recording of a browser’s', async () => {
    probed = { streams: [VIDEO], format: {} }
    through = ['out_time_us=N/A', 'progress=continue', 'out_time_us=5000000', 'progress=end']
    expect(await read('录屏.webm')).toMatchObject({ duration: 5, look: 'the frame at 0.5' })
  })
})

describe('a sound', () => {
  it.each([
    ['of a song with a cover', '歌.mp3', [SOUND, COVER]],
    ['in a file that may hold a video', '歌.mp4', [SOUND]],
  ])('is told by what is in the file: %s', async (_, name, streams) => {
    probed = { streams, format: { duration: '6.000000' } }
    through = [...peak('-6.0'), 'out_time_us=6000000', 'progress=end']
    expect(await read(name)).toEqual({ kind: 'audio', duration: 6, wave: Uint8Array.of(255) })
  })

  it('has a wave of the loudest moment of each part, and the length it was found to have', async () => {
    probed = { streams: [SOUND], format: { duration: '4.490000' } }
    // Half as loud, silent, a fifth as loud, and the loudest: 400 pieces, two of them to a part.
    const levels = ['-12.0', '-inf', '-20.0', '-6.0'].flatMap((level) => Array.from({ length: 100 }, () => level))
    through = [...levels.flatMap(peak), 'out_time_us=6040000', 'progress=end']
    const { duration, wave } = await read('录音.aac')
    expect([duration, wave?.length]).toEqual([6.04, 200])
    expect([0, 49, 50, 99, 100, 149, 150, 199].map((part) => wave?.[part])).toEqual([128, 128, 0, 0, 51, 51, 255, 255])
  })

  it('tells whose it is by its tags, in Chinese from before UTF-8 too, and whether AI made it', async () => {
    probed = {
      streams: [{ ...SOUND, tags: { ARTIST: '某人', AIGC: '{"Label":"1"}' } }],
      // GBK, which a tag that has no other name for it calls Latin.
      format: { tags: { artist: 'ÖÜ½ÜÂ×', copyright: 'Björk, http://creativecommons.org/licenses/by/4.0/' } },
    }
    through = ['out_time_us=1000000']
    expect(await read('歌.mp3')).toMatchObject({
      author: '周杰伦',
      licence: 'CC BY 4.0',
      rights: { ai: 'made', copyright: 'Björk, http://creativecommons.org/licenses/by/4.0/' },
    })
  })
})

describe('a file that cannot be read', () => {
  it.each([
    [
      '文件已损坏，无法读取',
      ['[psd @ 0x55f3] Invalid rle char.', 'Error submitting packet to decoder: Invalid data found when processing input'],
    ],
    [
      '不支持这种编码',
      ['[vist#0:0/none @ 0x5584] Decoding requested, but no decoder found for: none', 'Error opening output files: Invalid argument'],
    ],
    ['磁盘空间不足，腾出空间后重试', ['[vost#0:0/tiff @ 0x564b] Error submitting a packet to the muxer: No space left on device']],
    [
      '图片过大，最多支持 2.6 亿像素',
      [
        '[psd @ 0x5604] Picture size 20000x15000 exceeds specified max pixel count 268402689, see the documentation if you wish to increase it',
        ...Array.from({ length: 12 }, () => 'Task finished with error code: -22 (Invalid argument)'),
      ],
    ],
  ])('says why: %s', async (reason, says) => {
    refused = says
    await expect(read('图.psd')).rejects.toMatchObject({ code: 'refused', message: reason })
  })

  it.each([
    ['文件里没有画面和声音', { streams: [{ codec_type: 'data' }] }, 0],
    ['读取超过 10 分钟，已跳过', { streams: [SOUND] }, 10],
  ])('says why, though FFmpeg says nothing: %s', async (reason, tells, taking) => {
    probed = tells
    minutes = taking
    await expect(read('片.mov')).rejects.toMatchObject({ code: 'refused', message: reason })
  })
})

describe('without the FFmpeg it takes', () => {
  it.each([
    ['图.heic', null, '未安装：读取 HEIC 需要 FFmpeg 8.1 或更高版本'],
    ['图.heic', '8.0.1', '未安装：读取 HEIC 需要 FFmpeg 8.1 或更高版本'],
    ['图.psd', null, '未安装：读取 BMP、PSD 和 JPEG XL 需要 FFmpeg'],
    ['片.mp4', null, '未安装：生成视频和音频的封面需要 FFmpeg'],
  ])('has %s wait when there is %s', async (name, version, reason) => {
    found = version === null ? null : { path: join(dir, 'ffmpeg'), version }
    await expect(read(name)).rejects.toMatchObject({ code: 'unavailable', message: reason })
  })

  it('reads all but a HEIC with an older one', async () => {
    found = { path: join(dir, 'ffmpeg'), version: '6.1' }
    expect(await read('图.psd')).toMatchObject({ width: 640 })
  })
})
