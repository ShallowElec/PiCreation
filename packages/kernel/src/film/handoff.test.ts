import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { extract } from '../extract'
import { whiteOf } from '../label/testing'
import { aiLabel, APP } from '../shared/aiLabel'
import { emptyCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import type { HandoffOptions } from '../shared/workprint'
import { localProcesses } from '../testing'
import { fakeFfmpeg } from './fakeFfmpeg'
import { checkHandoff, writeHandoff } from './handoff'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-handoff-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function video(data: string | Buffer): FilmSource {
  return { asset: createHash('sha256').update(data).digest('hex') + '.mp4', kind: 'video', name: '原片', duration: 2 }
}
const full = 'before | the selected frames | after'
const source = video(full)
const excluded = video('excluded')
const clip = (id: string, media = source): FilmClip => ({
  id,
  name: id,
  frames: 12,
  inFrame: 6,
  speed: 1,
  fit: 'cover',
  volume: 1,
  source: media,
  transition: 'cut',
  transitionFrames: 0,
})
const edit = (): Cut => ({
  ...emptyCut('cut'),
  width: 320,
  height: 180,
  clips: [clip('one'), clip('two'), { ...clip('out', excluded), excluded: true }],
  captions: [
    { id: 'title', lane: 1, start: 0, frames: 3, text: 'Title' },
    { id: 'line', start: 6, frames: 12, text: '原声', style: { font: 'serif' } },
  ],
})
const resolve = (asset: string) => join(dir, asset)
function job(cut: Cut, options: HandoffOptions): Parameters<typeof writeHandoff>[0] {
  return {
    cut,
    options,
    dir,
    resolve,
    signal: new AbortController().signal,
    progress: () => {},
    version: '1.2.3',
    room: async () => {},
    runtime: async () => {
      throw new Error('Unexpected FFmpeg request')
    },
  }
}

async function unpack(input: Parameters<typeof writeHandoff>[0]) {
  const chunks: Uint8Array[] = []
  await writeHandoff(input, async (chunk) => void chunks.push(chunk))
  const zip = join(dir, 'out.zip')
  await writeFile(zip, Buffer.concat(chunks))
  const out = join(dir, 'unpacked')
  await extract(zip, out)
  return out
}

it('ships full originals under the OTIO relative URLs, not posters, excluded takes, or the surrounding project', async () => {
  const cut = edit()
  const poster = 'c'.repeat(64) + '.png'
  cut.clips[0]!.source = { ...source, name: '/home/private-owner/footage/take.mp4', poster }
  const sound = 'd'.repeat(64) + '.wav'
  cut.muted = ['music']
  cut.sounds = [
    {
      id: 'bed',
      start: 0,
      frames: 12,
      track: 'music',
      source: { asset: sound, name: 'Bed', kind: 'audio' },
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    },
  ]
  await writeFile(resolve(source.asset), full)
  await writeFile(resolve(sound), 'music')
  await writeFile(resolve(poster), 'poster')
  await writeFile(resolve(excluded.asset), 'excluded')
  await writeFile(join(dir, 'project.json'), 'private notes')
  const input = job(cut, { otio: true })
  const report = await checkHandoff({ cut, options: input.options, resolve })
  expect(report).toMatchObject({ files: 2, bytes: full.length + 5, errors: [], missing: [] })
  expect(report.warnings).toEqual(expect.arrayContaining([expect.stringContaining('完整原片'), expect.stringMatching(/字体.*衬线体/u)]))
  const out = await unpack(input)
  expect((await readdir(out)).sort()).toEqual(['media', 'timeline.otio'])
  const timeline = await readFile(join(out, 'timeline.otio'), 'utf8')
  expect(timeline).toContain(`media/${source.asset}`)
  expect(timeline).toContain(`media/${sound}`)
  expect(timeline).toContain('take.mp4')
  expect(timeline).not.toContain('private-owner')
  expect(timeline).not.toContain(dir)
  expect((await readdir(join(out, 'media'))).sort()).toEqual([source.asset, sound].sort())
  expect(await readFile(join(out, 'media', source.asset), 'utf8')).toBe(full)
})

it('keeps excluded originals inside the editable project only, and counts each original once in the report', async () => {
  const cut = edit()
  await writeFile(resolve(source.asset), full)
  await writeFile(resolve(excluded.asset), 'excluded')
  const options = { project: true, otio: true }
  expect(await checkHandoff({ cut, options, resolve })).toMatchObject({ files: 2, bytes: full.length + 8 })
  const out = await unpack(job(cut, options))
  expect(await readdir(join(out, 'media'))).toEqual([source.asset])
  const project = join(dir, 'project')
  await extract(join(out, 'project.picreation'), project)
  expect((await readdir(join(project, 'assets'))).sort()).toEqual([source.asset, excluded.asset].sort())
  expect(await readFile(join(project, 'assets', excluded.asset), 'utf8')).toBe('excluded')
})

it('reports missing originals by stable ID, once per file, before writing any bytes', async () => {
  const cut = edit()
  const options = { project: true }
  const report = await checkHandoff({ cut, options, resolve })
  expect(report.missing).toEqual([source.asset, excluded.asset])
  expect(report.errors.join('')).not.toContain(dir)
  expect((await checkHandoff({ cut, options: { otio: true }, resolve })).missing).toEqual([source.asset])
  let bytes = 0
  await expect(writeHandoff(job(cut, options), async (chunk) => void (bytes += chunk.length))).rejects.toThrow('原片')
  expect(bytes).toBe(0)
})

it.skipIf(process.platform === 'win32')('never ships the target of a link substituted for an original', async () => {
  const privateFile = join(dir, 'private')
  await writeFile(privateFile, 'not media')
  await symlink(privateFile, resolve(source.asset))
  const cut = edit()
  expect((await checkHandoff({ cut, options: { otio: true }, resolve })).missing).toEqual([source.asset])
})

it('budgets both copies of an original against the ZIP limit without reading the file', async () => {
  const cut = edit()
  await writeFile(resolve(source.asset), '')
  await truncate(resolve(source.asset), 2 ** 31)
  await writeFile(resolve(excluded.asset), 'excluded')
  expect((await checkHandoff({ cut, options: { otio: true }, resolve })).errors).toEqual([])
  expect((await checkHandoff({ cut, options: { otio: true, project: true }, resolve })).errors.join('')).toContain('4 GB')
})

it('exports just timed dialogue without the sources or FFmpeg and refuses an empty subtitle deliverable', async () => {
  const cut = edit()
  const options = { subtitles: true }
  const out = await unpack(job(cut, options))
  expect(await readdir(out)).toEqual(['dialogue.srt'])
  expect(await readFile(join(out, 'dialogue.srt'), 'utf8')).toBe('1\n00:00:00,250 --> 00:00:00,750\n原声\n')
  cut.captions.pop()
  expect((await checkHandoff({ cut, options, resolve })).errors.join('')).toContain('对白字幕')
})

it('requires caption burning for a reference but not for an editable handoff', async () => {
  const cut = edit()
  await writeFile(resolve(source.asset), full)
  const { runtime } = fakeFfmpeg(cut, ['libx264', 'aac'], undefined, { 'filter=subtitles': 'an unknown filter' })
  const check = (options: HandoffOptions) => checkHandoff({ cut, options, resolve, runtime })
  expect((await check({ otio: true })).errors).toEqual([])
  expect((await check({ reference: true })).errors.join('')).toContain('烧录')
})

it('checks only sources needed for the chosen stem, including the video sound on dialogue', async () => {
  const cut = edit()
  const check = (stems: HandoffOptions['stems']) => checkHandoff({ cut, options: { stems }, resolve })
  expect((await check(['music'])).missing).toEqual([])
  expect((await check(['dialogue'])).missing).toEqual([source.asset])
  cut.muted = ['dialogue']
  expect((await check(['dialogue'])).missing).toEqual([])
})

it('stops streaming when the receiving job is cancelled', async () => {
  const input = job(edit(), { subtitles: true })
  const controller = new AbortController()
  input.signal = controller.signal
  let chunks = 0
  await expect(
    writeHandoff(input, async () => {
      chunks++
      controller.abort(new Error('cancelled'))
    }),
  ).rejects.toThrow('cancelled')
  expect(chunks).toBe(1)
})

const encoders = spawnSync('ffmpeg', ['-v', 'error', '-encoders'], { encoding: 'utf8' }).stdout
const available = encoders?.includes('libx264') && encoders.includes('aac') && !spawnSync('ffprobe', ['-version']).error
it.skipIf(!available)('delivers a labelled reference and a timed WAV, not intermediate frames, scripts or originals', async () => {
  const file = join(dir, 'black.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=black:s=320x180:d=1:r=24',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    file,
  ])
  const media = video(await readFile(file))
  const cut = { ...edit(), clips: [clip('black', media)], captions: [] }
  const process = localProcesses(() => {})
  const label = aiLabel(APP, 'f'.repeat(32))
  try {
    const out = await unpack({
      ...job(cut, { reference: true, stems: ['dialogue'] }),
      resolve: () => file,
      label,
      runtime: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libx264', 'aac'], process }),
    })
    expect((await readdir(out)).sort()).toEqual(['reference.mp4', 'stems'])
    expect(await readdir(join(out, 'stems'))).toEqual(['dialogue.wav'])
    const probe = (entry: string, path: string) =>
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', entry, '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' }).trim()
    const reference = join(out, 'reference.mp4')
    expect(probe('format_tags=AIGC', reference)).toBe(label)
    const first = execFileSync('ffmpeg', ['-v', 'error', '-i', reference, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'])
    expect((await whiteOf(first))?.right).toBeLessThan(0.1)
    expect(Number(probe('format=duration', join(out, 'stems', 'dialogue.wav')))).toBeCloseTo(0.5, 4)
  } finally {
    await process.close()
  }
})
