import { expect, it } from 'vitest'
import { applyProduction } from '../shared/applyProduction'
import { creationMedia, refOf } from '../shared/creationMedia'
import { directorSchema, type DirectorOp } from '../shared/director'
import { emptyEpisode } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { motionAt } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import { emptyShot } from '../shared/shotTable'
import { cutSchema, emptyCut, framesLeft, pictureLength, playedCut, type Cut, type FilmClip, type SoundClip } from '../shared/timeline'
import { director } from './director'
import type { ProductionInput } from './productionInput'

const image = (id: string) => ({ asset: `${id.repeat(64)}.png`, name: 'Still', kind: 'image' as const })
const picture = (id: string): FilmClip => ({
  id,
  shotId: `shot-${id}`,
  name: 'Shot',
  source: image(id),
  frames: 30,
  fit: 'cover',
  inFrame: 0,
  speed: 1,
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
})
const bed = (frames: number): SoundClip => ({
  id: 'bed',
  source: { kind: 'audio', asset: 'd'.repeat(64) + '.wav', duration: 60, name: 'Bed' },
  start: 0,
  inFrame: 6,
  frames,
  track: 'music',
  volume: 0.7,
  fadeIn: 5,
  fadeOut: 8,
  master: { gain: 0.85, denoise: false, enhance: false, duck: [{ frame: 12, volume: 0.6 }] },
})
const direct = { type: 'director', action: 'direct', style: 'balanced', camera: true, timing: true, music: true } satisfies DirectorOp
const analyze = { type: 'director', action: 'analyze' } satisfies DirectorOp

function job(...ids: string[]): ProductionInput {
  const cut: Cut = { ...emptyCut('cut-1'), clips: ids.map(picture), fps: 10 }
  const episode = emptyEpisode('episode', '首集')
  episode.cuts = [storedCut(cut)]
  episode.story.shots = ids.map((id, i) => ({ ...emptyShot(String(i + 1)), id: `shot-${id}`, imageIds: [] }))
  let serial = 0
  const unexpected = () => {
    throw new Error('No external work expected')
  }
  return {
    cut,
    episode,
    film: { episodes: [episode], entities: [], materials: [] },
    doc: { nodes: {}, edges: {} },
    offering: NOTHING_OFFERED,
    signal: new AbortController().signal,
    dir: '',
    models: '',
    local: true,
    newId: () => `new-${++serial}`,
    media: unexpected,
    resolve: unexpected,
    runtime: unexpected,
    deliver: unexpected,
    put: unexpected,
    room: unexpected,
    progress: () => {},
  }
}

function apply(input: ProductionInput, result: ProductionResult) {
  return applyProduction(input.film, input.episode, input.cut, result, input.doc, input.offering, input.newId, 1).episodes[0]!
}

it('distinguishes script-only and omitted beats from actual coverage and marks only the requested reviews in cut order', async () => {
  const input = job('a', 'b', 'c', 'd')
  const { episode, cut } = input
  episode.story.script = '清晨。\n林夏：快跑！\n钟叔：再见。\n最后一刻，爆炸。'
  const [first, second, third, fourth] = episode.story.shots
  Object.assign(first!, { action: '开场', scene: '海边', people: '林夏', size: '全景' })
  Object.assign(second!, { action: '追逐', scene: '海边' })
  Object.assign(third!, { action: '两人和解', scene: '码头' })
  Object.assign(fourth!, { action: '眺望', scene: '海边' })
  const [a, b, c, d] = cut.clips
  cut.clips = [a!, { ...b!, excluded: true }, d!, c!]
  cut.captions = [{ id: 'cue', start: 32, frames: 18, text: '林夏（紧张）：快跑！' }]
  const result = await director(input, analyze)
  expect(result.cut).toBeUndefined()
  expect(result.findings).toBeUndefined()
  expect(result.points.filter((point) => point.end).map((p) => [p.item, p.frame])).toEqual([
    ['a', 0],
    ['d', 30],
    ['c', 60],
  ])
  expect(result.points.find((p) => p.item === 'd' && p.end)?.label).toContain('林夏对白 · 紧张')
  const text = result.notices.join('\n')
  expect(text).toContain('冲突缺口 · 线索在未入剪辑的分镜')
  expect(text).toContain('高潮缺口 · 剧本有线索')
  expect(text).toContain('收束 · 第 60 帧')
  expect(text).toContain('钟叔')
  expect(text).not.toContain('快跑！')
  const marked = apply(input, await director(input, { ...analyze, review: true }))
  expect(marked.reviews.find((r) => r.finding?.code === 'story')).toMatchObject({
    time: 3,
    text: expect.stringMatching(/冲突缺口[\s\S]*高潮缺口/u),
  })
  expect(episode.reviews).toEqual([])
})

it('reports a displaced climax rather than crediting four out-of-order tags as a complete arc', async () => {
  const input = job('a', 'b', 'c', 'd')
  const beats = ['setup', 'conflict', 'climax', 'resolution'] as const
  const cues = beats.map((beat, i) => ({ id: input.cut.clips[i]!.id, beat }))
  const full = await director(input, { ...analyze, cues, review: true })
  expect(full.notices.join('')).toContain('高潮 · 第 60 帧')
  expect(full.findings).toBeUndefined()
  input.cut.clips.splice(1, 0, ...input.cut.clips.splice(2, 1))
  const displaced = await director(input, { ...analyze, cues, review: true })
  expect(displaced.findings).toContainEqual(expect.objectContaining({ item: 'c', frame: 30, text: expect.stringContaining('倒叙') }))
})

it('trades duration inside an anchored scene and shapes editable music without moving protected, linked or locked material', async () => {
  const input = job('a', 'b', 'c', 'd', 'e')
  const { cut } = input
  cut.clips[2]!.protected = true
  cut.clips[3]!.source = { name: 'Voice', asset: 'd'.repeat(64) + '.mp4', kind: 'video', duration: 4 }
  cut.clips[4]!.keyframes = [{ frame: 15, scale: 1.25 }]
  cut.sounds = [
    bed(150),
    { ...bed(150), id: 'scored', keyframes: [{ frame: 12, volume: 0.3 }] },
    { id: 'line', track: 'dialogue', start: ['d', 0, 'cut', 'own'], frames: 30, cutEnd: true, volume: 1, fadeIn: 0, fadeOut: 0 },
  ]
  cut.captions = [{ id: 'sub', soundId: 'line', start: ['line', 2], frames: 25, text: '只剩十分钟' }]
  cut.locked = ['dialogue', 'captions']
  const before = playedCut(cut)
  const result = await director(input, {
    ...direct,
    cues: [
      { id: 'a', emotion: '平静', role: 'establish' },
      { id: 'b', emotion: '愤怒', role: 'action' },
    ],
  })
  const next = cutSchema.parse(result.cut)
  expect(next.clips[0]!.frames).toBeGreaterThan(30)
  expect(next.clips[1]!.frames).toBeLessThan(30)
  expect(pictureLength(next)).toBe(150)
  expect(playedCut(next).clips[2]).toEqual(before.clips[2])
  expect(playedCut(next).sounds.slice(1)).toEqual(before.sounds.slice(1))
  expect(playedCut(next).captions).toEqual(before.captions)
  expect(next.clips[4]).toEqual(cut.clips[4])
  const music = next.sounds[0]!
  expect(music).toMatchObject(bed(150))
  expect(motionAt(music, 15).volume).toBeLessThan(motionAt(music, 52).volume)
  expect(motionAt(music, 60).volume).toBe(music.volume)
  expect(apply(input, result).cuts[0]!.sounds[0]!.keyframes).toEqual(music.keyframes)
  expect(cut.sounds[0]!.keyframes).toBeUndefined()
})

it('uses matched visual observations for a reaction, keeps explicit focus and energy overrides, and rejects stale source evidence', async () => {
  const input = job('a', 'b')
  const fact = {
    item: 'b',
    ref: refOf(image('b').asset),
    frame: 35,
    beat: 'climax',
    role: 'reaction',
    size: 'close',
    emotion: '震惊',
    lens: '近景',
    framing: '右侧主体',
    energy: 96,
    plot: 90,
    acting: 86,
    continuity: 91,
    reason: '回头才看清来人',
  }
  const op = directorSchema.parse({
    ...direct,
    evidence: [fact],
    cues: [
      { id: 'a', role: 'action', size: 'wide' },
      { id: 'b', intensity: 0.1, focus: { x: 0.85, y: 0.5 } },
    ],
  })
  const result = await director(input, op)
  expect(result.points[1]!.label).toContain('震惊 10% · 动作接反应')
  const [wide, close] = result.cut!.clips
  expect(motionAt(wide!, 0).scale).toBeGreaterThan(motionAt(wide!, wide!.frames - 1).scale)
  expect(motionAt(close!, close!.frames - 1).scale).toBeGreaterThan(motionAt(close!, 0).scale)
  expect(motionAt(close!, close!.frames - 1).x).toBeLessThan(0)
  input.cut.clips[1]!.source = image('c')
  await expect(director(input, op)).rejects.toThrow('重新观察')
})

it('places a project cutaway silently inside the chosen shot and never covers an existing overlay or protected shot', async () => {
  const input = job('a', 'b')
  const source = image('c')
  input.film.materials.push({ id: 'detail', collection: '', origin: '', tags: [], source, created: 1 })
  input.media = () => creationMedia(input.doc, input.film, input.offering)
  input.resolve = async (asset) => (asset === source.asset ? 'available' : undefined)
  const op = directorSchema.parse({ ...direct, timing: false, cues: [{ id: 'b', insert: { ref: refOf(source.asset), frames: 8 } }] })
  const result = await director(input, op)
  expect(result.cut!.overlays).toMatchObject([{ source, start: 41, frames: 8, volume: 0 }])
  expect(input.cut.overlays).toBeUndefined()
  await expect(director({ ...input, cut: result.cut! }, op)).rejects.toThrow('重叠')
  input.cut.clips[1]!.protected = true
  await expect(director(input, op)).rejects.toThrow('保护')
})

it('saves named editorial alternatives from one source without exceeding available video or replacing the open version', async () => {
  const input = job('a', 'b', 'c')
  const { cut } = input
  cut.clips[0]!.source = { name: 'Limited', kind: 'video', duration: 3.1, asset: 'a'.repeat(64) + '.mp4' }
  cut.clips[2]!.protected = true
  cut.memory = [{ key: '角色', value: '告别时不回头' }]
  input.episode.cuts = [storedCut(cut)]
  const op = directorSchema.parse({
    type: 'director',
    action: 'alternatives',
    camera: true,
    timing: true,
    music: true,
    variants: [
      { name: '留白', style: 'lyrical', note: '等到海浪退去' },
      { name: '追赶', style: 'kinetic' },
    ],
  })
  const result = await director(input, op)
  expect(result.cut).toBeUndefined()
  const saved = apply(input, result)
  expect(saved.activeCut).toBe(input.episode.activeCut)
  expect(saved.cuts[0]).toEqual(storedCut(cut))
  expect(saved.cuts.slice(1).map((c) => c.name)).toEqual(['留白', '追赶'])
  const versions = saved.cuts.slice(1).map((version) => followCut(input.doc, saved, version, input.offering))
  expect(versions[0]!.direction).toContain('等到海浪退去')
  expect(versions[0]!.clips).not.toEqual(versions[1]!.clips)
  for (const version of versions) {
    expect(playedCut(version).clips[2]).toEqual(playedCut(cut).clips[2])
    expect(version.clips[0]!.frames).toBeLessThanOrEqual(framesLeft(version.clips[0]!, cut.fps))
    expect(version.memory).toEqual(cut.memory)
  }
  await expect(director({ ...input, episode: saved }, op)).rejects.toThrow('已有剪辑')
  cut.locked = ['picture', 'music']
  await expect(director(input, op)).rejects.toThrow('锁定')
})

it('recalls the exact saved episode and version, previews conflicting memory, and imports only selected keys with explicit replacement', async () => {
  const input = job('a')
  const records = [
    { key: '人物', value: '从不看镜头' },
    { key: '色调', value: '冷蓝' },
  ]
  const original = apply(input, await director(input, { type: 'director', action: 'remember', entries: records }))
  const second = job('b')
  second.episode.id = 'sequel'
  second.cut.memory = [{ key: '人物', value: '直视镜头' }]
  second.film.episodes.push(original)
  const target = { episodeId: original.id, cutId: original.activeCut }
  const recall = await director(second, { type: 'director', action: 'recall', ...target })
  expect(recall.cut).toBeUndefined()
  expect(recall.notices.join('')).toContain('色调：冷蓝')
  const inherit = { type: 'director', action: 'inherit', ...target, keys: ['人物'] } satisfies DirectorOp
  await expect(director(second, inherit)).rejects.toThrow('明确是否替换')
  const preview = await director(second, { ...inherit, replace: true })
  expect(preview.notices.join('')).toContain('直视镜头 → 从不看镜头')
  expect(preview.cut!.memory).toEqual([records[0]])
  const forgot = await director({ ...second, cut: preview.cut! }, { type: 'director', action: 'forget', key: '人物' })
  expect(forgot.cut!.memory).toEqual([])
  expect(original.cuts[0]!.memory).toEqual(records)
  expect(second.cut.memory[0]!.value).toBe('直视镜头')
})
