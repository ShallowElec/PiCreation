/** FFmpeg and ffprobe without either, for the tests of what runs them. */
import { writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { filmLength, playedCut, type Cut } from '../shared/timeline'
import type { FilmRuntime } from './render'

/** How a file of each kind starts, by which a project knows it. */
const HEADS: Record<string, number[]> = {
  '.png': [0x89, 0x50, 0x4e, 0x47],
  '.mp4': [0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70],
  '.webm': [0x1a, 0x45, 0xdf, 0xa3],
}

const write = (file: string) => writeFile(file, new Uint8Array(HEADS[extname(file)] ?? []))

/**
 * It lists `encoders`; `refuses` says which of them fail here, at what width, in their trial or on the film, or hang in
 * their driver, where not even a kill ends them; `state` is what there is to a file, by its path, or to a filter it is
 * asked about; and what it is asked to export comes out as `film` says.
 */
export function fakeFfmpeg(
  film: Cut,
  encoders: string[],
  refuses: (encoder: string, width: number, trial: boolean) => boolean | 'hangs' = () => false,
  state: Record<
    string,
    | 'warned about'
    | 'of no known kind'
    | 'without a picture that decodes'
    | 'cut off'
    | 'broken off'
    | 'broken off, says FFmpeg 8.0'
    | 'tagged'
    | 'in mono'
    | 'without a sound'
    | 'short of sound'
    | 'too large for the disk'
    | 'an unknown filter'
  > = {},
) {
  const runs: string[][] = []
  const value = (args: string[], option: string) => args[args.indexOf(option) + 1]!
  const length = filmLength(playedCut(film))
  const picture = {
    codec_type: 'video',
    width: film.width,
    height: film.height,
    avg_frame_rate: `${film.fps}/1`,
    nb_read_frames: `${length}`,
  }
  let delivered = picture
  const process: FilmRuntime['process'] = {
    async run({ command, args, cwd, onLine }) {
      runs.push(args)
      const states = args.map((arg) => state[arg])
      if (basename(command).startsWith('ffprobe')) {
        if (states.includes('of no known kind')) return { code: 1, tail: ['Invalid data found when processing input'] }
        if (states.includes('warned about')) onLine?.('stderr', '[h264] co located POCs unavailable')
        const output = basename(args.at(-1)!).startsWith('film.')
        const duration = output ? Number(delivered.nb_read_frames) / film.fps : 10
        const streams = [
          { ...(output ? delivered : picture), ...(states.includes('tagged') ? { color_space: 'smpte170m' } : {}) },
          {
            codec_type: 'audio',
            channels: states.includes('in mono') ? 1 : 6,
            duration: states.includes('short of sound') ? '0.035' : `${duration}`,
          },
        ].slice(0, states.includes('without a sound') ? 1 : 2)
        onLine?.('stdout', JSON.stringify({ format: { duration: `${duration}` }, streams }))
        return { code: 0, tail: [] }
      }
      if (states.includes('an unknown filter')) {
        onLine?.('stdout', "Unknown filter 'subtitles'.")
        return { code: 0, tail: [] }
      }
      const width = Number(/color=s=(\d+)x/.exec(args.join(' '))?.[1] ?? film.width)
      const refused = args.includes('-c:v') && refuses(value(args, '-c:v'), width, args.at(-1) === '-')
      if (refused === 'hangs') return new Promise(() => undefined)
      if (refused) return { code: 1, tail: ['Error while opening encoder'] }
      if (states.includes('without a picture that decodes')) return { code: 1, tail: ['Error while decoding'] }
      if (states.includes('too large for the disk')) {
        onLine?.('stderr', '[out#0/mp4 @ 0x55] Error writing trailer: No space left on device')
        return { code: 228, tail: ['Conversion failed!'] }
      }
      const inputs = args.filter((_, i) => args[i - 1] === '-i')
      for (const [n, input] of inputs.entries()) {
        if (state[input] === 'broken off') onLine?.('stderr', `[in#${n}/matroska,webm @ 0x55] File ended prematurely`)
        if (state[input] === 'broken off, says FFmpeg 8.0') onLine?.('stderr', '[matroska,webm @ 0x55] File ended prematurely')
      }
      // Simultaneous layers and transitions can read more frames than are delivered.
      if (args.at(-1)?.startsWith('part-')) {
        const size = /(?:scale=|color=black:s=)(\d+)[:x](\d+)/.exec(value(args, '-filter_complex'))
        if (size) delivered = { ...picture, width: Number(size[1]), height: Number(size[2]) }
      }
      if (args.includes('-t') && args.includes('parts.txt'))
        delivered = { ...delivered, nb_read_frames: String(Math.round(Number(value(args, '-t')) * film.fps)) }
      const frames = args.includes('-frames:v')
        ? Number(value(args, '-frames:v'))
        : Number(/end_frame=(\d+)/.exec(args.join(' '))?.[1] ?? 0)
      onLine?.('stdout', `frame=${states.includes('cut off') ? frames - 9 : frames}`)
      const raw = args.at(-2) === 'rawvideo'
      if (raw) {
        const grid = /scale=(\d+):(\d+):flags=area[^,]*,format=(rgb24|rgba)/.exec(args[args.lastIndexOf('-vf') + 1]!)
        if (grid)
          await writeFile(args.at(-1)!, Buffer.alloc(frames * Number(grid[1]) * Number(grid[2]) * (grid[3] === 'rgba' ? 4 : 3), 128))
      }
      const still = args.find((arg) => arg.endsWith('frame-%d.png'))
      if (still) await Promise.all([0, 1, 2].map((n) => write(still.replace('%d', `${n}`))))
      else if (!raw && cwd && args.at(-1) !== '-') await write(join(cwd, args.at(-1)!))
      return { code: 0, tail: [] }
    },
  }
  return {
    runtime: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders, process },
    runs,
    /** The encoders tried, in order, and the runs that made the film's picture. */
    tried: () => runs.filter((args) => args.at(-1) === '-' && args.includes('-c:v')).map((args) => value(args, '-c:v')),
    encoded: () => runs.filter((args) => args.at(-1)!.startsWith('part-')),
  }
}
