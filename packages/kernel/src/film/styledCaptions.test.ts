import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { emptyCut, playedCut, type PlayedCaption } from '../shared/timeline'
import { highlightWords } from '../shared/textAnimation'
import { localProcesses } from '../testing'
import { loadSharp } from '../loadSharp'
import { partsOf, pictureOf } from './composite'
import { renderCut } from './render'
import { styledCaptions } from './styledCaptions'

const width = 160,
  height = 96
const project = { ...emptyCut('cut'), width, height }
const cue: PlayedCaption = { id: 'words', start: 7, frames: 13, text: 'WW' }

it('times Chinese graphemes and Latin words, not punctuation, code units or line breaks', () => {
  const text = '潮水，\r\nCafe\u0301 is here!'
  const { spans } = highlightWords({ ...cue, text, animation: { type: 'highlight' } })!
  expect(spans.map(({ from, to, start, end }) => [text.slice(from, to), start, end])).toEqual([
    ['潮', 0, 3],
    ['水', 3, 6],
    ['Cafe\u0301', 6, 8],
    ['is', 8, 11],
    ['here', 11, 13],
  ])
})

it.each(['highlight', 'rise'] as const)('keeps inline overrides, hard breaks and apparent ASS records literal during %s', (type) => {
  const text = 'Left {\\pos(1,2)} \\N\r\nDialogue: fake\0Right'
  const cut = playedCut({ ...project, captions: [{ ...cue, text, animation: { type } }] })
  const script = styledCaptions(cut, cut.captions, undefined, { start: 9, end: 10 })
  const events = script.split('\n').filter((line) => line.startsWith('Dialogue:'))
  expect(events).toHaveLength(1)
  const userText = events[0]!.replace(/(?<!\\)\{\\[^}]+\}/g, '')
  expect(userText).not.toContain('\\pos(')
  expect(userText.split('\\N')).toHaveLength(2)
  expect(userText.replaceAll('\u2060', '').replace(/\\([{}])/g, '$1')).toContain('Left {\\pos(1,2)} \\N\\NDialogue: fake\uFFFDRight')
})

async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-text-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const filters = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout ?? ''
const draws = /\bsubtitles\s+V->V/.test(filters)
const encodes = (spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? '').includes('libx264')

const movie = draws && encodes && !spawnSync('ffprobe', ['-version']).error

async function burn(line: PlayedCaption, range: { start: number; end: number }) {
  const dir = await directory()
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const { inspection } = await renderCut({
    cut: { ...project, captionSize: 15, captions: [line] },
    range,
    runtime: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', process: processes, encoders: ['libx264'] },
    format: 'mp4',
    captions: 'burn',
    dir,
    resolve: () => undefined,
  })
  return inspection.framesAt
}

async function centre(file: string, ink: 'white' | 'green') {
  const pixels = await (await loadSharp())(file).removeAlpha().raw().toBuffer()
  let x = 0,
    y = 0,
    count = 0
  for (let i = 0; i < pixels.length; i += 3) {
    if (ink === 'green' ? pixels[i + 1]! - pixels[i]! < 60 : pixels[i]! < 100) continue
    x += (i / 3) % width
    y += Math.floor(i / 3 / width)
    count++
  }
  return { x: x / count, y: y / count }
}

it.skipIf(!movie)('burns a word switch even without a custom style, on the original timeline inside a range', async () => {
  const { first, middle, last } = await burn(
    { ...cue, text: 'WW WW WW', frames: 18, animation: { type: 'highlight', color: '#00FF00' } },
    { start: 15, end: 21 },
  )
  for (const frame of [first, middle]) expect(Math.abs((await centre(frame, 'green')).x - width / 2)).toBeLessThan(5)
  expect((await centre(last, 'green')).x).toBeGreaterThan(width / 2 + 10)
})

it.skipIf(!movie)('burns unstyled dialogue on its own path, holding both ends outside the sampled frames', async () => {
  const positions = [
    { frame: 2, x: 0.25, y: 0.75 },
    { frame: 6, x: 0.75, y: 0.4 },
    { frame: 10, x: 0.5, y: 0.8 },
  ]
  const { first, middle, last } = await burn({ ...cue, positions }, { start: 8, end: 19 })
  const a = await centre(first, 'white')
  const b = await centre(middle, 'white')
  const c = await centre(last, 'white')
  expect(Math.abs(a.x - 40)).toBeLessThan(4)
  expect(b.x).toBeGreaterThan(105)
  expect(b.y).toBeLessThan(a.y - 20)
  expect(Math.abs(c.x - 80)).toBeLessThan(4)
  expect(c.y).toBeGreaterThan(b.y + 20)
})

async function captionPixels(line: PlayedCaption, format: 'gray' | 'rgb24') {
  const dir = await directory()
  const cut = playedCut({ ...project, captions: [line] })
  const range = { start: 8, end: 19 }
  const part = partsOf([], range)[0]!
  await writeFile(join(dir, 'text.ass'), styledCaptions(cut, cut.captions, undefined, range))
  return execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      pictureOf(part, cut, {}, [{ file: 'text.ass' }], false),
      '-map',
      '[picture]',
      '-frames:v',
      String(part.frames),
      '-pix_fmt',
      format,
      '-f',
      'rawvideo',
      '-',
    ],
    { cwd: dir },
  )
}

it.skipIf(!draws)('keeps measured words and silent gaps across motion legs inside a trimmed range', async () => {
  const pixels = await captionPixels(
    {
      ...cue,
      text: 'WW WW',
      style: { color: '#FF0000', size: 15, stroke: 0 },
      animation: { type: 'highlight', color: '#00FF00' },
      timings: [
        { from: 0, to: 2, start: 0, end: 5 },
        { from: 3, to: 5, start: 7, end: 10 },
      ],
      positions: [
        { frame: 0, x: 0.25, y: 0.6 },
        { frame: 4, x: 0.75, y: 0.6 },
        { frame: 8, x: 0.375, y: 0.6 },
        { frame: 12, x: 0.625, y: 0.6 },
      ],
    },
    'rgb24',
  )
  const green = (frame: number) => {
    const start = (frame - 1) * width * height * 3
    let x = 0,
      count = 0,
      red = 0
    for (let i = 0; i < width * height; i++) {
      const p = start + i * 3
      const difference = pixels[p + 1]! - pixels[p]!
      if (difference < -50) red++
      if (difference <= 50) continue
      count++
      x += i % width
    }
    expect(red).toBeGreaterThan(0)
    return count ? x / count : undefined
  }
  expect(green(1)).toBeLessThan(60)
  expect(green(4)).toBeGreaterThan(90)
  expect(green(5)).toBeUndefined()
  expect(green(6)).toBeUndefined()
  expect(green(7)).toBeGreaterThan(75)
  expect(green(8)).toBeGreaterThan(60)
  expect(green(9)).toBeGreaterThan(70)
  expect(green(10)).toBeUndefined()
})

async function renderTitle(type: 'fade' | 'rise' | 'pop' | 'credits', positions?: PlayedCaption['positions']) {
  const line = { ...cue, lane: 1, style: { y: 60, size: 25, stroke: 0 }, animation: { type, frames: 4 }, positions }
  const pixels = await captionPixels(line, 'gray')
  const measure = (frame: number) => {
    let light = 0,
      top = height,
      left = width
    const start = (frame - 1) * width * height
    for (let i = 0; i < width * height; i++) {
      const value = pixels[start + i]!
      light = Math.max(light, value)
      if (value > 30) {
        top = Math.min(top, Math.floor(i / width))
        left = Math.min(left, i % width)
      }
    }
    return { light, top, left }
  }
  return measure
}

async function fadingTitle(type: 'fade' | 'rise' | 'pop') {
  const measure = await renderTitle(type)
  const first = measure(1)
  const last = measure(11)
  for (const edge of [first, last]) {
    expect(edge.light).toBeGreaterThan(35)
    expect(edge.light).toBeLessThan(120)
  }
  return { first, middle: measure(6), last, measure }
}

it.skipIf(!draws)('keeps both partial fades and the fully visible middle of a selected title', async () => {
  const { middle } = await fadingTitle('fade')
  expect(middle.light).toBeGreaterThan(220)
})

it.skipIf(!draws)('continues the upward travel through a partial entrance and exit', async () => {
  const { first, middle, last } = await fadingTitle('rise')
  expect(middle.light).toBeGreaterThan(220)
  expect(first.top).toBeGreaterThan(middle.top + 10)
  expect(last.top).toBeLessThan(middle.top - 10)
})

it.skipIf(!draws)('scales a popping title during its partial fade in', async () => {
  const { first, middle, measure } = await fadingTitle('pop')
  expect(middle.light).toBeGreaterThan(220)
  expect(first.left).toBeGreaterThan(measure(3).left)
})

it.skipIf(!draws)('scrolls credits through the selected middle of a title', async () => {
  const measure = await renderTitle('credits')
  const middle = measure(6)
  expect(middle.light).toBeGreaterThan(220)
  expect(measure(3).top).toBeGreaterThan(middle.top + 15)
  expect(measure(9).top).toBeLessThan(middle.top - 15)
})

it.skipIf(!draws)('follows horizontal keys without restarting or diverting a rolling credit', async () => {
  const measure = await renderTitle('credits', [
    { frame: 2, x: 0.25, y: 0.25 },
    { frame: 6, x: 0.5, y: 0.9 },
    { frame: 10, x: 0.75, y: 0.4 },
  ])
  const middle = measure(6)
  expect(measure(3).left).toBeLessThan(middle.left - 20)
  expect(measure(9).left).toBeGreaterThan(middle.left + 20)
  expect(measure(3).top).toBeGreaterThan(middle.top + 15)
  expect(measure(9).top).toBeLessThan(middle.top - 15)
})
