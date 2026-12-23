/** Throwaway: the export as the app does it, with the encoders the FFmpeg on PATH lists, and a caption burnt in. */
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { localProcesses } from '../testing'
import type { Cut, FilmSource } from '../shared/timeline'
import { renderCut } from './render'

it.each([
  { format: 'mp4', software: false },
  { format: 'mp4', software: true },
  { format: 'webm', software: false },
] as const)('exports $format with a burnt-in caption and sound, in software: $software', { timeout: 180_000 }, async ({ format, software }) => {
  const processes = localProcesses(() => {})
  const dir = await mkdtemp(join(tmpdir(), 'try-render-'))
  const run = async (command: string, args: string[]) => {
    const lines: string[] = []
    const { code, tail } = await processes.run({ name: command, command, args, onLine: (_, line) => lines.push(line) })
    if (code !== 0) throw new Error(`${command} ${args.join(' ')}: ${tail.join('\n')}`)
    return lines
  }
  const clip = join(dir, 'clip.mp4')
  const inputs = ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24:d=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5']
  await run('ffmpeg', ['-v', 'error', '-y', ...inputs, '-c:v', 'mpeg4', '-q:v', '3', '-c:a', 'aac', clip])
  const encoders = (await run('ffmpeg', ['-hide_banner', '-encoders'])).flatMap((line) => /^ [VAS][.A-Z]{5} (\S+)/.exec(line)?.[1] ?? [])
  const source: FilmSource = { asset: `${'e'.repeat(64)}.mp4`, kind: 'video', duration: 5, name: '画面' }
  const cut: Cut = {
    id: 'cut',
    name: '试片',
    fps: 24,
    width: 1920,
    height: 1080,
    clips: [
      { id: 'a', name: 'A', source, inFrame: 0, frames: 120, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 },
    ],
    sounds: [],
    captions: [{ id: 'caption', start: 0, frames: 120, text: '第一场：雨夜的码头' }],
    locked: [],
    muted: [],
    solo: [],
    sync: [],
  }
  const chosen: string[] = []
  const process_ = {
    run: async (spec: Parameters<typeof processes.run>[0]) => {
      // A Mac without the encoder chip: the hardware is not to be had, whatever is asked for.
      const args = (spec.args ?? []).flatMap((arg) => (software && arg === '-allow_sw' ? ['-require_sw'] : [arg]))
      if (software) {
        const at = args.indexOf('-q:v')
        if (at > 0) args.splice(at, 0, '-require_sw', '1')
      }
      const ended = await processes.run({ ...spec, args })
      if (args.includes('-c:v')) chosen.push(`${args[args.indexOf('-c:v') + 1]} for ${args.at(-1)}: exit ${ended.code}`)
      return ended
    },
  }
  const began = performance.now()
  const made = await renderCut({
    cut,
    runtime: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders, process: process_ },
    resolve: () => clip,
    dir: join(dir, 'out'),
    format,
    captions: 'burn',
  })
  const took = Math.round(performance.now() - began)
  const about = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,profile,width,height,bit_rate:format=duration,size', '-of', 'compact', made.output])
  console.log([`[try] ${format}, software ${software}: 5 s of 1080p in ${took} ms`, ...chosen, ...about, JSON.stringify(made.inspection.warnings)].join('\n  '))
  const tried = join(process.env['RUNNER_TEMP']!, 'tried')
  await mkdir(tried, { recursive: true })
  await copyFile(made.inspection.framesAt.middle, join(tried, `export-${format}-${software}.png`))
  await copyFile(made.output, join(tried, `export-${software}.${format}`))
  expect(made.inspection.frames).toBe(120)
  await processes.close()
})
