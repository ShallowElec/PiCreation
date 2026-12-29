import { expect, it } from 'vitest'
import { emptyEpisode } from '../shared/film'
import { emptyCut, playedCut, type Cut, type FilmClip } from '../shared/timeline'
import { chapters } from './chapters'

const clip = (id: string): FilmClip => ({
  id,
  shotId: id,
  name: id,
  frames: 8,
  speed: 1,
  volume: 1,
  fit: 'contain',
  transition: 'cut',
  transitionFrames: 0,
  inFrame: 0,
  source: { asset: '1'.repeat(64) + '.mp4', kind: 'video', name: 'take', duration: 10 },
})
function input(overrides: Partial<Cut> = {}) {
  const cut: Cut = { ...emptyCut('edit'), clips: [clip('a'), clip('b'), clip('c')], ...overrides }
  let serial = 0
  return { cut, episode: emptyEpisode('ep', 'film'), newId: () => `new-${++serial}`, signal: new AbortController().signal }
}
const chapter = { id: 'mid', name: 'middle', kind: 'chapter' as const, start: 8, frames: 8 }
const marker = { id: 'sync', name: 'beat', kind: 'marker' as const, start: 12, frames: 1 }

it('extracts runs of adjacent scenes in playing order without bridging unassigned clips or replacing existing ranges', async () => {
  const project = input({
    clips: [clip('a'), clip('b'), { ...clip('hidden'), excluded: true }, clip('c'), clip('gap'), clip('d')],
    chapters: [marker, { ...chapter, start: 16 }],
  })
  project.episode.story.shots = ['c', 'b', 'a', 'd', 'hidden'].map((id) => ({
    id,
    scene: id === 'c' ? 'harbour' : 'store',
    action: '',
    source: '',
    number: '',
    people: '',
    sound: '',
    references: '',
    duration: '',
    imageIds: [],
  }))
  const op = { type: 'chapters', action: 'extract' } as const
  const result = await chapters(project, op)
  expect(result.points.map(({ frame, end, label }) => [frame, end, label])).toEqual([
    [0, 16, '章节 · store'],
    [32, 40, '章节 · store'],
  ])
  expect(result.cut?.chapters).toEqual([
    expect.objectContaining({ start: 0 }),
    marker,
    { ...chapter, start: 16 },
    expect.objectContaining({ start: 32 }),
  ])
  expect((await chapters({ ...project, cut: result.cut! }, op)).cut).toBeUndefined()
})

it('edits a ranged marker without moving footage and returns exclusive-end scope and chronological annotations', async () => {
  const project = input({ chapters: [chapter] })
  const added = await chapters(project, { type: 'chapters', action: 'add', kind: 'marker', start: 10, frames: 5, name: 'sound' })
  const id = added.points[0]!.item!
  const revised = await chapters(
    { ...project, cut: added.cut! },
    { type: 'chapters', action: 'update', id, kind: 'marker', start: 2, frames: 4, name: 'repeat' },
  )
  const next = { ...project, cut: revised.cut! }
  expect((await chapters(next, { type: 'chapters', action: 'scope', id })).points).toEqual([
    { frame: 2, end: 6, item: id, label: '标记 · repeat' },
  ])
  expect((await chapters(next, { type: 'chapters', action: 'list' })).points.map((item) => item.frame)).toEqual([2, 8])
  expect((await chapters(next, { type: 'chapters', action: 'remove', id })).cut).toEqual(project.cut)
})

it('rejects overlapping chapters, out-of-bounds markers and stale IDs', async () => {
  const project = input({ chapters: [chapter] })
  await expect(chapters(project, { type: 'chapters', action: 'add', kind: 'chapter', name: 'other', start: 7, frames: 3 })).rejects.toThrow(
    /重叠/u,
  )
  await expect(
    chapters(project, { type: 'chapters', action: 'add', kind: 'marker', name: 'outside', start: 24, frames: 1 }),
  ).rejects.toThrow(/范围/u)
  await expect(chapters(project, { type: 'chapters', action: 'remove', id: 'gone' })).rejects.toThrow(/找不到/u)
})

const trim = { type: 'chapters', action: 'trim', id: chapter.id, start: 10, end: 14 } as const
it('trims only the chosen chapter on all tracks and ripples the other annotations', async () => {
  const project = input({
    chapters: [chapter, { ...marker, id: 'gone', start: 9 }, marker, { ...chapter, id: 'end', start: 16 }],
    sounds: [{ id: 'own', track: 'dialogue', start: ['b', 0, 'cut', 'own'], cutEnd: true, frames: 8, volume: 1, fadeIn: 0, fadeOut: 0 }],
    captions: [
      { id: 'cue', start: ['own', 2], frames: 4, text: 'words', soundId: 'own' },
      { id: 'tail', lane: 1, start: 18, frames: 4, text: 'end' },
    ],
  })
  const result = await chapters(project, trim)
  const played = playedCut(result.cut!)
  expect(played.clips.map(({ start, frames, inFrame }) => [start, frames, inFrame])).toEqual([
    [0, 8, 0],
    [8, 4, 2],
    [12, 8, 0],
  ])
  expect(played.sounds).toMatchObject([{ start: 8, frames: 4, inFrame: 2 }])
  expect(played.captions).toMatchObject([
    { start: 8, frames: 4, soundId: 'own' },
    { start: 14, frames: 4 },
  ])
  expect(result.cut?.chapters).toEqual([
    { ...chapter, frames: 4 },
    { ...marker, start: 10 },
    { ...chapter, id: 'end', start: 12 },
  ])
  expect(result.points).toMatchObject([{ frame: 8, end: 12 }])
  expect(project.cut.clips[1]).toEqual(clip('b'))
})

it('does not trim outside the chapter, alter linked footage or ripple a protected shot', async () => {
  const project = input({ chapters: [chapter] })
  await expect(chapters(project, { ...trim, end: 17 })).rejects.toThrow(/章节内/u)
  await expect(chapters(input({ ...project.cut, locked: ['picture'] }), trim)).rejects.toThrow(/锁定/u)
  await expect(chapters(input({ ...project.cut, clips: [clip('a'), clip('b'), { ...clip('c'), protected: true }] }), trim)).rejects.toThrow(
    /保护/u,
  )
  const linked = { ...clip('b'), template: { source: 'other', part: 'intro' as const, id: 'linked' } }
  await expect(chapters(input({ ...project.cut, clips: [clip('a'), linked, clip('c')] }), trim)).rejects.toThrow(/模板/u)
})
