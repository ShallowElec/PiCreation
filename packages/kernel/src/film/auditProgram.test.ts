import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyDocument } from '@picreation/core'
import { describe, expect, it, onTestFinished } from 'vitest'
import { loadSharp } from '../loadSharp'
import { emptyEpisode } from '../shared/film'
import { addFindings } from '../shared/filmReview'
import { NOTHING_OFFERED } from '../shared/image'
import { reviewFrame } from '../shared/reviews'
import { KernelError } from '../shared/rpc'
import type { StoryShot } from '../shared/story'
import { emptyCut, type FilmClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { auditProgram, inspectProgram } from './auditProgram'
import type { ProductionInput } from './productionInput'

const asset = 'a'.repeat(64) + '.mp4'
const clip = (id: string, frames: number, inFrame = 0): FilmClip => ({
  id,
  name: id,
  frames,
  inFrame,
  speed: 1,
  volume: 1,
  fit: 'contain',
  transition: 'cut',
  transitionFrames: 0,
  source: { kind: 'video', name: id, asset },
})
function job(...clips: FilmClip[]): ProductionInput {
  const episode = emptyEpisode('episode', 'Film')
  const unexpected = () => {
    throw new Error('Unexpected external work')
  }
  let id = 0
  return {
    episode,
    doc: emptyDocument(),
    film: { episodes: [episode], entities: [], materials: [] },
    offering: NOTHING_OFFERED,
    cut: { ...emptyCut('cut'), clips, width: 96, height: 64, fps: 10 },
    local: true,
    dir: tmpdir(),
    models: tmpdir(),
    signal: new AbortController().signal,
    media: unexpected,
    newId: () => `review-${++id}`,
    room: async () => {},
    resolve: async () => undefined,
    put: unexpected,
    deliver: unexpected,
    runtime: unexpected,
    progress: () => {},
  }
}
const shot = (id: string, source: string, action: string): StoryShot => ({
  id,
  number: id,
  source,
  action,
  scene: '码头',
  people: '小林',
  duration: '2s',
  held: true,
  sound: '',
  references: '',
  imageIds: [],
})

it('pins omissions, stale script anchors and timing differences to the cut, not storyboard indices', async () => {
  const input = job({ ...clip('one', 10), shotId: 'a' }, { ...clip('three', 15), shotId: 'c' })
  input.episode.story = {
    title: '',
    script: '开门。等候。出发。',
    shots: [
      { ...shot('a', '开门。', '画面左侧，向左走，看向左'), anchor: { start: 0, end: 3 } },
      shot('b', '等候。', '等待'),
      { ...shot('c', '离开。', '画面右侧，向右走，看向右'), anchor: { start: 6, end: 9 } },
    ],
  }
  const result = await auditProgram(input)
  const story = result.findings!.filter((entry) => entry.code === 'story')
  expect(story).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ item: 'one', frame: 0, text: expect.stringContaining('剪辑 10 帧') }),
      expect.objectContaining({ frame: 10, text: expect.stringContaining('第 2 镜未出现') }),
      expect.objectContaining({ frame: 10, item: 'three', text: expect.stringContaining('定位已失效') }),
      expect.objectContaining({ frame: 24, text: expect.stringContaining('7 至 9') }),
    ]),
  )
  for (const code of ['direction', 'gaze', 'space'])
    expect(result.findings).toContainEqual(expect.objectContaining({ code, frame: 10, item: 'three', reference: 'one' }))
  expect(result.notices.join(' ')).toContain('未实测')
  const scoped = await auditProgram(input, { start: 12, end: 15 })
  expect(scoped.findings!.every(({ frame }) => frame >= 12 && frame < 15)).toBe(true)
  expect(scoped.findings!.map((f) => f.text).join('')).not.toContain('未出现')
  await expect(inspectProgram(input, { start: 12, end: 15 }, 13)).rejects.toThrow('找不到镜头媒体')
})

it('offers a completion review before any footage exists, but never accepts a fabricated playback range', async () => {
  const input = job()
  input.episode.story.script = '开门。'
  const result = await auditProgram(input)
  expect(result.findings).toContainEqual(expect.objectContaining({ code: 'story', frame: 0, text: expect.stringContaining('没有分镜') }))
  await expect(auditProgram(input, { start: 0, end: 1 })).rejects.toThrow('审片范围')
})

it('names the missing runtime without declaring footage or a candidate verified', async () => {
  const input = job(clip('take', 10))
  input.resolve = async () => join(input.dir, asset)
  input.runtime = async () => {
    throw new KernelError('unavailable', '未安装 FFmpeg')
  }
  const result = await auditProgram(input)
  expect(result.notices.join(' ')).toMatch(/未实测.*未安装 FFmpeg/)
  await expect(inspectProgram(input, { start: 0, end: 10 }, 3)).rejects.toThrow('未安装 FFmpeg')
})

const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? ''
const available = /\blibx264\s/.test(encoders) && /\baac\s/.test(encoders) && !spawnSync('ffprobe', ['-version']).error
async function footage(input: ProductionInput, filter: string) {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-audit-'))
  const processes = localProcesses(() => {})
  onTestFinished(async () => {
    await processes.close()
    await rm(dir, { recursive: true, force: true })
  })
  const video = await processes.run({
    name: 'FFmpeg',
    command: 'ffmpeg',
    args: [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=gray:s=96x64:r=10:d=3,${filter}`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=3',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-c:a',
      'aac',
      join(dir, asset),
    ],
  })
  expect(video.code, video.tail.join('\n')).toBe(0)
  input.dir = dir
  input.runtime = async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libx264', 'aac'], process: processes })
  input.resolve = async (file) => (existsSync(join(dir, file)) ? join(dir, file) : undefined)
  input.put = async (path, origins) => {
    expect(origins).toContain(asset)
    const file = 'b'.repeat(64) + '.png'
    await copyFile(path, join(dir, file))
    return file
  }
}

describe.skipIf(!available)('rendered programme review', () => {
  it('measures trimmed absolute frames, preserves separate flashes in one clip and saves the exact comparison frame', async () => {
    const input = job({ ...clip('intro', 3), source: undefined }, clip('take', 28, 2))
    await footage(
      input,
      [
        `drawbox=c=white:t=fill:enable='eq(n,5)+eq(n,10)'`,
        `drawbox=w=iw/2:c=white:t=fill:enable='gte(n,15)'`,
        `drawbox=x=iw/2:w=iw/2:c=black:t=fill:enable='gte(n,15)'`,
        `drawbox=c=black:t=fill:enable='between(n,19,20)'`,
      ].join(','),
    )
    const { findings, image, checked } = await inspectProgram(input, { start: 4, end: 27 }, 6)
    const flashes = findings.filter((entry) => entry.code === 'flicker')
    expect(flashes).toMatchObject([
      { frame: 6, item: 'take' },
      { frame: 11, item: 'take' },
    ])
    expect(findings).toContainEqual(expect.objectContaining({ frame: 16, code: 'motion', item: 'take' }))
    expect(findings).toContainEqual(expect.objectContaining({ frame: 20, code: 'gap', item: 'take' }))
    expect(findings).toContainEqual(expect.objectContaining({ frame: 4, code: 'audio', text: expect.stringContaining('静音') }))
    expect(checked.has('flicker')).toBe(true)
    expect(checked.has('audio')).toBe(true)
    expect(checked.has('colour')).toBe(false)
    const decoded = await (await loadSharp())(join(input.dir, image.asset)).raw().toBuffer()
    expect(decoded[0]).toBeGreaterThan(240)
    const saved = addFindings(input.episode, input.cut, flashes, input.newId, 100)
    saved.reviews[0]!.finding!.ignored = true
    const rechecked = addFindings(saved, input.cut, flashes, input.newId, 101)
    expect(rechecked.reviews.map((note) => reviewFrame(note, input.cut, rechecked))).toEqual([6, 11])
    expect(rechecked.reviews[0]?.finding?.ignored).toBe(true)
    expect((await readdir(input.dir)).sort()).toEqual([asset, image.asset])
  })
  it('checks both sides of real edits, not a missing intro or a transition mistaken for a flash', async () => {
    const input = job({ ...clip('intro', 4), source: undefined }, clip('a', 10), clip('b', 10, 10))
    await footage(input, `drawbox=c=blue:t=fill:enable='gte(n,10)'`)
    const result = await auditProgram(input)
    expect(result.findings).toContainEqual(expect.objectContaining({ code: 'missing', item: 'intro', frame: 0 }))
    expect(result.findings).toContainEqual(expect.objectContaining({ code: 'colour', frame: 14, item: 'b', reference: 'a' }))
    expect(result.findings).toContainEqual(expect.objectContaining({ code: 'frozen', frame: 4, item: 'a' }))
    expect(result.findings!.some(({ code }) => code === 'motion' || code === 'flicker')).toBe(false)
    expect(result.notices.join(' ')).toMatch(/4 帧.*未实测/)
    const next = await inspectProgram(input, { start: 14, end: 21 }, 14)
    expect(next.checked.has('light')).toBe(false)
    expect(next.checked.has('colour')).toBe(false)
    expect(next.checked.has('flicker')).toBe(false)
  })
})
