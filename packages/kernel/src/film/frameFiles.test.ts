import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyDocument } from '@picreation/core'
import { describe, expect, it, onTestFinished } from 'vitest'
import { extract } from '../extract'
import { whiteOf } from '../label/testing'
import { loadSharp } from '../loadSharp'
import { aiLabel, APP, pictureLabel } from '../shared/aiLabel'
import { creationMedia, refOf } from '../shared/creationMedia'
import { emptyEpisode, type Film } from '../shared/film'
import { frameSections, type FrameFilesOp } from '../shared/frameFiles'
import { NOTHING_OFFERED } from '../shared/image'
import { identity } from '../shared/motion'
import { emptyCut, playedCut, type FilmClip, type FilmSource } from '../shared/timeline'
import { localProcesses } from '../testing'
import { frameFiles } from './frameFiles'
import type { ProductionInput } from './productionInput'
import { probe } from './render'

const width = 128,
  height = 80,
  fps = 10
const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? ''
const filters = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout ?? ''
const available = /\bpng\s/.test(encoders) && !spawnSync('ffprobe', ['-version']).error
const source = (id: string): FilmSource => ({ kind: 'image', name: id, width, height, asset: `${id.repeat(64)}.png` })
const clip = (id: string, frames = 4): FilmClip & { source: FilmSource } => ({
  id,
  source: source(id),
  name: id,
  frames,
  fit: 'contain',
  speed: 1,
  volume: 0,
  transition: 'cut',
  transitionFrames: 0,
  inFrame: 0,
})
const type = 'frameFiles' as const
const output = { type, action: 'export', format: 'png' } as const
const at = (data: Buffer, x: number, frame = 0, y = height / 2) => {
  const offset = 4 * ((frame * height + y) * width + x)
  return Array.from(data.subarray(offset, offset + 4))
}
const decode = (path: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
const rgba = async (path: string) => (await loadSharp())(path).raw().toBuffer()
async function still(input: ProductionInput, id: string, color: (x: number) => number[]) {
  const data = Buffer.from(Array.from({ length: width * height }, (_, n) => color(n % width)).flat())
  await (
    await loadSharp()
  )(data, { raw: { width, height, channels: 4 } })
    .png()
    .toFile(join(input.dir, source(id).asset))
}
async function job(...clips: FilmClip[]): Promise<ProductionInput> {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-plates-'))
  const processes = localProcesses(() => {})
  onTestFinished(async () => {
    await processes.close()
    await rm(dir, { recursive: true, force: true })
  })
  const episode = emptyEpisode('episode', 'Film')
  const doc = emptyDocument()
  const film: Film = {
    episodes: [episode],
    entities: [],
    materials: ['a', 'b'].map((id) => ({ id, source: source(id), tags: [], collection: '', origin: '', created: 0 })),
  }
  let next = 0
  return {
    dir,
    doc,
    episode,
    film,
    offering: NOTHING_OFFERED,
    local: true,
    models: dir,
    cut: { ...emptyCut('cut', 'Test'), clips, width, height, fps },
    signal: new AbortController().signal,
    runtime: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libx264', 'aac'], process: processes }),
    resolve: async (asset) => (existsSync(join(dir, asset)) ? join(dir, asset) : undefined),
    media: () => creationMedia(doc, film, NOTHING_OFFERED),
    newId: () => `fresh-${++next}`,
    progress: () => {},
    room: async () => {},
    async put() {
      throw new Error('An export may not add media to the project')
    },
    async deliver(name, mime, write) {
      expect(mime).toBe('application/zip')
      const chunks: Uint8Array[] = []
      await write(async (chunk) => void chunks.push(chunk))
      const path = join(dir, name)
      await writeFile(path, Buffer.concat(chunks))
      return { name, path }
    },
  }
}
async function unpack(input: ProductionInput, op: Extract<FrameFilesOp, { action: 'export' }>) {
  const { delivery, points } = await frameFiles(input, op)
  const out = join(input.dir, 'unpacked')
  await extract(delivery!.path!, out)
  return { out, points }
}

it('appends ordered, repeatable exposures without shifting a protected clip or substituting a proxy', async () => {
  const original = { ...clip('c'), protected: true as const }
  const input = await job(original)
  for (const id of ['a', 'b']) await still(input, id, () => [125, 0, 180, 255])
  const order = ['b', 'a', 'b'].map((id) => source(id).asset)
  const op = { type, action: 'import', refs: order.map(refOf), hold: 2 } as const
  const { cut } = await frameFiles(input, op)
  const [before, ...frames] = playedCut(cut!).clips
  expect(before).toMatchObject({ ...original, start: 0 })
  expect(frames.map(({ source }) => source!.asset)).toEqual(order)
  expect(frames.map(({ start, frames }) => [start, frames])).toEqual([
    [4, 2],
    [6, 2],
    [8, 2],
  ])
  expect(new Set(frames.map(({ id }) => id)).size).toBe(3)
  expect(frames.every(({ group }) => group && group === frames[0]!.group)).toBe(true)
  expect(input.cut.clips).toEqual([original])
  input.cut.locked = ['picture']
  await expect(frameFiles(input, op)).rejects.toThrow('锁定')
  input.cut.locked = []
  await rm(join(input.dir, source('a').asset))
  await expect(frameFiles(input, op)).rejects.toThrow('第 2 张原图')
  await expect(frameFiles(input, { ...op, refs: [op.refs[0]!, '../a.png'] })).rejects.toThrow('项目内')
})

it('splits contiguous scenes in played order and clips authored chapters to the selected frames', async () => {
  const { cut, episode } = await job(...['a', 'b', 'c', 'd', 'e'].map((id) => ({ ...clip(id), shotId: id, excluded: id === 'b' })))
  episode.story.shots = cut.clips.map(({ id }) => ({
    id,
    scene: ['b', 'd'].includes(id) ? 'Night' : 'Day',
    number: id,
    action: '',
    people: '',
    references: '',
    imageIds: [],
    source: '',
    sound: '',
    duration: '',
  }))
  const range = { start: 2, end: 15 }
  expect(frameSections(cut, episode, { ...output, range, split: 'scene' })).toEqual([
    { start: 2, end: 8, name: 'Day' },
    { start: 8, end: 12, name: 'Night' },
    { start: 12, end: 15, name: 'Day' },
  ])
  cut.chapters = [
    { id: 'one', name: 'One', kind: 'chapter', start: 0, frames: 5 },
    { id: 'two', name: 'Two', kind: 'chapter', start: 10, frames: 6 },
  ]
  expect(frameSections(cut, episode, { ...output, range, split: 'chapter' })).toEqual([
    { start: 2, end: 5, name: 'One' },
    { start: 10, end: 15, name: 'Two' },
  ])
  expect(() => frameSections(cut, episode, { ...output, range, split: 'marker' })).toThrow('没有可导出')
  cut.chapters = ['A', 'B', 'C'].map((name, i) => ({ name, id: name, start: i === 2 ? 12 : 3, frames: 1, kind: 'marker' }))
  expect(frameSections(cut, episode, { ...output, range, split: 'marker' })).toEqual([
    { start: 3, end: 12, name: 'A' },
    { start: 3, end: 12, name: 'B' },
    { start: 12, end: 15, name: 'C' },
  ])
  expect(() => frameSections(cut, episode, { ...output, range: { start: 0, end: 17 } })).toThrow('范围')
})

describe.skipIf(!available)('lossless project delivery', () => {
  it('delivers only selected numbered frames with source alpha and labels, even across clip boundaries', async () => {
    const input = await job({ ...clip('a'), name: '../private/address.png' }, clip('b'), clip('c'))
    await still(input, 'a', () => [250, 0, 0, 100])
    await still(input, 'b', () => [0, 0, 255, 255])
    input.label = aiLabel(APP, 'test')
    const { out } = await unpack(input, { ...output, split: 'clip', range: { start: 3, end: 6 } })
    const folders = (await readdir(out)).sort()
    expect(folders).toHaveLength(2)
    expect(folders.join()).not.toContain('private')
    const [one, two] = folders.map((name) => join(out, name))
    expect(await readdir(one!)).toEqual(['frame-00000003.png'])
    expect((await readdir(two!)).sort()).toEqual(['frame-00000004.png', 'frame-00000005.png'])
    const file = join(one!, 'frame-00000003.png')
    expect(await pictureLabel(await readFile(file))).toBe(input.label)
    expect(await whiteOf(file)).toBeDefined()
    const red = at(await rgba(file), 32)
    expect(red[0]).toBeGreaterThan(235)
    expect(Math.abs(red[3]! - 100)).toBeLessThan(3)
    expect(at(await rgba(join(two!, 'frame-00000005.png')), 32)[2]).toBeGreaterThan(240)
  })

  it('keeps real black opaque while keying green, animating overlay opacity and moving the adjustment on its own clock', async () => {
    const input = await job({ ...clip('a', 6), effects: [{ type: 'key', color: '#00ff00', similarity: 0.15, softness: 0 }] })
    await still(input, 'a', (x) => (x < width / 2 ? [0, 0, 0, 255] : [0, 255, 0, 255]))
    await still(input, 'b', () => [255, 0, 0, 255])
    input.cut.overlays = [
      {
        ...clip('b', 4),
        lane: 1,
        start: 1,
        transform: { ...identity, x: 0.25, scale: 0.5 },
        keyframes: [
          { frame: 0, opacity: 0 },
          { frame: 2, opacity: 1 },
        ],
      },
    ]
    input.cut.adjustments = [{ id: 'flip', start: 4, frames: 1, name: 'Flip', effects: [{ type: 'flipX' }] }]
    const { out } = await unpack(input, { ...output, range: { start: 1, end: 6 } })
    const frame = (n: number) => rgba(join(out, '01-Test', `frame-0000000${n}.png`))
    const first = await frame(1)
    expect(at(first, 32)[3]).toBe(255)
    expect(at(first, 32)[0]).toBeLessThan(8)
    expect(at(first, 96)[3]).toBe(0)
    const mid = at(await frame(2), 96)
    expect(mid[0]).toBeGreaterThan(235)
    expect(Math.abs(mid[3]! - 127)).toBeLessThan(4)
    expect(at(await frame(3), 96)[3]).toBe(255)
    expect(at(await frame(4), 32)[0]).toBeGreaterThan(235)
    expect(at(await frame(5), 96)[3]).toBe(0)
  })

  it.skipIf(!/\bsubtitles\s+V->V/.test(filters))(
    'writes straight-alpha animated type into a transparent MOV over a gap without restarting the fade at the in-point',
    async () => {
      const input = await job()
      input.cut.captions = [
        {
          id: 'title',
          text: 'WW',
          lane: 1,
          start: 2,
          frames: 12,
          style: { y: 60, size: 25, stroke: 0 },
          animation: { type: 'fade', frames: 4 },
        },
      ]
      const { out } = await unpack(input, { ...output, format: 'alpha', range: { start: 3, end: 13 } })
      const movie = join(out, '01-Test.mov')
      const pixels = decode(movie)
      expect(pixels).toHaveLength(width * height * 4 * 10)
      const brightest = (frame: number) => {
        const start = frame * width * height * 4
        let best = start
        for (let i = start; i < start + width * height * 4; i += 4) if (pixels[i + 3]! > pixels[best + 3]!) best = i
        return pixels.subarray(best, best + 4)
      }
      expect(at(pixels, 2, 5)[3]).toBe(0)
      expect(brightest(0)[3]).toBeGreaterThan(35)
      expect(brightest(0)[3]).toBeLessThan(120)
      expect(brightest(0)[0]).toBeGreaterThan(210)
      expect(brightest(5)[3]).toBeGreaterThan(240)
      expect(brightest(9)[3]).toBeLessThan(150)
    },
  )

  it('keeps the original transition clock and ignores the hidden colour of transparent pixels during a dissolve', async () => {
    const input = await job(clip('a'), { ...clip('b', 8), transition: 'dissolve', transitionFrames: 4 })
    await still(input, 'a', () => [255, 0, 0, 0])
    await still(input, 'b', () => [0, 0, 255, 255])
    const { out } = await unpack(input, { ...output, range: { start: 6, end: 7 } })
    const pixel = at(await rgba(join(out, '01-Test', 'frame-00000006.png')), 64)
    expect(Math.abs(pixel[3]! - 127)).toBeLessThan(5)
    expect(pixel[0]).toBeLessThan(15)
    expect(pixel[2]).toBeGreaterThan(235)
  })

  it('joins multiple lossless parts without dropping, repeating or flattening a one-frame exposure', async () => {
    const input = await job()
    await still(input, 'a', () => [255, 0, 0, 80])
    await still(input, 'b', () => [0, 0, 255, 200])
    const refs = Array.from({ length: 11 }, (_, i) => refOf(source(i % 2 ? 'b' : 'a').asset))
    input.cut = (await frameFiles(input, { type, action: 'import', refs })).cut!
    input.label = aiLabel(APP, 'test-movie')
    const { out } = await unpack(input, { ...output, format: 'alpha' })
    const path = join(out, '01-Test.mov')
    const pixels = decode(path)
    expect(pixels).toHaveLength(width * height * 4 * refs.length)
    for (let i = 0; i < refs.length; i++) {
      const pixel = at(pixels, 16, i)
      expect(pixel[i % 2 ? 2 : 0]).toBeGreaterThan(240)
      expect(Math.abs(pixel[3]! - (i % 2 ? 200 : 80))).toBeLessThan(3)
    }
    expect(
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=AIGC', '-of', 'default=nw=1:nk=1', path], {
        encoding: 'utf8',
      }).trim(),
    ).toBe(input.label)
  })

  it.skipIf(!encoders.includes('libvpx-vp9'))(
    'decodes the separate WebM matte rather than silently reading an opaque VP9 stream',
    async () => {
      const asset = `${'a'.repeat(64)}.webm`
      const input = await job({ ...clip('a', 2), source: { name: 'Matte', asset, kind: 'video' } })
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `color=red@0.35:s=${width}x${height}:r=${fps}:d=1,format=yuva420p`,
        '-c:v',
        'libvpx-vp9',
        '-pix_fmt',
        'yuva420p',
        join(input.dir, asset),
      ])
      const { out } = await unpack(input, output)
      const pixel = at(await rgba(join(out, '01-Test', 'frame-00000001.png')), 32)
      expect(Math.abs(pixel[3]! - 89)).toBeLessThan(5)
      expect(pixel[0]).toBeGreaterThan(235)
    },
  )

  it.skipIf(!encoders.includes('libx264') || !encoders.includes('aac'))(
    'renders distinct marker windows across a shot boundary with only their audible interval',
    async () => {
      const input = await job(clip('a'), clip('b'))
      await still(input, 'a', () => [255, 0, 0, 255])
      await still(input, 'b', () => [0, 0, 255, 255])
      const asset = `${'f'.repeat(64)}.wav`
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', join(input.dir, asset)])
      input.cut.sounds = [
        {
          id: 'noise',
          start: 5,
          frames: 2,
          track: 'effects',
          source: { asset, name: 'Tone', kind: 'audio' },
          inFrame: 0,
          volume: 1,
          fadeIn: 0,
          fadeOut: 0,
        },
      ]
      input.cut.chapters = [
        { id: 'm1', name: 'Point', kind: 'marker', start: 1, frames: 1 },
        { id: 'm2', name: 'Span', kind: 'marker', start: 5, frames: 2 },
      ]
      const { out, points } = await unpack(input, { ...output, format: 'mp4', split: 'marker', range: { start: 2, end: 8 } })
      expect(points.map(({ frame, end }) => [frame, end])).toEqual([
        [2, 5],
        [5, 7],
      ])
      const first = join(out, '01-Point.mp4'),
        second = join(out, '02-Span.mp4')
      const runtime = await input.runtime()
      expect(await probe(runtime, first, input.signal, true)).toMatchObject({ audio: false, frames: 3 })
      expect(await probe(runtime, second, input.signal, true)).toMatchObject({ audio: true, frames: 2 })
      const pixels = decode(first)
      expect(at(pixels, 64, 1)[0]).toBeGreaterThan(235)
      expect(at(pixels, 64, 2)[2]).toBeGreaterThan(235)
    },
  )

  it('stops a cancelled ZIP on the first send and removes the pictures it spooled', async () => {
    const input = await job(clip('a'))
    await still(input, 'a', () => [0, 0, 0, 255])
    const controller = new AbortController()
    input.signal = controller.signal
    let chunks = 0
    input.deliver = async (name, _mime, write) => {
      await write(async () => {
        chunks++
        controller.abort(new Error('Cancelled'))
      })
      return { name }
    }
    await expect(frameFiles(input, output)).rejects.toThrow('Cancelled')
    expect(chunks).toBe(1)
    expect(await readdir(input.dir)).toEqual([source('a').asset])
  })
})
