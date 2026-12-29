import { expect, it } from 'vitest'
import { applyProduction } from '../shared/applyProduction'
import { directionPlanSchema, parseDirectionIntent, type DirectionPlanOp } from '../shared/directionPlan'
import { emptyEpisode } from '../shared/film'
import { storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { motionAt } from '../shared/motion'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip, type SoundClip } from '../shared/timeline'
import { directionPlan } from './directionPlan'
import type { ProductionInput } from './productionInput'

const sound = (id: string, track: SoundClip['track'], start: SoundClip['start'], frames: number): SoundClip => ({
  id,
  track,
  start,
  frames,
  inFrame: 0,
  volume: 0.8,
  fadeIn: 0,
  fadeOut: 0,
  source: { name: 'Recording', kind: 'audio', asset: `${'f'.repeat(64)}.wav`, duration: 30 },
})
function input(...names: string[]): ProductionInput {
  const clips = names.map((name, i): FilmClip => {
    const id = String.fromCharCode(97 + i)
    return {
      id,
      name,
      source: { name, kind: 'image', asset: `${id.repeat(64)}.png` },
      frames: 30,
      speed: 1,
      inFrame: 0,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    }
  })
  const cut: Cut = { ...emptyCut('cut'), clips, fps: 10 }
  const episode = emptyEpisode('ep', '首集')
  episode.cuts = [storedCut(cut)]
  const external = () => {
    throw new Error('A local direction plan needs no external work')
  }
  return {
    episode,
    cut,
    doc: { nodes: {}, edges: {} },
    film: { episodes: [episode], materials: [], entities: [] },
    offering: NOTHING_OFFERED,
    signal: new AbortController().signal,
    dir: '',
    models: '',
    local: true,
    progress: () => {},
    newId: () => 'new',
    media: external,
    runtime: external,
    resolve: external,
    deliver: external,
    generate: external,
    room: external,
    put: external,
  }
}
function plan(job: ProductionInput, controls: Omit<DirectionPlanOp, 'type'>) {
  return directionPlan(job, directionPlanSchema.parse({ type: 'directionPlan', ...controls }))
}

it('reads whole instructions and actual playing shot numbers, never a keyword inside an unrecognised or negated instruction', () => {
  const { cut } = input('开场', '雕像', '时钟')
  cut.clips[1]!.excluded = true
  const { clips } = playedCut(cut)
  expect(parseDirectionIntent('只改第二镜，第一镜不能动，保留「时钟」，节奏紧一点，配乐给对白让路', clips)).toEqual({
    plan: { ids: ['c'], freeze: ['a'], keep: ['c'], pace: 'tight', audio: 'duck' },
  })
  expect(parseDirectionIntent('只剪第1到第2镜，保留第二镜，节奏放慢', clips).plan).toEqual({ ids: ['a', 'c'], keep: ['c'], pace: 'linger' })
  expect(parseDirectionIntent('第 29 帧后再揭晓', clips).plan.revealAfter).toBe(30)
  expect(parseDirectionIntent('不要交叉剪辑', clips).blocked).toBeTruthy()
  expect(parseDirectionIntent('节奏快一点，保留第三镜', clips).blocked).toContain('第 2 条')
})

it('moves the reaction ahead of the reveal group, carrying its dialogue, captions and grouped sound at their exact offsets', async () => {
  const job = input('开场', '揭晓真相', '背影', '她的反应', '尾声')
  const { cut } = job
  cut.clips[1]!.group = cut.clips[2]!.group = 'truth'
  cut.clips[4]!.protected = true
  cut.sounds = [sound('line', 'dialogue', ['b', 2, 'cut'], 20), { ...sound('hit', 'effects', 62, 4), group: 'truth' }]
  cut.captions = [{ id: 'sub', start: ['line', 1], soundId: 'line', text: '你看。', frames: 10 }]
  const result = await plan(job, {
    intent: '先给反应，再揭晓真相，第60帧前不要揭晓，第一镜别动，保留第四镜',
    range: { start: 30, end: 120 },
  })
  const next = playedCut(cutSchema.parse(result.cut))
  expect(next.clips.map(({ id }) => id)).toEqual(['a', 'd', 'b', 'c', 'e'])
  expect(next.sounds.map(({ start }) => start)).toEqual([62, 92])
  expect(next.captions[0]).toMatchObject({ start: 63, text: '你看。', frames: 10 })
  expect(result.points).toContainEqual(expect.objectContaining({ item: 'b', frame: 60, end: 90, label: expect.stringContaining('揭示') }))
  const saved = applyProduction(job.film, job.episode, cut, result, job.doc, job.offering, job.newId, 1)
  expect(saved.episodes[0]!.cuts[0]!.clips.map(({ id }) => id)).toEqual(['a', 'd', 'b', 'c', 'e'])
  expect(cut.clips.map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd', 'e'])
})

it('interleaves two explicitly labelled lines in their own timeline order regardless of the order of assignment', async () => {
  const job = input('追赶', '上车', '躲避', '过桥', '尾声')
  const op: DirectionPlanOp = {
    type: 'directionPlan',
    intent: '平行蒙太奇',
    ids: ['a', 'b', 'c', 'd'],
    roles: [
      { id: 'd', role: 'b' },
      { id: 'b', role: 'a' },
      { id: 'a', role: 'a' },
      { id: 'c', role: 'b' },
    ],
  }
  const first = await directionPlan(job, op)
  expect(first.cut?.clips.map(({ id }) => id)).toEqual(['a', 'c', 'b', 'd', 'e'])
  expect(await directionPlan(job, { ...op, roles: op.roles!.toReversed() })).toEqual(first)
})

it.each(['contrast', 'match'] as const)(
  'brings the specified %s pair together without discarding intervening footage',
  async (strategy) => {
    const job = input('圆月', '侧脸', '灯光', '车轮')
    const result = await plan(job, {
      strategy,
      roles: [
        { id: 'a', role: 'a' },
        { id: 'd', role: 'b' },
      ],
    })
    expect(result.cut?.clips.map(({ id }) => id)).toEqual(['a', 'd', 'b', 'c'])
    expect(result.cut?.clips[1]?.transition).toBe(strategy === 'match' ? 'match' : 'cut')
  },
)

it('places an editable silent cutaway over the named action without interrupting the original line or consuming the insert', async () => {
  const job = input('推门', '时钟')
  job.cut.sounds = [sound('line', 'dialogue', ['a', 0, 'cut'], 30)]
  const result = await plan(job, {
    strategy: 'cutaway',
    roles: [
      { id: 'a', role: 'action' },
      { id: 'b', role: 'insert' },
    ],
  })
  const next = cutSchema.parse(result.cut)
  expect(next.overlays?.[0]).toMatchObject({ source: job.cut.clips[1]!.source, start: 11, frames: 8, volume: 0 })
  expect(next.clips).toEqual(job.cut.clips)
  expect(playedCut(next).sounds).toEqual(playedCut(job.cut).sounds)
})

it('writes music keys only over the chosen speech and keeps the rest of the bed and manual automation intact', async () => {
  const job = input('开场', '说话', '结尾')
  const manual = { ...sound('manual', 'music', 0, 90), keyframes: [{ frame: 14, volume: 0.2 }] }
  job.cut.sounds = [sound('bed', 'music', 0, 90), sound('one', 'dialogue', 0, 18), sound('two', 'dialogue', 30, 30), manual]
  const result = await plan(job, { intent: '压低配乐', ids: ['b'] })
  const next = cutSchema.parse(result.cut)
  const bed = next.sounds[0]!
  expect([0, 10, 29, 60, 89].map((frame) => motionAt(bed, frame).volume)).toEqual(Array(5).fill(0.8))
  expect(motionAt(bed, 45).volume).toBeLessThan(0.8)
  expect(next.sounds.at(-1)).toEqual(manual)
})

it('does not duck the selected shot for an unselected voice ending immediately before it', async () => {
  const job = input('说话', '停顿')
  job.cut.sounds = [sound('line', 'dialogue', 0, 30), sound('score', 'music', 0, 60)]
  const result = await plan(job, { ids: ['b'], audio: 'duck' })
  expect(result.cut).toBeUndefined()
  expect(result.notices.join('')).toContain('范围内没有')
})

it('declines a reorder that would move a protected neighbour, split a disjoint group or move a locked dialogue track', async () => {
  const job = input('揭晓真相', '空镜', '她的反应')
  job.cut.clips[2]!.protected = true
  expect((await plan(job, { strategy: 'reaction' })).cut).toBeUndefined()
  delete job.cut.clips[2]!.protected
  job.cut.clips[0]!.group = job.cut.clips[2]!.group = 'pair'
  expect((await plan(job, { strategy: 'reaction' })).notices.join('')).toContain('编组')
  for (const c of job.cut.clips) delete c.group
  job.cut.sounds = [sound('line', 'dialogue', ['a', 3, 'cut'], 20)]
  job.cut.locked = ['dialogue']
  expect((await plan(job, { strategy: 'reaction' })).notices.join('')).toContain('锁定')
})

it('delays an early reveal without inserting it into the middle of a required match', async () => {
  const job = input('真相', '日落', '车轮')
  const result = await plan(job, {
    strategy: 'match',
    revealAfter: 30,
    roles: [
      { id: 'a', role: 'reveal' },
      { id: 'b', role: 'a' },
      { id: 'c', role: 'b' },
    ],
  })
  expect(result.cut?.clips.map(({ id }) => id)).toEqual(['b', 'c', 'a'])
  expect(result.points).toContainEqual(expect.objectContaining({ item: 'a', frame: 60 }))
})

it('checks grouped layers at both ends of a move, even when the requested pictures fit inside the range', async () => {
  const job = input('揭晓真相', '她的反应', '尾声')
  job.cut.clips[0]!.group = 'sync'
  job.cut.sounds = [{ ...sound('bell', 'effects', 40, 3), group: 'sync' }]
  const result = await plan(job, { strategy: 'reaction', range: { start: 0, end: 60 } })
  expect(result.cut).toBeUndefined()
  expect(result.notices.join('')).toContain('范围')
})

it.each([
  ['tight', -1],
  ['linger', 1],
] as const)('adjusts %s timing only in the chosen tail without trimming a retained shot', async (pace, sign) => {
  const job = input('开场', '经过', '收尾')
  const result = await plan(job, { ids: ['b', 'c'], keep: ['b'], pace })
  expect(result.cut?.clips.slice(0, 2)).toEqual(job.cut.clips.slice(0, 2))
  expect(Math.sign(result.cut!.clips[2]!.frames - 30)).toBe(sign)
})

it('excludes a forbidden shot from playback but leaves its source and trim available for a later edit', async () => {
  const job = input('门口', '揭晓身份', '尾声')
  const result = await plan(job, { intent: '第二镜不能出现' })
  const next = cutSchema.parse(result.cut)
  expect(playedCut(next).clips.map(({ id }) => id)).toEqual(['a', 'c'])
  expect(next.clips[1]).toEqual({ ...job.cut.clips[1], excluded: true })
})

it.each<[Omit<DirectionPlanOp, 'type'>, string]>([
  [{ intent: '节奏紧凑，偷偷换一个结局' }, '识别'],
  [{ intent: '节奏紧凑', pace: 'linger' }, '矛盾'],
  [{ strategy: 'parallel', pace: 'tight' }, '两线'],
  [{ strategy: 'reaction', freeze: ['a'] }, '不能动'],
  [{ keep: ['a'], forbid: ['a'] }, '保留'],
  [{ revealAfter: 100 }, '揭示'],
  [{ ids: ['a'], forbid: ['a'] }, '范围'],
])('refuses the whole edit when %o conflicts with a constraint or has no usable match', async (controls, reason) => {
  const result = await plan(input('揭晓真相', '她的反应', '后记'), controls)
  expect(result.cut).toBeUndefined()
  expect(result.notices.join('')).toContain(reason)
})

it('does not reveal early through linked speech or leave unsynchronised dialogue behind when its picture moves', async () => {
  const job = input('门口', '揭晓真相', '她的反应')
  job.cut.sounds = [sound('speech', 'dialogue', ['b', -3, 'cut'], 12)]
  const moved = await plan(job, { strategy: 'reaction', revealAfter: 60 })
  expect(moved.cut).toBeUndefined()
  expect(moved.notices.join('')).toContain('对白')
  job.cut.sync = []
  job.cut.sounds = [sound('speech', 'dialogue', 40, 15)]
  expect((await plan(job, { strategy: 'reaction' })).cut).toBeUndefined()
  expect((await plan(job, { forbid: ['b'] })).cut).toBeUndefined()
})

it('rejects stale, excluded and partially selected pictures instead of falling back to all footage', async () => {
  const job = input('开场', '删节', '收尾')
  job.cut.clips[1]!.excluded = true
  for (const id of ['missing', 'b', 'a']) {
    await expect(plan(job, { ids: [id], range: { start: 1, end: 60 }, pace: 'tight' })).rejects.toThrow('重新选择')
  }
})
