import { describe, expect, it } from 'vitest'
import { auditStory } from './auditProgram'
import { editCut } from './editCut'
import { emptyEpisode, readFilm, type Entity, type Episode } from './film'
import { addFindings, localFindings, localRepair, repairPlan, timelineFindings } from './filmReview'
import type { Finding } from './finish'
import { reviewFrame } from './reviews'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip, type FilmSource } from './timeline'

const video = (id: string): FilmSource => ({ asset: `${id.repeat(64)}.mp4`, name: id, kind: 'video', duration: 2 })
const clip = (id: string, patch: Partial<FilmClip> = {}): FilmClip => ({
  id,
  name: id,
  source: video(id),
  frames: 24,
  inFrame: 0,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  ...patch,
})
const first = clip('a', { shotId: 'one' })
const next = clip('b', { shotId: 'two' })
const cut: Cut = { ...emptyCut('cut-1'), clips: [first, next] }
const shot = (id: string) => ({
  id,
  number: id,
  action: '',
  sound: '',
  source: '',
  duration: '',
  scene: '码头',
  people: '',
  references: '',
  imageIds: [],
})
const episode: Episode = {
  ...emptyEpisode('episode-1', '首集'),
  story: { title: '', script: '', shots: [shot('one'), shot('two')] },
}
const range = { start: 0, end: 48 }
const noted = (cut: Cut, findings: Finding[], before = episode) => {
  let id = before.reviews.length
  return addFindings(before, cut, findings, () => `r${++id}`, 10)
}
const ids = (ep: Episode) => ep.reviews.map((r) => r.id)
const color: Finding = { code: 'colour', item: 'b', reference: 'a', frame: 30, text: '偏黄' }

describe('film review', () => {
  it.each<[Partial<FilmClip>, Partial<Cut>, boolean]>([
    [{}, {}, true],
    [{ volume: 0 }, {}, false],
    [{ master: { gain: 0, denoise: false, enhance: false } }, {}, false],
    [{}, { muted: ['dialogue'] }, false],
    [{}, { solo: ['music'] }, false],
    [{ keyframes: [{ frame: 0, volume: 0 }] }, {}, false],
    [{ volume: 0, keyframes: [{ frame: 0, volume: 1 }] }, {}, true],
    [{ retime: { freeze: true } }, {}, false],
  ])('counts video as possible dialogue only when audible: %j %j', (patch, mix, heard) => {
    const story = { ...episode.story, shots: [{ ...shot('one'), action: '回头', sound: '南川：站稳。' }] }
    const findings: Finding[] = []
    auditStory({ ...episode, story }, playedCut({ ...cut, ...mix, clips: [{ ...first, ...patch }] }), { start: 0, end: 24 }, findings, [])
    expect(findings.some(({ text }) => text.includes('请核对配音'))).toBe(!heard)
  })

  it.each([
    { early: '你好', late: '世界', mismatch: false },
    { early: '世界', late: '你好', mismatch: true },
  ])('checks split dialogue in playback order: $early before $late', ({ early, late, mismatch }) => {
    const story = { ...episode.story, shots: [{ ...shot('one'), action: '回头', sound: '南川：你好世界' }] }
    const captions = [
      { id: 'second', start: 24, frames: 24, text: late },
      { id: 'first', start: 0, frames: 24, text: early },
    ]
    const findings: Finding[] = []
    auditStory({ ...episode, story }, playedCut({ ...cut, clips: [{ ...first, frames: 48 }], captions }), range, findings, [])
    expect(findings.some(({ text }) => text.includes('漏句'))).toBe(mismatch)
  })

  it.each([100, 12])('measures the reading speed of one continued caption across a split at frame one (%i frames)', (frames) => {
    const picture = { ...first, frames, source: { ...video('a'), duration: 5 } }
    const value = editCut({ ...cut, clips: [picture] }, { type: 'detachAudio', clip: 'a', nextId: 'dialogue' })
    value.captions = [{ id: 'line', start: ['dialogue', 0], soundId: 'dialogue', frames, text: '风从远方吹向海边' }]
    const split = playedCut(editCut(value, { type: 'split', clip: 'a', at: 1, nextId: 'rest' }))
    const findings: Finding[] = []
    auditStory(episode, split, { start: 0, end: frames }, findings, [])
    const warnings = findings.filter(({ code }) => code === 'sync')
    expect(warnings.map(({ item }) => item)).toEqual(frames === 100 ? [] : ['line'])
  })

  it('distinguishes a held video tail from a still, missing media and uncovered frames inside the selected interval', () => {
    const timeline: Cut = {
      ...cut,
      clips: [clip('a', { inFrame: 36, speed: 2 }), clip('b', { frames: 4, source: undefined })],
      overlays: [{ ...clip('d', { frames: 8 }), source: { ...video('d'), kind: 'image' }, start: 24, lane: 1 }],
      captions: [{ id: 'outro', frames: 12, start: 32, text: '完' }],
    }
    expect(localFindings(timeline, episode, { start: 0, end: 6 })).toEqual([])
    const findings = localFindings(timeline, episode, { start: 6, end: 40 })
    expect(findings).toMatchObject([
      { code: 'frozen', frame: 6, item: 'a' },
      { code: 'missing', frame: 24, item: 'b' },
      { code: 'gap', frame: 32 },
    ])
    const notes = noted(timeline, findings)
    expect(repairPlan(notes, timeline, ids(notes)).map((item) => item.action)).toEqual(['manual', 'manual', 'manual'])
  })

  it.each<[Entity['kind'], string, string, Finding['code']]>([
    ['character', '长发', '短发', 'character'],
    ['character', '黑色大衣', '白色外套', 'wardrobe'],
    ['place', '石阶', '木栈道', 'location'],
    ['prop', '铁钥匙', '铜钥匙', 'prop'],
    ['style', '暖光', '冷光', 'light'],
  ])('compares the pinned %s versions %s and %s, not the current library version', (kind, a, b, code) => {
    const revisions = [a, b, '新版本'].map((variant, i) => ({ id: String(i), variant, notes: '', created: i, references: [], avoid: '' }))
    const entities: Entity[] = [{ id: 'setting', kind, name: '旧设定', current: '2', revisions }]
    const pin = (id: string, revisionId: string) => ({ id, references: [{ entityId: 'setting', revisionId }] })
    const same = { ...episode, shots: [pin('one', '0'), pin('two', '0')] }
    expect(localFindings(cut, same, range, entities)).toEqual([])
    const different = { ...episode, shots: [pin('one', '0'), pin('two', '1')] }
    const findings = localFindings(cut, different, range, entities)
    expect(findings).toMatchObject([{ code, item: 'b', reference: 'a', frame: 24 }])
    const notes = noted(cut, findings, different)
    expect(repairPlan(notes, cut, ids(notes))).toMatchObject([{ action: code === 'light' ? 'grade' : 'generate' }])
    expect(localFindings(cut, different, { start: 0, end: 24 }, entities)).toEqual([])
    expect(localFindings(cut, different, { start: 24, end: 48 }, entities)).toEqual(findings)
    expect(localFindings(cut, different, { start: 25, end: 48 }, entities)).toEqual([])
  })

  it('leaves ordinary cuts, new scenes and excluded shots out of light warnings', () => {
    const story = {
      ...episode.story,
      shots: [
        { ...shot('one'), action: '暖光落在窗边' },
        { ...shot('two'), scene: '室内', action: '冷光' },
      ],
    }
    expect(localFindings(cut, { ...episode, story }, range)).toEqual([])
    expect(localFindings({ ...cut, clips: [first, { ...next, excluded: true }] }, episode, { start: 0, end: 24 })).toEqual([])
  })

  it('keeps a dismissed, edited note on its shot after a move and a save, without silencing a different take', () => {
    const one = noted(cut, [color, color])
    expect(ids(one)).toEqual(['r1'])
    const { id, ...saved } = one.reviews[0]!
    const params = { ...saved, text: '导演确认保留', finding: { ...saved.finding, ignored: true } }
    const reopened = readFilm({ [`review/episode-1/${id}`]: { type: 'review', params } }).film.episodes[0]!
    const moved = { ...cut, clips: [clip('c'), first, next] }
    expect(reviewFrame(reopened.reviews[0]!, moved, reopened)).toBe(54)
    expect(noted(moved, [{ ...color, frame: 54, text: '色温变化' }], reopened).reviews).toEqual([{ id, ...params }])
    expect(repairPlan(reopened, moved, [id])).toEqual([])
    const replaced = { ...cut, clips: [first, { ...next, source: video('f') }] }
    expect(ids(noted(replaced, [color], reopened))).toEqual(['r1', 'r2'])
  })

  it('never grades or requests a paid replacement of locked, protected, ungrounded or changed pictures', () => {
    const saved = noted(cut, [color, { ...color, code: 'character' }])
    const steps = (value: Cut) => repairPlan(saved, value, ids(saved)).map((step) => step.action)
    expect(steps(cut)).toEqual(['grade', 'generate'])
    const cases: Cut[] = [
      { ...cut, locked: ['picture'] },
      { ...cut, clips: [first, { ...next, protected: true }] },
      { ...cut, clips: [{ ...first, source: video('c') }, next] },
      { ...cut, clips: [first, { ...next, source: video('c') }] },
      { ...cut, clips: [next] },
    ]
    for (const value of cases) expect(steps(value)).toEqual(['manual', 'manual'])
    expect(steps({ ...cut, clips: [first, { ...next, shotId: undefined }] })).toEqual(['grade', 'manual'])
  })

  it('separates fixed text and restores safe margins without shifting captions, changing styling or touching picture', () => {
    const timeline: Cut = {
      ...cut,
      captions: [
        { id: 'line', start: 0, frames: 24, text: '甲' },
        { id: 'stack', start: 1, frames: 22, text: '乙' },
        { id: 'title', start: 2, frames: 18, lane: 2, text: '丙', style: { color: '#FFF0BE' } },
        { id: 'edge', start: 24, frames: 12, text: '字幕', style: { x: 99, y: 100 } },
      ],
    }
    const findings = localFindings(timeline, episode, range)
    expect(findings).toMatchObject([
      { code: 'caption', item: 'title' },
      { code: 'caption', item: 'edge' },
    ])
    const notes = noted(timeline, findings)
    const plan = repairPlan(notes, timeline, ids(notes))
    const repaired = plan.reduce(localRepair, timeline)
    expect(localFindings(repaired, episode, range)).toEqual([])
    expect(cutSchema.parse(repaired).captions[2]).toMatchObject(timeline.captions[2]!)
    expect(repaired.clips).toEqual(timeline.clips)
    const locked: Cut = { ...timeline, locked: ['captions'] }
    expect(plan.reduce(localRepair, locked)).toEqual(locked)
    expect(repairPlan(notes, locked, ids(notes)).map((step) => step.action)).toEqual(['manual', 'manual'])
  })

  it.each([
    { last: 10, from: 0, end: 24, expected: [5] },
    { last: 10, from: 0, end: 5, expected: [] },
    { last: 10, from: 6, end: 24, expected: [] },
    { last: 9, from: 0, end: 24, expected: [] },
  ])('checks moving captions on displayed frames in [$from, $end) with the last key at $last', ({ last, from, end, expected }) => {
    const moving = {
      id: 'moving',
      text: '甲',
      start: 0,
      frames: 24,
      positions: [
        { frame: 0, x: 0.2, y: 0.5 },
        { frame: last, x: 0.8, y: 0.5 },
      ],
    }
    const fixed = { id: 'fixed', text: '乙', start: 0, frames: 24, style: { x: 50, y: 50 } }
    const findings = localFindings({ ...cut, captions: [moving, fixed] }, episode, { start: from, end })
    expect(findings.map(({ frame }) => frame)).toEqual(expected)
  })

  it('seeks the first unsafe frame on a moving caption without overwriting its tracking data', () => {
    const cue = {
      id: 'moving',
      text: '甲',
      start: 12,
      frames: 16,
      positions: [
        { frame: 0, x: 0.5, y: 0.5 },
        { frame: 10, x: 1, y: 0.5 },
      ],
    }
    const value = { ...cut, captions: [cue] }
    const findings = localFindings(value, episode, range)
    expect(findings).toMatchObject([{ frame: 21, item: cue.id, code: 'caption' }])
    expect(localFindings(value, episode, { start: 12, end: 21 })).toEqual([])
    const notes = noted(value, findings)
    expect(repairPlan(notes, value, ids(notes))).toMatchObject([{ action: 'manual' }])
  })

  it('plans an isolated visual anomaly against its own shot, never against an absent or protected clip', () => {
    const notes = noted(cut, [
      { code: 'anatomy', item: 'b', frame: 26, text: '形体不自然' },
      { code: 'flicker', item: 'b', frame: 28, text: '异常闪烁' },
      { code: 'story', item: 'b', frame: 30, text: '分镜顺序' },
    ])
    expect(repairPlan(notes, cut, ids(notes)).map((step) => step.action)).toEqual(['generate', 'manual', 'manual'])
    expect(
      repairPlan(notes, { ...cut, clips: [first, { ...next, protected: true }] }, ids(notes)).every((step) => step.action === 'manual'),
    ).toBe(true)
  })

  it('marks a short reversed source at the head of the shot, never in its valid tail', () => {
    const value: Cut = { ...cut, clips: [clip('a', { inFrame: 32, retime: { reverse: true } })] }
    expect(localFindings(value, episode, { start: 0, end: 24 })).toMatchObject([{ code: 'frozen', frame: 0 }])
    expect(localFindings(value, episode, { start: 8, end: 24 })).toEqual([])
  })

  it('offers the other safe edge only for a visual occlusion grounded on the picture behind the cue', () => {
    const timeline = { ...cut, captions: [{ id: 'line', start: 0, frames: 24, text: '台词' }] }
    const notes = noted(timeline, [{ code: 'caption', frame: 1, item: 'line', reference: 'a', text: '遮挡面部' }])
    const [step] = repairPlan(notes, timeline, ids(notes))
    expect(localRepair(timeline, step!).captions[0]?.style?.y).toBeLessThan(50)
    expect(repairPlan(notes, { ...timeline, clips: [next, first] }, ids(notes))).toMatchObject([{ action: 'manual' }])
  })

  it.each([false, true])('finds drift inside a speed ramp even when both ends match (reverse: %s)', (reverse) => {
    const curve = [{ frame: 0, speed: 0.5 }]
    if (reverse) curve.push({ frame: 1, speed: 0.5 }, { frame: 13, speed: 1 })
    curve.push({ frame: reverse ? 25 : 24, speed: 1.5 })
    const picture = clip('a', { frames: 25, retime: { reverse, curve } })
    const sound = {
      id: 'voice',
      source: video('a'),
      track: 'dialogue' as const,
      start: 0,
      inFrame: 0,
      frames: 25,
      retime: { reverse },
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    }
    const value = { ...cut, clips: [picture], sounds: [sound] }
    const findings: unknown[] = []
    const range = { start: 0, end: 25 }
    timelineFindings(value, episode, range, [], (finding, evidence) => findings.push({ finding, evidence }))
    expect(findings).toMatchObject([
      {
        finding: { code: 'sync', frame: 12, item: 'voice', reference: 'a' },
        evidence: { code: 'source-sync-drift', frame: 12, sourceFramesAhead: { first: 0, last: 0, atFrame: reverse ? -3 : 3 } },
      },
    ])
    expect(localFindings(value, episode, { start: 0, end: 3 })).toEqual([])
    expect(localFindings({ ...value, sounds: [{ ...sound, retime: picture.retime }] }, episode, range)).toEqual([])
  })

  it('offers a mix for competing faders, not for clock disagreement or a bed already ducked', () => {
    const source: FilmSource = { ...video('e'), kind: 'audio' }
    const sound = { source, start: 0, inFrame: 0, frames: 20, volume: 1, fadeIn: 0, fadeOut: 0 }
    const voice = { ...sound, id: 'voice', track: 'dialogue' as const }
    const music = { ...sound, id: 'music', track: 'music' as const }
    const captions = [{ id: 'late', start: 30, frames: 2, soundId: 'voice', text: '迟了' }]
    const timeline = { ...cut, captions, sounds: [voice, music] }
    const findings = localFindings(timeline, episode, range)
    expect(findings).toMatchObject([
      { code: 'audio', item: 'voice' },
      { code: 'sync', item: 'late' },
    ])
    const notes = noted(timeline, findings)
    expect(repairPlan(notes, timeline, ids(notes)).map((step) => step.action)).toEqual(['mix', 'manual'])
    expect(repairPlan(notes, { ...timeline, locked: ['music'] }, ['r1'])).toMatchObject([{ action: 'manual' }])
    const master = { gain: 1, denoise: false, enhance: false, duck: [{ frame: 0, volume: 0.3 }] }
    expect(localFindings({ ...cut, sounds: [voice, { ...music, master }] }, episode, range)).toEqual([])
  })
})
