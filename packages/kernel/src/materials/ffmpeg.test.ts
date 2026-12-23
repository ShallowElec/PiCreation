import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IndexerProcess, type IndexerRequest } from '../materialsIndexer'
import type { Found } from '../runtimes'
import { MATERIAL_FORMATS } from '../shared/materials'
import { localProcesses } from '../testing'
import { oklabOf } from './colour'
import { ffmpegIndexers, type FfmpegRuns } from './ffmpeg'

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-ffmpeg-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

/** Reads the file `name` in `dir` with the reader for it that `runs` gives. */
const readWith = (runs: FfmpegRuns, name: string) =>
  ffmpegIndexers(runs)
    .find((reader) => reader.formats.includes(name.split('.')[1]!))!
    .read(join(dir, name), join(dir, 'small.webp'))

/** The FFmpeg on PATH, which on GitHub is the one the app has. */
const ffmpeg = (process.env['PATH'] ?? '')
  .split(delimiter)
  .map((folder) => join(folder, 'ffmpeg'))
  .find((path) => existsSync(path))

describe.skipIf(!ffmpeg)('with a real FFmpeg', { timeout: 30_000 }, () => {
  const processes = localProcesses(() => {})
  const indexer = new IndexerProcess(() => {})
  let version = ''
  /** How many lines the kernel was told. */
  let lines = 0
  beforeAll(async () => {
    version = /version n?([\d.]+)/.exec((await promisify(execFile)(ffmpeg!, ['-version'])).stdout)?.[1] ?? '6.0'
  })
  afterAll(() => Promise.all([processes.close(), indexer.close()]))
  beforeEach(() => {
    lines = 0
  })

  const read = (name: string) =>
    readWith(
      {
        need: () => Promise.resolve({ path: ffmpeg!, version }),
        run: (spec, heard) =>
          processes.run({
            ...spec,
            onLine: (stream, line) => {
              lines++
              heard(stream, line)
            },
          }),
        picture: (request) => indexer.ask(request),
      },
      name,
    )
  /** Makes the file `name` of what the filters `drawn` draw or play. */
  const make = (name: string, drawn: string, ...options: string[]) =>
    promisify(execFile)(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', drawn, ...options, join(dir, name)])
  /** Makes the bytes of `name` others. */
  const rewrite = async (name: string, change: (bytes: Buffer) => Buffer) =>
    writeFile(join(dir, name), change(await readFile(join(dir, name))))
  /** How far the largest colour of what was read is from `hex`. */
  const awayFrom = (hex: string, { colours = [] }: Awaited<ReturnType<typeof read>>) => {
    const [one, other] = [colours[0]!, oklabOf(hex)]
    return Math.hypot(one.l - other.l, one.a - other.a, one.b - other.b)
  }

  it('shows of a video what it has a little way in, and leaves nothing else behind', async () => {
    await make('片.mp4', 'color=black:s=64x48:r=10:d=2,drawbox=c=red:t=fill:enable=gte(t\\,0.15)', '-c:v', 'mpeg4')
    const seen = await read('片.mp4')
    expect(seen).toMatchObject({ kind: 'video', duration: 2, width: 64, height: 48 })
    expect(awayFrom('#ff0000', seen)).toBeLessThan(0.05)
    expect((await readdir(dir)).toSorted()).toEqual(['small.webp', '片.mp4'])
  })

  it('shows the start of one that was cut off before that', async () => {
    await make('片.mp4', 'testsrc2=s=64x48:r=10:d=2', '-c:v', 'mpeg4', '-g', '1', '-movflags', '+faststart')
    // Its twenty frames follow what is said of them: one and a half are left.
    await rewrite('片.mp4', (bytes) => bytes.subarray(0, bytes.indexOf('mdat') + (bytes.length - bytes.indexOf('mdat')) * 0.075))
    expect(await read('片.mp4')).toMatchObject({ duration: 2, width: 64, height: 48 })
  })

  it('measures the length of one that does not say it, as a recording of a browser’s', async () => {
    await make('录屏.webm', 'testsrc2=s=64x48:r=10:d=1.5', '-c:v', 'libvpx', '-live', '1')
    expect((await read('录屏.webm')).duration).toBeCloseTo(1.5, 1)
  })

  it.each([
    ['as wide as it shows, where its pixels are not square', '4/3', 666],
    ['no wider than can be held, whatever it says of its pixels', '100', 16383],
  ])('has a video %s', async (_, pixel, width) => {
    await make('片.mp4', 'testsrc2=s=500x500:r=10:d=0.2', '-vf', `setsar=${pixel}`, '-c:v', 'mpeg4')
    expect(await read('片.mp4')).toMatchObject({ width, height: 500 })
  })

  it('shows an HDR video in the colours it is meant to have, not the pale ones it is stored in', async ({ skip }) => {
    skip(parseInt(version) < 8, 'maps no HDR')
    const tags = 'color_trc=smpte2084:color_primaries=bt2020:colorspace=bt2020nc'
    await make('片.mp4', `color=gray:s=64x48:d=1,format=yuv420p,lutyuv=y=120:u=100:v=170,setparams=${tags}`, '-c:v', 'mpeg4')
    expect(awayFrom('#ff3e05', await read('片.mp4'))).toBeLessThan(0.05)
  })

  it.each([
    ['a song with a cover', ['-f', 'lavfi', '-i', 'color=red:s=32x32:r=1:d=1', '-map', '0', '-map', '1', '-c:v', 'mjpeg']],
    ['a file that may hold a video', []],
  ])('tells a sound by what is in the file: %s', async (_, cover) => {
    await make('歌.mp4', 'sine=d=1', ...cover, '-disposition:v', 'attached_pic', '-c:a', 'aac')
    expect(await read('歌.mp4')).toEqual({ kind: 'audio', duration: expect.closeTo(1, 1), wave: expect.any(Uint8Array) })
  })

  it('has a sound’s wave show the loudest moment of each part of it', async () => {
    // Half as loud, silent, a fifth as loud, and the loudest.
    const volume = 'lt(t,1)*0.5+gte(t,2)*lt(t,3)*0.2+gte(t,3)'
    await make('录音.flac', `aevalsrc='(${volume})*sin(2*PI*441*t)':s=44100:d=4`)
    const { duration, wave } = await read('录音.flac')
    expect([duration, wave?.length]).toEqual([4, 200])
    expect([0, 49, 51, 98, 101, 149, 151, 199].map((part) => Math.round(wave![part]! / 2.55))).toEqual([50, 50, 0, 0, 20, 20, 100, 100])
  })

  it('hears no more than a hundred moments a second of a sound that says it is over at once', async () => {
    await make('录音.flac', 'sine=d=4:r=44100')
    await rewrite('录音.flac', (bytes) => {
      bytes[21]! &= 0xf0
      bytes.writeUInt32BE(1, 22)
      return bytes
    })
    expect((await read('录音.flac')).duration).toBeCloseTo(4, 1)
    expect(lines).toBeLessThan(1000)
  })

  it.each([
    ['文件已损坏，无法读取', '图.psd', () => writeFile(join(dir, '图.psd'), '8BPS and nothing more')],
    [
      '不支持这种编码',
      '片.avi',
      async () => {
        await make('片.avi', 'testsrc2=s=64x48:d=0.2', '-c:v', 'mpeg4', '-vtag', 'FMP4')
        await rewrite('片.avi', (bytes) => Buffer.from(bytes.toString('latin1').replaceAll('FMP4', 'NONE'), 'latin1'))
      },
    ],
    [
      '图片过大，最多支持 2.6 亿像素',
      '图.psd',
      async () => {
        const head = Buffer.alloc(104)
        head.write('8BPS\0\x01')
        head.writeUInt16BE(3, 12)
        head.writeUInt32BE(15_000, 14)
        head.writeUInt32BE(20_000, 18)
        head.writeUInt16BE(8, 22)
        head.writeUInt16BE(3, 24)
        await writeFile(join(dir, '图.psd'), head)
      },
    ],
    [
      '文件里没有画面和声音',
      '字幕.mkv',
      async () => {
        await writeFile(join(dir, 'said.srt'), '1\n00:00:00,000 --> 00:00:01,000\n海\n')
        await promisify(execFile)(ffmpeg!, ['-v', 'error', '-i', join(dir, 'said.srt'), join(dir, '字幕.mkv')])
      },
    ],
  ])('says why it cannot read a file: %s', async (reason, name, prepare) => {
    await prepare()
    await expect(read(name)).rejects.toMatchObject({ code: 'refused', message: reason })
  })
})

describe('whatever FFmpeg there is', () => {
  /** The FFmpeg there is; null for none, which downloading does not change. */
  let found: Found | null
  /** What ffprobe tells of the file. */
  let probed: object
  /** What ffmpeg says of a file it cannot read. */
  let refused: string | null
  /** How long each run takes, in minutes. */
  let minutes: number
  /** The pictures FFmpeg made that were given to be read. */
  let given: IndexerRequest[]
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    ;[found, probed, refused, minutes, given] = [{ path: join(dir, 'ffmpeg'), version: '9.0.2' }, {}, null, 0, []]
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const runs: FfmpegRuns = {
    need: () => (found ? Promise.resolve(found) : Promise.reject(new Error('getaddrinfo ENOTFOUND github.com'))),
    async run({ name, args }, heard) {
      vi.setSystemTime(Date.now() + minutes * 60_000)
      if (minutes >= 10) return { code: null, tail: [] }
      if (name === 'ffprobe') heard('stdout', JSON.stringify(probed))
      else if (refused !== null) {
        heard('stderr', refused)
        return { code: 69, tail: [refused] }
      } else if (args.at(-1) === '-') heard('stdout', 'out_time_us=1000000')
      else await writeFile(args.at(-1)!, 'a picture')
      return { code: 0, tail: [] }
    },
    picture(request) {
      given.push(request)
      return Promise.resolve({ width: 640, height: 360 })
    },
  }
  const read = (name: string) => readWith(runs, name)
  const SOUND = { codec_type: 'audio', sample_rate: '48000' }

  it('is known, together with the process that reads the other pictures, every format there is', () => {
    const known = [new IndexerProcess(() => {}), ...ffmpegIndexers(runs)].flatMap((reader) => reader.formats)
    expect(known.toSorted()).toEqual(Object.keys(MATERIAL_FORMATS).toSorted())
  })

  it('has a phone’s photo, made another shape to be read sooner, take the shape its file tells', async () => {
    await read('图.heic')
    expect(given).toMatchObject([{ of: join(dir, '图.heic'), squashed: true }])
  })

  it('tells whose a sound is by its tags, in Chinese from before UTF-8 too, and whether AI made it', async () => {
    probed = {
      streams: [{ ...SOUND, tags: { ARTIST: '某人', AIGC: '{"Label":"1"}' } }],
      // GBK, which a tag that has no other name for it calls Latin.
      format: { tags: { artist: 'ÖÜ½ÜÂ×', copyright: 'Björk, http://creativecommons.org/licenses/by/4.0/' } },
    }
    expect(await read('歌.mp3')).toMatchObject({
      author: '周杰伦',
      licence: 'CC BY 4.0',
      rights: { ai: 'made', copyright: 'Björk, http://creativecommons.org/licenses/by/4.0/' },
    })
  })

  it.each([
    [
      'unavailable',
      '磁盘空间不足，腾出空间后重试',
      '[vost#0:0/tiff @ 0x564b] Error submitting a packet to the muxer: No space left on device',
      0,
    ],
    ['refused', '读取超过 10 分钟，已跳过', null, 10],
  ])('says why a file could not be read, and has it wait when it is not to blame, %s: %s', async (code, reason, says, taking) => {
    ;[refused, minutes] = [says, taking]
    await expect(read('图.psd')).rejects.toMatchObject({ code, message: reason })
  })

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
