/**
 * Reads for 素材库 what sharp has no decoder for, with the app's FFmpeg: videos and sounds, and the pictures of a few
 * formats. FFmpeg makes one ordinary picture of a file, which is then read as every other picture is.
 */
import { rm, stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { MediaKind } from '@picreation/plugin-api'
import { rightsInTags } from '../materials-indexer/rights'
import type { IndexerRequest } from '../materialsIndexer'
import { newer, type Found } from '../runtimes'
import { MATERIAL_FORMATS } from '../shared/materials'
import { NO_ROOM } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import type { FileFacts, MaterialsIndexer } from './materials'

const isSince = (version: string) => (found: Found) => found.version !== undefined && !newer(version, found.version)
/** Phones store a HEIC in tiles, which FFmpeg puts together from here on; one before gives a tile for the picture. */
const HEIC_SINCE = '8.1'
/** From here on FFmpeg turns the colours of an HDR video, which come out grey as they are, into those of a picture. */
const mapsHdr = isSince('8.0')
/** What a video says of the light in its pixels when it is HDR: PQ and HLG. */
const HDR = ['smpte2084', 'arib-std-b67']

/** The small picture is all there is to show of these files, so it is as wide as any that is asked for. */
const WIDTH = 1024
/** How wide a frame is made at most, and as many pixels as sharp takes, to which FFmpeg holds only what it decodes. */
const MAX_WIDTH = 0x3fff
const MAX_PIXELS = MAX_WIDTH ** 2
/** How long FFmpeg may take at one file: the wave of a sound of hours is worked out from all of it. */
const LIMIT_MINUTES = 10
/** How far in the frame is that shows a video, as many begin black. */
const INTO = 0.1
/** How many peaks a wave has at most, and how long a sound that does not say is taken to be when it is cut into as many. */
const PEAKS = 200
const UNKNOWN_SECONDS = 20

/** How FFmpeg hands on a picture: in a file of a format, not packed, as it is read at once. */
interface HandOver {
  extension: string
  options: string[]
  /** Whether the options make it another shape. */
  squashed?: boolean
}
/** Made and read in the least time. */
const TIFF: HandOver = { extension: 'tif', options: ['-pix_fmt', 'rgb24', '-compression_algo', 'raw'] }
/** For one that may be see-through, or have a colour profile, which FFmpeg puts into no TIFF. */
const PNG: HandOver = { extension: 'png', options: ['-compression_level', '0'] }
/**
 * For a HEIC, which phones make by the thousand: squashed into a frame as tall as a phone's tallest needs, as its header
 * tells its shape. All of its pixels take three times as long.
 */
const SQUASHED: HandOver = {
  extension: 'png',
  options: [...PNG.options, '-pix_fmt', 'rgb24', '-s', `${WIDTH}x${Math.round((WIDTH * 16) / 9)}`, '-sws_flags', 'area'],
  squashed: true,
}

/** What reading with FFmpeg needs of the kernel. */
export interface FfmpegRuns {
  /** The app's FFmpeg, one that `fits` if there can be: found on the machine, else downloaded now. */
  need(fits?: (found: Found) => boolean): Promise<Found>
  /** Runs a program to its end at the lowest priority, `heard` getting each line of what it says. */
  run(
    spec: { name: string; command: string; args: string[]; timeoutMs: number },
    heard: (stream: 'stdout' | 'stderr', line: string) => void,
  ): Promise<{ code: number | null; tail: string[] }>
  /** Reads a picture that FFmpeg made (`IndexerProcess.ask`). */
  picture(request: IndexerRequest): Promise<FileFacts>
}

const BROKEN = '文件已损坏，无法读取'
/** What FFmpeg says when a file cannot be read for another reason than damage, and what that is to the person. */
const CAUSES: [says: RegExp, reason: string][] = [
  [/no space left/i, NO_ROOM],
  // A little over as many as it takes itself, it calls the size invalid.
  [/max pixel count|picture size \d{3,}x\d{3,} is invalid/i, '图片过大，最多支持 2.6 亿像素'],
  [/no decoder|not (yet )?(implemented|supported)|unsupported/i, '不支持这种编码'],
]

type Tool = Awaited<ReturnType<typeof toolFor>>

/**
 * An FFmpeg that `fits`, ready to read the file at `path`, a small picture of which goes to `small`, if that is named.
 * Rejects with `missing` when there is none: nothing is wrong with the file, and the components tell why there is none.
 */
async function toolFor(runs: FfmpegRuns, path: string, small: string | undefined, missing: string, fits?: (found: Found) => boolean) {
  const found = await runs.need(fits).catch(() => null)
  if (!found || (fits && !fits(found))) throw new KernelError('unavailable', missing)
  const commands = { ffmpeg: found.path, ffprobe: join(dirname(found.path), `ffprobe${extname(found.path)}`) }

  async function run(name: keyof typeof commands, args: string[], line: (text: string) => void = () => {}): Promise<void> {
    const started = Date.now()
    const timeoutMs = LIMIT_MINUTES * 60_000
    let reason: string | undefined
    const { code, tail } = await runs.run({ name, command: commands[name], args: ['-v', 'error', ...args], timeoutMs }, (stream, text) => {
      if (stream === 'stdout') line(text)
      // The first is the one the others come of.
      else reason ??= CAUSES.find(([says]) => says.test(text))?.[1]
    })
    if (code === 0) return
    if (Date.now() - started >= timeoutMs) throw new KernelError('refused', `读取超过 ${LIMIT_MINUTES} 分钟，已跳过`)
    if (code === null) throw new KernelError('refused', '读取时出错', { cause: `${name} was ended` })
    // Of a full disk, no file is the cause: they wait for room.
    throw new KernelError(reason === NO_ROOM ? 'unavailable' : 'refused', reason ?? BROKEN, { cause: `${name}: ${tail.join(' | ')}` })
  }

  /** What the picture says that `input` names, which FFmpeg decodes from the file `of`, if that is named; null for none. */
  async function picture(input: string[], { extension, options, squashed }: HandOver, of?: string): Promise<FileFacts | null> {
    const decoded = `${small ?? path}.${extension}`
    try {
      const limits = ['-threads', '1', '-max_pixels', String(MAX_PIXELS)]
      await run('ffmpeg', [...limits, ...input, '-frames:v', '1', '-update', '1', ...options, '-y', decoded])
      const made = await stat(decoded).then(
        () => true,
        () => false,
      )
      return made ? await runs.picture({ path: decoded, small, width: WIDTH, of, squashed }) : null
    } finally {
      await rm(decoded, { force: true })
    }
  }

  /** Runs ffmpeg through all that `args` names of the file, to no output, and answers how many seconds that is. */
  async function lengthOf(args: string[], line: (text: string) => void = () => {}): Promise<number> {
    let us = 0
    await run('ffmpeg', [...args, '-nostats', '-progress', 'pipe:1', '-f', 'null', '-'], (text) => {
      // N/A until there is something to tell.
      us = Number(/^out_time_us=(\d+)$/.exec(text)?.[1] ?? us)
      line(text)
    })
    return us / 1e6
  }

  return { found, path, run, picture, lengthOf }
}

/** What `ffprobe -show_format -show_streams -of json` prints, as far as it is read here. */
interface Stream {
  codec_type?: string
  width?: number
  sample_rate?: string
  color_transfer?: string
  disposition?: { attached_pic?: number }
  tags?: Record<string, string>
}
interface Probed {
  format?: { duration?: string; tags?: Record<string, string> }
  streams?: Stream[]
}

/** How long a sound is, and its wave: the loudest moment of each of up to 200 parts of it, as a share of the loudest of all. */
async function soundOf(tool: Tool, { sample_rate: rate }: Stream, said: number): Promise<FileFacts> {
  const perSecond = Number(rate) || 48_000
  // Samples a piece: more pieces than are kept where the file is wrong about its length, or does not say. Each is a line
  // for the kernel to hear, so there are never more than a hundred a second.
  const piece = Math.min(2 ** 20, Math.ceil(Math.max(perSecond / 100, (perSecond * (said || UNKNOWN_SECONDS)) / PEAKS)))
  const level = 'lavfi.astats.Overall.Peak_level'
  const measured = [
    `asetnsamples=n=${piece}:p=0`,
    'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level',
    `ametadata=mode=print:key=${level}:file=-:direct=1`,
  ]
  const peaks: number[] = []
  const duration = await tool.lengthOf(['-threads', '1', '-i', tool.path, '-map', '0:a:0', '-af', measured.join()], (text) => {
    // In dB under the loudest there can be: `-inf` for silence.
    if (text.startsWith(`${level}=`)) peaks.push(10 ** (Number(text.slice(level.length + 1)) / 20) || 0)
  })
  if (duration === 0) throw new KernelError('refused', BROKEN)
  const loudest = peaks.reduce((most, peak) => Math.max(most, peak), 0) || 1
  const count = Math.min(PEAKS, peaks.length)
  const from = (part: number) => (part * peaks.length) / count
  const wave = Uint8Array.from({ length: count }, (_, part) =>
    Math.round((255 * Math.max(...peaks.slice(Math.floor(from(part)), Math.ceil(from(part + 1))))) / loudest),
  )
  return { kind: 'audio', duration, wave }
}

/** How long a video is, and what its frame a little way in shows. */
async function videoOf(tool: Tool, { color_transfer: light = '' }: Stream, said: number): Promise<FileFacts> {
  // A recording that was never closed, as browsers make them, does not say how long it is.
  const duration = said || (await tool.lengthOf(['-i', tool.path, '-map', '0:V:0', '-c', 'copy']))
  const mapped = HDR.includes(light) && mapsHdr(tool.found) ? ':out_primaries=bt709:out_transfer=iec61966-2-1:intent=perceptual' : ''
  // As it shows, where its pixels are not square; no wider than can be held, whatever it says of their shape.
  const width = `min(trunc(iw*sar),min(${MAX_WIDTH},${MAX_PIXELS}/ih))`
  const shown = `scale=w='${width}':h=ih${mapped},setsar=1`
  const frameAt = (seconds: number) => tool.picture(['-ss', String(seconds), '-i', tool.path, '-map', '0:V:0', '-vf', shown], TIFF)
  // One cut off in transfer may have nothing left so far in, or nothing that can be read.
  const seen = (await frameAt(duration * INTO).catch(() => null)) ?? (await frameAt(0))
  if (!seen) throw new KernelError('refused', BROKEN)
  return { ...seen, kind: 'video', ...(duration && { duration }) }
}

const formatsOf = (kind: MediaKind) => Object.keys(MATERIAL_FORMATS).filter((format) => MATERIAL_FORMATS[format]?.kind === kind)

/** How many files each reader takes at a time, as programs of their own. */
const AT_ONCE = 2

/** Readers with a queue each, so that no video waits for its picture while an hour of sound is gone through. */
export function ffmpegIndexers(runs: FfmpegRuns): MaterialsIndexer[] {
  const still = async (tool: Tool, handOver: HandOver) => {
    const seen = await tool.picture(['-i', tool.path], handOver, tool.path)
    if (!seen) throw new KernelError('refused', BROKEN)
    return seen
  }
  /** Reads a video or a sound. Which of the two a file is, what is in it says, not its format. */
  const media = async (path: string, small?: string): Promise<FileFacts> => {
    const tool = await toolFor(runs, path, small, '未安装：生成视频和音频的封面需要 FFmpeg')
    const lines: string[] = []
    await tool.run('ffprobe', ['-show_format', '-show_streams', '-of', 'json', path], (line) => lines.push(line))
    const { format = {}, streams = [] } = JSON.parse(lines.join('\n')) as Probed
    // The cover of a song is a stream of pictures, too.
    const video = streams.find((stream) => stream.codec_type === 'video' && stream.width && !stream.disposition?.attached_pic)
    const sound = streams.find((stream) => stream.codec_type === 'audio')
    if (!video && !sound) throw new KernelError('refused', '文件里没有画面和声音')
    const said = Number(format.duration) || 0
    const tags = Object.assign({}, ...streams.map((stream) => stream.tags), format.tags) as Record<string, string>
    return { ...(video ? await videoOf(tool, video, said) : await soundOf(tool, sound!, said)), ...rightsInTags(tags) }
  }
  return [
    {
      formats: ['heic'],
      atOnce: AT_ONCE,
      width: WIDTH,
      read: async (path, small) =>
        still(await toolFor(runs, path, small, `未安装：读取 HEIC 需要 FFmpeg ${HEIC_SINCE} 或更高版本`, isSince(HEIC_SINCE)), SQUASHED),
    },
    {
      formats: ['bmp', 'psd', 'jxl'],
      atOnce: AT_ONCE,
      width: WIDTH,
      read: async (path, small) => still(await toolFor(runs, path, small, '未安装：读取 BMP、PSD 和 JPEG XL 需要 FFmpeg'), PNG),
    },
    { formats: formatsOf('video'), atOnce: AT_ONCE, width: WIDTH, read: media },
    { formats: formatsOf('audio'), atOnce: AT_ONCE, width: WIDTH, read: media },
  ]
}
