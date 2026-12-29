import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkCreation } from '../shared/applyCreation'
import { emptyEpisode } from '../shared/film'
import { emptyCut, filmLength, playedCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { localProcesses } from '../testing'
import type { ComposeInput } from './compose'
import { referenceCut } from './reference'

const reference: FilmSource = { kind: 'video', asset: `${'a'.repeat(64)}.mp4`, name: '参考', duration: 99 }
const source: FilmSource = { kind: 'video', asset: `${'b'.repeat(64)}.mp4`, name: '原片', duration: 4 }
const dip: FilmSource = { ...reference, asset: `${'c'.repeat(64)}.mp4` }
const request = { type: 'reference', ref: 'selected', style: 'analyze' } as const
const range = { start: 12, end: 84 }
const clip = (id: string, frames: number): FilmClip => ({
  id,
  frames,
  name: id,
  source,
  inFrame: 0,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
})

function input(video = reference) {
  const cut: Cut = {
    ...emptyCut('current'),
    width: 120,
    height: 72,
    locked: ['captions', 'music'],
    clips: [
      clip('before', 12),
      clip('one', 36),
      { ...clip('two', 36), transition: 'fade', transitionFrames: 6 },
      { ...clip('last', 12), protected: true },
    ],
    overlays: [{ ...clip('overlay', 24), source, lane: 1, start: 85, protected: true }],
    captions: [{ id: 'line', text: '字幕', start: ['last', 0], frames: 16 }],
    sounds: [
      {
        id: 'song',
        source: { kind: 'audio', asset: `${'d'.repeat(64)}.wav`, name: '音乐' },
        inFrame: 0,
        start: 0,
        frames: 120,
        track: 'music',
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
      },
    ],
  }
  const reads: string[] = []
  const job: ComposeInput = {
    cut,
    episode: emptyEpisode('episode', 'Film'),
    dir,
    signal: new AbortController().signal,
    media: [
      { ref: 'other', source, description: '', uses: [] },
      { ref: request.ref, source: video, description: '', uses: [] },
    ],
    resolve: async (asset) => {
      reads.push(asset)
      return dir && existsSync(join(dir, asset)) ? join(dir, asset) : undefined
    },
    newId: () => {
      throw new Error('Unexpected new item')
    },
    runtime: async () => ({ process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }),
    room: async () => {},
  }
  return { job, reads }
}

let dir = ''
let processes: ReturnType<typeof localProcesses>
it('rejects asset paths, stale tokens and non-video references before opening any files', async () => {
  const { job, reads } = input({ ...source, kind: 'image', asset: `${'b'.repeat(64)}.png` })
  for (const ref of ['file:///clip.mp4', source.asset, 'missing', request.ref])
    await expect(referenceCut(job, { ...request, ref })).rejects.toMatchObject({ code: 'invalid' })
  expect(reads).toEqual([])
})

const installed = ['ffmpeg', 'ffprobe'].every((name) =>
  (process.env['PATH'] ?? '')
    .split(delimiter)
    .some((folder) => existsSync(join(folder, process.platform === 'win32' ? `${name}.exe` : name))),
)
describe.skipIf(!installed)('local reference measurements', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-reference-'))
    processes = localProcesses(() => {})
    const make = async (file: FilmSource, graph: string) => {
      const result = await processes.run({
        name: 'fixture',
        command: 'ffmpeg',
        args: ['-v', 'error', '-f', 'lavfi', '-i', graph, '-r', '20', '-c:v', 'mpeg4', '-threads', '1', join(dir, file.asset)],
      })
      expect(result.code, result.tail.join('\n')).toBe(0)
    }
    await make(reference, 'color=red:s=120x72:r=20:d=3,drawbox=c=blue:t=fill:enable=gte(t\\,1),drawbox=x=18:y=24:w=24:h=24:c=white:t=fill')
    await make(source, 'color=gray:s=120x72:r=20:d=4,drawbox=x=48:y=24:w=24:h=24:c=white:t=fill')
    await make(
      dip,
      'color=white:s=120x72:r=20:d=1,fade=t=out:st=0.6:d=0.4[a];color=gray:s=120x72:r=20:d=2,fade=t=in:st=0:d=0.4[b];[a][b]concat=n=2:v=1:a=0',
    )
  })
  afterAll(async () => {
    await processes?.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('reports measured boundaries, rhythm, colour and composition from the selected video alone, even on a locked track', async () => {
    const { job, reads } = input()
    job.cut.locked.push('picture')
    const result = await referenceCut(job, { ...request, range })
    expect(result.cut).toBeUndefined()
    expect(reads).toEqual([reference.asset])
    expect(result.notices.join('')).toContain('平均镜长 1.5 秒')
    expect(result.points).toMatchObject([
      { frame: 12, end: 36, label: expect.stringMatching(/0\.0 秒–1\.0 秒.*偏左.*偏暖/) },
      { frame: 36, end: 84, label: expect.stringMatching(/1\.0 秒–3\.0 秒.*硬切.*偏冷/) },
    ])
    expect(JSON.stringify(result)).not.toContain(dir)
    expect((await referenceCut(job, { ...request, style: 'both' })).cut).toBeUndefined()
  })

  it('can inspect an empty timeline and does not invent edits or cuts in a steady shot', async () => {
    const { job } = input(source)
    const report = await referenceCut({ ...job, cut: emptyCut('empty') }, request)
    expect(report.notices.join('')).toMatch(/1 个候选镜头.*0\.0 秒–4\.0 秒/)
    expect(report.points).toEqual([])
    expect((await referenceCut(job, { ...request, range, style: 'rhythm' })).cut).toBeUndefined()
  })

  const originalLook = (a: FilmClip, b: FilmClip) => {
    expect([a.grade, b.grade, a.zoom, b.zoom]).toEqual([undefined, undefined, undefined, undefined])
  }
  const matchedLook = (a: FilmClip, b: FilmClip) => {
    expect(a.grade!.temperature).toBeGreaterThan(0)
    expect(b.grade!.temperature).toBeLessThan(0)
    expect(a.zoom).toBeGreaterThan(1)
    expect(a.panX).toBeGreaterThan(0)
  }
  it.each([
    ['look', matchedLook, 36, 36, 'fade', 6],
    ['rhythm', originalLook, 24, 48, 'cut', 0],
    ['both', matchedLook, 24, 48, 'cut', 0],
  ] as const)(
    'applies only %s to complete target shots, leaving sources, adjacent clips and other tracks intact',
    async (style, checkLook, left, right, transition, frames) => {
      const { job } = input()
      const original = structuredClone(job.cut)
      const result = await referenceCut(job, { ...request, range, style })
      const next = result.cut!
      checkCreation(job.episode, original, next)
      const [before, a, b, after] = next.clips
      expect(job.cut).toEqual(original)
      expect([before, after]).toEqual([original.clips[0], original.clips[3]])
      expect([next.sounds, next.captions, next.overlays]).toEqual([original.sounds, original.captions, original.overlays])
      expect(filmLength(playedCut(next))).toBe(120)
      expect([a!.source, b!.source]).toEqual([source, source])
      checkLook(a!, b!)
      expect([a!.frames, b!.frames, b!.transition, b!.transitionFrames]).toEqual([left, right, transition, frames])
      expect([a!.frames * a!.speed, b!.frames * b!.speed]).toEqual([36, 36])
      expect(result.points).toMatchObject([
        { item: 'one', frame: 12, end: 12 + left },
        { item: 'two', frame: 12 + left, end: 84 },
      ])
      expect((await readdir(dir)).sort()).toEqual([reference.asset, source.asset, dip.asset])
    },
  )

  it('measures a dip through black and protects linked timings and partial selections', async () => {
    const { job } = input(dip)
    job.cut.clips[2]!.transition = 'cut'
    job.cut.clips[2]!.transitionFrames = 0
    job.cut.sounds.push({ id: 'voice', track: 'dialogue', start: ['one', 0, 'cut', 'own'], frames: 36, volume: 1, fadeIn: 0, fadeOut: 0 })
    job.cut.captions.push({ id: 'words', soundId: 'voice', text: '对白', start: ['voice', 2], frames: 17 })
    const result = await referenceCut(job, { ...request, range, style: 'rhythm' })
    expect(result.cut!.clips[2]).toMatchObject({ transition: 'fade', frames: 36, transitionFrames: 10 })
    expect(playedCut(result.cut!).sounds).toEqual(playedCut(job.cut).sounds)
    expect(playedCut(result.cut!).captions).toEqual(playedCut(job.cut).captions)
    const partial = await referenceCut(job, { ...request, style: 'both', range: { start: 13, end: 83 } })
    expect(partial.cut).toBeUndefined()
  })
})
