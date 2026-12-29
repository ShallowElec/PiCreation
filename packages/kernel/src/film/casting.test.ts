import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { card, file, shot } from '../fakeFilm'
import { applyProduction } from '../shared/applyProduction'
import { creationMedia, refOf } from '../shared/creationMedia'
import type { DirectionFact } from '../shared/directionEvidence'
import { activeCut, emptyEpisode, type Film } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { matchStyleSchema } from '../shared/matchStyle'
import { motionAt } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import { selectTakesSchema } from '../shared/selectTakes'
import { emptyCut, playedCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { localProcesses } from '../testing'
import { matchStyle } from './matchStyle'
import type { ProductionInput } from './productionInput'
import { selectTakes } from './selectTakes'

const video = (id: string, name: string): FilmSource => ({ asset: file(id, 'mp4'), name, kind: 'video', duration: 3 })
const warm = video('1', '暖光'),
  cold = video('2', '冷光'),
  dark = video('3', '黑场'),
  short = video('4', '短片')
const reference = video('5', '参考片'),
  motion = video('6', '平移')
const bed: FilmSource = { asset: file('7', 'wav'), kind: 'audio', name: '垫底', duration: 3 }
const take = { type: 'selectTakes', id: 'middle', action: 'select' } as const
const style = { type: 'matchStyle', ref: refOf(reference.asset), action: 'apply' } as const
const processes = localProcesses(() => {})
let dir = ''

function job(current = cold, alternatives = [warm, dark, short]): ProductionInput {
  const episode = emptyEpisode('episode', '一集')
  episode.story.shots = [shot('s1', { action: '揭晓谜底' })]
  const doc = {
    nodes: {
      takes: card(
        'takes',
        [...alternatives, current].map((v) => v.asset),
      ),
    },
    edges: {},
  }
  const clip = (id: string, name: string, source: FilmSource): FilmClip => ({
    id,
    name,
    source,
    frames: 10,
    inFrame: 0,
    speed: 1,
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
    volume: 1,
  })
  const cut: Cut = {
    ...emptyCut(episode.activeCut),
    fps: 10,
    width: 120,
    height: 72,
    clips: [
      clip('first', '铺垫', warm),
      { ...clip('middle', '揭晓谜底', current), shotId: 's1', follows: true },
      clip('last', '收束', warm),
    ],
    sounds: [{ id: 'music', source: bed, track: 'music', start: 0, frames: 30, inFrame: 0, volume: 0.8, fadeIn: 0, fadeOut: 0 }],
  }
  episode.cuts = [storedCut(cut)]
  const film: Film = {
    episodes: [episode],
    entities: [],
    materials: [reference, motion].map((source) => ({ id: source.name, source, tags: [], collection: '', origin: '', created: 1 })),
  }
  let n = 0
  return {
    doc,
    film,
    episode,
    cut,
    offering: NOTHING_OFFERED,
    signal: new AbortController().signal,
    dir,
    models: dir,
    local: true,
    room: async () => {},
    progress: () => {},
    newId: () => `marker-${++n}`,
    resolve: async (asset) => (existsSync(join(dir, asset)) ? join(dir, asset) : undefined),
    runtime: async () => ({ process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }),
    media: () => creationMedia(doc, film, NOTHING_OFFERED),
    put: async () => {
      throw new Error('No derivative assets expected')
    },
    deliver: async () => {
      throw new Error('No export expected')
    },
  }
}

function accept(input: ProductionInput, result: ProductionResult) {
  const { film, episode, cut, doc, offering, newId } = input
  const next = applyProduction(film, episode, cut, structuredClone(result), doc, offering, newId, 2)
  const updated = next.episodes[0]!
  return followCut(doc, updated, activeCut(updated), offering)
}

function fact(source: FilmSource, second: number, fields: Partial<DirectionFact> = {}): DirectionFact {
  return {
    ref: refOf(source.asset),
    second,
    role: 'action',
    beat: 'climax',
    size: 'medium',
    lens: '固定',
    framing: '居中',
    emotion: '激动',
    reason: '动作完整，回应前镜',
    energy: 75,
    acting: 95,
    continuity: 95,
    plot: 95,
    ...fields,
  }
}

it('rejects unknown refs and paths before the project opens any source', async () => {
  const input = job()
  input.resolve = async () => {
    throw new Error('Unexpected read')
  }
  expect(selectTakesSchema.safeParse({ ...take, refs: [warm.asset] }).success).toBe(false)
  expect(matchStyleSchema.safeParse({ ...style, ref: 'file:///outside.mp4' }).success).toBe(false)
  const absent = refOf(file('9', 'mp4'))
  await expect(selectTakes(input, { ...take, refs: [absent] })).rejects.toMatchObject({ code: 'invalid' })
  await expect(matchStyle(input, { ...style, ref: absent })).rejects.toMatchObject({ code: 'invalid' })
})

const installed = ['ffmpeg', 'ffprobe'].every((name) =>
  (process.env['PATH'] ?? '').split(delimiter).some((p) => existsSync(join(p, process.platform === 'win32' ? `${name}.exe` : name))),
)
describe.skipIf(!installed)('local casting and reference adaptation', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-casting-'))
    async function make(source: FilmSource, graph: string, audio?: string) {
      const result = await processes.run({
        name: 'fixture',
        command: 'ffmpeg',
        args: [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          graph,
          ...(audio ? ['-f', 'lavfi', '-i', audio, '-c:a', 'aac'] : []),
          ...(source.kind === 'video' ? ['-c:v', 'mpeg4'] : []),
          '-threads',
          '1',
          join(dir, source.asset),
        ],
      })
      expect(result.code, result.tail.join('\n')).toBe(0)
    }
    const canvas = 's=120x72:r=10:d=3'
    const box = 'drawbox=x=48:y=24:w=24:h=24:c=white:t=fill'
    await make(warm, `color=0x993333:${canvas},${box}`)
    await make(cold, `color=0x333399:${canvas},${box}`)
    await make(dark, `color=black:${canvas}`)
    await make(short, 'color=gray:s=120x72:r=10:d=0.3')
    await make(
      reference,
      `color=red:${canvas},drawbox=c=blue:t=fill:enable=gte(t\\,0.6),drawbox=c=green:t=fill:enable=gte(t\\,1.6),drawbox=x=18:y=24:w=24:h=24:c=white:t=fill`,
      'sine=frequency=500:sample_rate=24000:duration=3,volume=0.03:enable=not(between(t\\,0.6\\,1.6))',
    )
    await make(motion, `color=gray:${canvas}[bg];color=white:s=16x16:r=10:d=3[fg];[bg][fg]overlay=x=8+2*n:y=28`)
    await make(bed, 'sine=frequency=180:sample_rate=24000:duration=3')
  })
  afterAll(async () => {
    await processes.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('ranks the other shot-card versions by real picture and both neighbours, rejecting a misleadingly long card', async () => {
    const input = job()
    input.cut.clips[1]!.trims = { [warm.asset]: 2 }
    const result = await selectTakes(input, take)
    const reopened = accept(input, result)
    expect(reopened.clips[1]).toMatchObject({ id: 'middle', shotId: 's1', inFrame: 2, frames: 10, source: { asset: warm.asset } })
    expect(reopened.clips[1]!.follows).toBeUndefined()
    expect(playedCut(reopened).clips.map((c) => c.start)).toEqual([0, 10, 20])
    expect(input.cut.clips[1]!.source).toEqual(cold)
    expect(result.points[0]).toMatchObject({ item: 'middle', frame: 10, label: expect.stringMatching(/画质.*接前镜 100.*接后镜 100/u) })
    expect(result.points.at(-1)!.label).toContain('画质 0')
    expect(result.notices.join('')).toMatch(/余量不足|无法解码/u)
    expect(result.notices.join('')).toContain('未判断表演')
  })

  it('uses the performance and story of the played trim, not the strongest moment elsewhere in the file', async () => {
    const input = job(warm, [cold])
    const evidence = [
      fact(warm, 0.5, { item: 'middle', frame: 15, acting: 5, plot: 10, continuity: 20, reason: '没有回应' }),
      fact(cold, 0.4),
      fact(cold, 2.4, { acting: 0, reason: '取景范围之外' }),
    ]
    const result = await selectTakes(input, selectTakesSchema.parse({ ...take, evidence }))
    expect(result.points[0]!.label).toMatch(/表演 95、剧情 95、连续性 95.*动作完整/u)
    expect(result.points[0]!.label).not.toContain('取景范围之外')
    expect(accept(input, result).clips[1]!.source!.asset).toBe(cold.asset)
  })

  it('reports a better candidate without proposing any timeline change in rank mode', async () => {
    const input = job(dark, [warm])
    const result = await selectTakes(input, { ...take, action: 'rank', refs: [refOf(warm.asset)] })
    expect(result.points[0]!.label).toContain('备选')
    expect(result.cut).toBeUndefined()
  })

  it('does not replace a protected take even when the local favourite is different', async () => {
    const input = job(dark, [warm])
    input.cut.clips[1]!.protected = true
    const result = await selectTakes(input, take)
    expect(result.points[0]!.label).toContain('备选')
    expect(result.notices.join('')).toContain('保护')
    expect(result.cut).toBeUndefined()
  })

  it('places reference beats on the live story, moving the lens and shaping the existing bed without importing media', async () => {
    const input = job()
    const evidence = [
      fact(reference, 0.2, { beat: 'setup', size: 'wide', role: 'establish' }),
      fact(reference, 1, { role: 'insert', size: 'detail', lens: '推近', focus: { x: 0.25, y: 0.5 } }),
      fact(reference, 2.2, { beat: 'resolution', role: 'reaction' }),
    ]
    const result = await matchStyle(input, matchStyleSchema.parse({ ...style, evidence }))
    const next = accept(input, result)
    expect(next.clips.map((clip) => clip.frames)).toEqual([6, 10, 14])
    expect(next.clips.map((clip) => clip.source?.asset)).toEqual(input.cut.clips.map((clip) => clip.source?.asset))
    expect(next.chapters?.map((p) => [p.start, p.name])).toEqual([
      [0, '参考结构 · 铺垫'],
      [6, '参考结构 · 高潮'],
      [16, '参考结构 · 收束'],
    ])
    const close = next.clips[1]!
    expect(close.zoom).toBeGreaterThan(1)
    expect(motionAt(close, close.frames - 1).scale).toBeGreaterThan(motionAt(close, 0).scale)
    const music = next.sounds[0]!
    expect(music.source?.asset).toBe(bed.asset)
    expect(motionAt(music, 2).volume).toBeLessThan(motionAt(music, 12).volume)
    expect(next.id).toBe(input.cut.id)
    expect(input.cut.sounds[0]!.keyframes).toBeUndefined()
    expect(JSON.stringify(next)).not.toContain(reference.asset)
    expect(await readdir(dir)).not.toContain('reference.rgba')
  })

  it('studies real reference cuts and loudness without requiring visual consent or changing a locked edit', async () => {
    const input = job()
    input.cut.locked = ['picture']
    const result = await matchStyle(input, { ...style, action: 'analyze' })
    expect(result.points.map((p) => p.frame)).toEqual([0, 6, 16])
    expect(result.points[1]!.label).toMatch(/节奏推测：高潮.*dBFS/u)
    expect(result.notices.join('')).toContain('不代表实际剧情')
    expect(result.cut).toBeUndefined()
  })

  it('aligns beats within a continuous take to an early reveal instead of repeating the opening or placing it at the midpoint', async () => {
    const input = job()
    const pause = { ...input.cut.clips[0]!, name: '留白' }
    input.cut.clips.splice(2, 0, { ...pause, id: 'pause' }, { ...pause, id: 'hold' })
    const evidence = [
      fact(motion, 0.25, { beat: 'setup', size: 'wide' }),
      fact(motion, 1.25, { beat: 'climax', lens: '推近' }),
      fact(motion, 2.75, { beat: 'resolution' }),
    ]
    const result = await matchStyle(input, { ...style, ref: refOf(motion.asset), evidence })
    const reveal = result.points.find((p) => p.item === 'middle')!
    expect(reveal.label).toMatch(/高潮.*推近/u)
    expect(result.cut!.chapters).toContainEqual(expect.objectContaining({ start: reveal.frame, name: '参考结构 · 高潮' }))
    expect(result.cut!.clips.every((clip) => clip.transition === 'cut')).toBe(true)
  })

  it('transfers measured motion within the selected shot only and retains the mix when the reference has no audio', async () => {
    const input = job()
    const result = await matchStyle(input, { ...style, ref: refOf(motion.asset), range: { start: 10, end: 20 } })
    const next = result.cut!
    expect([next.clips[0], next.clips[2], next.sounds]).toEqual([input.cut.clips[0], input.cut.clips[2], input.cut.sounds])
    const clip = next.clips[1]!
    expect(motionAt(clip, 9).x).toBeGreaterThan(motionAt(clip, 0).x)
    expect(result.notices.join('')).toContain('没有音轨')
  })
})
