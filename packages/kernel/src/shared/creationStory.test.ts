import { describe, expect, it } from 'vitest'
import { applyCreation } from './applyCreation'
import type { CreateOf, MediaEntry } from './filmCreation'
import { storyCut } from './creationStory'
import { emptyEpisode } from './film'
import { storedCut } from './followCut'
import { cutSchema, emptyCut, endOf, filmLength, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from './timeline'

const video = (key: string): FilmSource => ({ asset: `${key.repeat(64)}.mp4`, kind: 'video', duration: 30, name: '取景' })
const picture = (id: string, frames = 30): FilmClip => ({
  id,
  frames,
  shotId: id,
  name: '',
  source: video(id),
  inFrame: 3,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
})
const sound = (id: string, start: SoundClip['start'], frames: number): SoundClip => ({
  id,
  start,
  frames,
  source: { asset: `${'f'.repeat(64)}.wav`, kind: 'audio', name: '旁白', duration: 90 },
  inFrame: 2,
  track: 'dialogue',
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
})
const scene = (...clips: FilmClip[]): Cut => ({ ...emptyCut('cut-1'), fps: 10, clips })
const episode = (cut: Cut, ...actions: string[]) => ({
  ...emptyEpisode('episode', '第一集'),
  cuts: [storedCut(cut)],
  story: {
    title: '灯塔',
    script: '',
    shots: actions.map((action, i) => ({
      id: cut.clips[i]!.id,
      number: String(i),
      action,
      scene: '',
      sound: '',
      people: '',
      source: '',
      references: '',
      imageIds: [],
      duration: '',
    })),
  },
})
function ids() {
  let n = 0
  return () => `new-${++n}`
}
const trailer = { type: 'trailer', frames: 45, name: '预告片' } satisfies CreateOf<'trailer'>
const play = (cut: Cut | undefined) => playedCut(cutSchema.parse(cut))

describe('a trailer is a separate editable cut', () => {
  it.each([
    { lead: -10, trail: -10, frames: 10 },
    { lead: -10, trail: 0, frames: 20 },
    { lead: 0, trail: -10, frames: 20 },
  ])('keeps the full spoken line when its caption is shortened by $lead and $trail', ({ lead, trail, frames }) => {
    const cut = scene(picture('a'))
    cut.sounds = [{ ...sound('voice', 0, 30), transcript: '门后是谁？' }]
    cut.captions = [{ id: 'cue', soundId: 'voice', start: ['voice', 0], frames: 30, lead, trail, text: '门后是谁？' }]
    const original = episode(cut, '寻找灯塔')
    const op = { ...trailer, spoilerFrom: 30, frames, picks: ['a'] }
    expect(() => storyCut(cut, original, [], op, ids())).toThrow('完整保留对白')
    const result = storyCut(cut, original, [], { ...op, frames: 30 }, ids())
    expect(play(result.cut).sounds[0]).toMatchObject({ start: 0, frames: 30 })
  })

  it('starts with danger, builds the motive and leaves a question open without showing a reveal or the final fifth', () => {
    const cut = scene(picture('a'), picture('b'), picture('c'), picture('d'), { ...picture('e'), protected: true })
    cut.locked = ['picture']
    cut.sounds = [sound('voice', ['d', 8, 'cut'], 10), { ...sound('bed', 0, 220), track: 'music' }]
    cut.captions = [{ id: 'cue', soundId: 'voice', start: ['voice', 0], frames: 10, text: '门后是谁？' }]
    const original = episode(cut, '寻找灯塔', '真相大白', '突然爆炸', '走到门前', '危机！')
    const { cut: next, points } = storyCut(cut, original, [], trailer, ids())
    const played = play(next)
    expect(played.clips.map((c) => c.id)).toEqual(['c', 'a', 'd'])
    expect(filmLength(played)).toBe(trailer.frames)
    expect(points.map((p) => p.frame)).toEqual([60, 0, expect.any(Number)])
    expect(points[2]!.end).toBeLessThanOrEqual(120)
    const line = played.sounds.find((s) => s.track === 'dialogue')!
    expect(played.captions).toMatchObject([{ text: '门后是谁？', frames: 10, start: line.start, soundId: line.id }])
    const saved = applyCreation(original, cut, next!)
    expect(saved.cuts[0]).toEqual(original.cuts[0])
    expect(saved.cuts[1]).toMatchObject({ name: trailer.name, id: 'new-1', locked: ['picture'] })
    expect(original.cuts).toEqual([storedCut(cut)])
    expect(cut.clips[4]?.protected).toBe(true)
  })

  it('honors only the ordered picks, exact in/out and explicit spoiler boundary, without padding the missing time', () => {
    const cut = scene(picture('a'), picture('b'), picture('c'))
    const original = episode(cut, '风起', '谜底揭晓', '离开')
    const op = { ...trailer, picks: ['b', 'a'], avoid: ['c'], range: { start: 5, end: 60 }, spoilerFrom: 45 }
    const result = storyCut(cut, original, [], op, ids())
    expect(play(result.cut).clips.map((c) => [c.id, c.frames, c.inFrame])).toEqual([
      ['b', 15, 3],
      ['a', 25, 8],
    ])
    expect(result.points).toMatchObject([
      { item: 'b', frame: 30, end: 45 },
      { item: 'a', frame: 5, end: 30 },
    ])
    expect(() => storyCut(cut, original, [], { ...op, avoid: ['b'] }, ids())).toThrow('避开')
    expect(() => storyCut(cut, original, [], { ...op, picks: ['missing'] }, ids())).toThrow('不可用')
    expect(() => storyCut(cut, original, [], op, () => cut.id)).toThrow('已存在')
    cut.clips[1]!.protected = true
    expect(() => storyCut(cut, original, [], op, ids())).toThrow('不可用')
  })
})

const media: MediaEntry[] = [
  { ref: 'lighthouse', source: { ...video('d'), name: '灯塔远景' }, description: '海岸灯塔', uses: [] },
  {
    ref: 'deer',
    source: video('e'),
    description: '',
    uses: [{ episodeId: 'other', cutId: 'alt', item: 'scene', frame: 600, second: 8, text: '小鹿在森林里' }],
  },
  { ref: 'still', source: { asset: `${'c'.repeat(64)}.png`, kind: 'image', name: '码头' }, description: '渡船', uses: [] },
  { ref: 'sound', source: sound('voice', 0, 10).source!, description: '海岸灯塔', uses: [] },
]

describe('B-roll', () => {
  it('matches action and timed dialogue, keeps the cited frame visible, and explains missing coverage', () => {
    const cut = scene(picture('a'), picture('b'), picture('c'))
    cut.captions = [{ id: 'line', text: '小鹿在森林里', start: 35, frames: 12 }]
    const { shotId: _shot, ...layer } = picture('f', 5)
    cut.overlays = [{ ...layer, id: 'other', source: video('f'), start: 0, lane: 3 }]
    const result = storyCut(cut, episode(cut, '海岸灯塔', '林间', '无边雪原'), media, { type: 'broll' }, ids())
    const played = play(result.cut)
    const inserted = played.overlays!.filter((o) => o.id !== 'other')
    expect(inserted.map((o) => [o.source.asset, o.volume])).toEqual([
      [video('d').asset, 0],
      [video('e').asset, 0],
    ])
    expect(inserted[0]!.start).toBeGreaterThanOrEqual(5)
    expect(inserted[1]!.start).toBeLessThan(47)
    expect(inserted[1]!.inFrame).toBeLessThanOrEqual(80)
    expect(inserted[1]!.inFrame + inserted[1]!.frames).toBeGreaterThan(80)
    expect(result.points).toMatchObject([
      { label: expect.stringContaining('海岸灯塔') },
      { label: expect.stringContaining('小鹿') },
      { frame: 60, label: expect.stringContaining('未补') },
    ])
    expect(played.clips).toEqual(playedCut(cut).clips)
    expect(played.captions).toEqual(playedCut(cut).captions)
  })

  it('can cover a voice-only cut from a transcript without inserting irrelevant footage on a miss', () => {
    const cut = scene()
    cut.sounds = [{ ...sound('narrator', 0, 60), transcript: '渡船' }]
    const next = play(storyCut(cut, episode(cut), media, { type: 'broll' }, ids()).cut)
    expect(next.overlays).toMatchObject([{ source: { kind: 'image', name: '码头' }, volume: 0 }])
    expect(next.sounds).toEqual(playedCut(cut).sounds)
    expect(storyCut(cut, episode(cut), media, { type: 'broll', query: '极地冰川' }, ids()).cut).toBeUndefined()
  })

  it('places exact silent source windows and refuses stale media, overruns, overlaps, locks and protected pictures', () => {
    const cut = scene(picture('a'), { ...picture('b'), protected: true })
    cut.sounds = [sound('voice', 0, 80)]
    const place = { ref: 'deer', inFrame: 4, start: 20, frames: 10 }
    const insert = (...placements: (typeof place)[]) => storyCut(cut, episode(cut), media, { type: 'broll', placements }, ids()).cut!
    const next = insert(place, { ...place, start: 60 })
    expect(play(next).overlays).toMatchObject([
      { start: 20, frames: 10, inFrame: 4, volume: 0 },
      { start: 60, frames: 10, inFrame: 4, volume: 0 },
    ])
    expect(next.sounds).toEqual(cut.sounds)
    expect(() => insert(place, { ...place, start: 19 })).toThrow('重叠')
    expect(() => insert({ ...place, ref: 'still' })).toThrow('图片')
    expect(() => insert({ ...place, ref: 'sound' })).toThrow('图片或视频')
    expect(() => insert({ ...place, ref: 'unknown' })).toThrow('本项目')
    expect(() => insert({ ...place, inFrame: 299 })).toThrow('素材')
    expect(() => insert({ ...place, start: 21 })).toThrow('保护')
    expect(() => insert({ ...place, start: 71 })).toThrow('范围')
    cut.overlays = next.overlays
    expect(() => insert(place)).toThrow('重叠')
    cut.locked = ['picture']
    expect(() => insert(place)).toThrow('锁定')
  })
})

const pace = (cut: Cut, optimize = true, idsToEdit?: string[]) =>
  storyCut(cut, episode(cut), [], { type: 'pacing', optimize, ids: idsToEdit }, ids())

describe('pacing', () => {
  it('reports timecoded risks without editing and preserves linked dialogue and the independent tail when tightening', () => {
    const cut = scene(picture('a', 100), { ...picture('a', 20), id: 'repeat' }, picture('b', 3), picture('c', 3))
    cut.sounds = [sound('voice', ['a', 65, 'cut'], 15), { ...sound('music', 0, 150), track: 'music' }]
    cut.captions = [{ id: 'line', start: ['voice', 0], soundId: 'voice', frames: 15, text: '马上就到' }]
    const report = pace(cut, false)
    expect(report.cut).toBeUndefined()
    expect(report.points).toMatchObject([
      { item: 'a', frame: 0, label: expect.stringContaining('拖沓') },
      { item: 'repeat', frame: 100, label: expect.stringContaining('重复') },
      { frame: 120, label: expect.stringContaining('过载') },
      { frame: 123, label: expect.stringContaining('过载') },
    ])
    const next = play(pace(cut).cut)
    expect(next.clips.map((c) => c.id)).toEqual(['a', 'b', 'c'])
    expect(next.clips[0]!.frames).toBeGreaterThanOrEqual(80)
    expect(next.clips[0]!.frames).toBeLessThan(100)
    expect(next.captions).toEqual(playedCut(cut).captions)
    expect(next.sounds.find((s) => s.id === 'voice')).toEqual(playedCut(cut).sounds[0])
    expect(filmLength(next) - endOf(next.clips.at(-1)!)).toBe(24)
    expect(pace(cut, false, ['repeat']).points.map((p) => p.item)).toEqual(['repeat'])
  })

  it.each([
    { retime: { reverse: true } },
    { retime: { curve: [{ frame: 0, speed: 1.5 }] } },
    { effects: [{ type: 'flipX' }] },
    { blend: 'screen' },
  ] satisfies Partial<FilmClip>[])('keeps a second use of the same source with different playback or effects: %j', (change) => {
    const first = picture('a')
    const cut = scene(first, { ...first, ...change, id: 'second' })
    expect(pace(cut).cut).toBeUndefined()
  })

  it('does not discard a different treatment applied by an adjustment layer', () => {
    const first = picture('a')
    const cut = scene(first, { ...first, id: 'second' })
    cut.adjustments = [{ id: 'grade', name: '翻转', start: 0, frames: 30, effects: [{ type: 'flipX' }] }]
    expect(pace(cut).cut).toBeUndefined()
  })

  it('carries markers and crossing chapters through tightening and successive short shot extensions', () => {
    const cut = scene(picture('a', 2), picture('b', 10), { ...picture('b', 10), id: 'repeat' }, picture('c', 3), picture('d'))
    cut.chapters = [
      { id: 'beat', name: '转场', kind: 'marker', start: 2, frames: 1 },
      { id: 'scene', name: '归途', kind: 'chapter', start: 2, frames: 25 },
      { id: 'end', name: '到达', kind: 'marker', start: 25, frames: 1 },
    ]
    const next = play(pace(cut).cut)
    expect(next.chapters).toMatchObject([
      { id: 'beat', start: 10, frames: 1 },
      { id: 'scene', start: 10, frames: 22 },
      { id: 'end', start: 30, frames: 1 },
    ])
  })

  it('allows more reading time only in the free interval before the next line, never lengthening speech', () => {
    const cut = scene(picture('a'))
    cut.sounds = [sound('voice', 0, 25)]
    cut.captions = [
      { id: 'dense', text: '今晚的最后一班渡船就要起航了', start: ['voice', 1], soundId: 'voice', frames: 4 },
      { id: 'next', text: '走吧', start: ['voice', 10], soundId: 'voice', frames: 10 },
    ]
    const next = play(pace(cut).cut)
    expect(next.captions.map((c) => [c.start, c.frames])).toEqual([
      [1, 9],
      [10, 10],
    ])
    expect(next.sounds).toEqual(playedCut(cut).sounds)
    cut.locked = ['captions']
    expect(pace(cut).cut).toBeUndefined()
  })

  it('does not ripple a protected shot or locked words, and uses only real frames for a short visual beat', () => {
    const cut = scene(picture('a', 100), { ...picture('b'), protected: true }, { ...picture('c', 2), inFrame: 295 })
    expect(pace(cut, true, ['a']).cut).toBeUndefined()
    expect(play(pace(cut).cut).clips.map((c) => c.frames)).toEqual([100, 30, 5])
    delete cut.clips[1]!.protected
    cut.captions = [{ id: 'locked', text: '停', start: 102, frames: 5 }]
    cut.locked = ['captions']
    expect(pace(cut, true, ['a']).cut).toBeUndefined()
    cut.locked = ['picture']
    expect(() => pace(cut)).toThrow('锁定')
  })
})
