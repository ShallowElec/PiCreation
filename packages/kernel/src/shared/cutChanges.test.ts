import { expect, it } from 'vitest'
import { changeRate } from './assemble'
import { chooseCut, cutChanges, restoreCut } from './cutChanges'
import { editCut } from './editCut'
import { emptyCut, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from './timeline'

const video: FilmSource = { kind: 'video', asset: 'a'.repeat(64) + '.mp4', duration: 20, name: '原片' }
const audio: FilmSource = { kind: 'audio', asset: 'b'.repeat(64) + '.wav', duration: 20, name: '海浪' }
const clip = (id: string): FilmClip => ({
  id,
  name: `镜头 ${id}`,
  frames: 24,
  source: video,
  speed: 1,
  inFrame: 0,
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
  fit: 'cover',
})
const bed: SoundClip = { id: 'bed', source: audio, track: 'music', start: 0, inFrame: 0, frames: 24, fadeIn: 0, fadeOut: 0, volume: 1 }
const a = clip('a'),
  b = clip('b'),
  c = clip('c')
const base: Cut = {
  ...emptyCut('film'),
  clips: [a, b, c],
  sounds: [bed],
  captions: [{ id: 'cue', text: '天亮了', start: ['a', 3], frames: 10 }],
}
const find = (before: Cut, after: Cut, id: string) =>
  cutChanges(before, after).find((group) => group.marks.some((mark) => mark.item === id))!

it('lets a reviewer choose a camera move, sound level, subtitle and directing note independently', () => {
  const after: Cut = {
    ...base,
    direction: '紧张克制',
    clips: [{ ...a, zoom: 1.25 }, b, c],
    sounds: [{ ...bed, volume: 0.4 }],
    captions: [{ ...base.captions[0]!, text: '天快亮了' }],
  }
  const camera = find(base, after, a.id),
    volume = find(base, after, bed.id),
    words = find(base, after, 'cue')
  expect(camera.marks[0]!.detail).toMatch(/缩放.*100%.*125%/)
  expect(volume.marks[0]!.detail).toMatch(/音量.*100%.*40%/)
  expect(words.marks[0]).toMatchObject({ before: { start: 3, frames: 10 }, detail: expect.stringMatching(/天亮了.*天快亮了/) })
  const chosen = chooseCut(base, after, [camera.id, words.id])
  expect(chosen).toEqual({ ...base, clips: after.clips, captions: after.captions })
  expect(chosen.clips[1]).toBe(b)
  expect(chosen.sounds).toBe(base.sounds)
  const later = { ...chosen, name: '第二稿', clips: [chosen.clips[0]!, { ...b, zoom: 2 }, c] }
  const restored = restoreCut(base, after, [camera.id], later)
  expect(restored).toEqual({ ...later, clips: [a, later.clips[1], c] })
  expect(restored.clips[1]).toBe(later.clips[1])
  expect(chooseCut(base, after, [volume.id], restored)).toEqual({ ...restored, sounds: after.sounds })
})

it('keeps storyboard provenance with the shot insertion, not a separate change or an unrelated camera tweak', () => {
  const first: Cut = {
    ...emptyCut('first'),
    follows: true,
    board: [{ id: 'a', frames: 24 }],
    clips: [{ ...a, shotId: 'a', follows: true }],
  }
  const { follows: _follows, ...detached } = first
  const shot = { ...b, shotId: 'b', follows: true as const }
  const after: Cut = { ...detached, clips: [{ ...first.clips[0]!, zoom: 2 }, shot], board: [...first.board!, { id: 'b', frames: 24 }] }
  expect(chooseCut(first, after, [])).toBe(first)
  expect(cutChanges(first, after).flatMap(({ marks }) => marks.map(({ item }) => item))).toEqual(['a', 'b'])
  const camera = find(first, after, 'a').id
  const zoomed = chooseCut(first, after, [camera])
  expect(zoomed).toEqual({ ...detached, clips: [after.clips[0]] })
  expect(restoreCut(first, after, [camera], zoomed)).toEqual(first)
  const inserted = chooseCut(first, after, [find(first, after, 'b').id])
  expect(inserted).toEqual({ ...detached, board: after.board, clips: [...first.clips, shot] })
})

it('keeps a ripple and its dependent ranges together without rolling back later work on shifted items', () => {
  const voice: SoundClip = { ...bed, id: 'voice', track: 'dialogue', start: ['b', 0, 'cut'] }
  const before: Cut = {
    ...base,
    sounds: [bed, voice],
    captions: [{ id: 'words', start: ['voice', 0], soundId: 'voice', text: '听', frames: 6 }],
  }
  const after: Cut = { ...before, clips: [{ ...a, frames: 12 }, b, { ...c, zoom: 1.1 }], sounds: [{ ...bed, volume: 0.6 }, voice] }
  const ripple = find(before, after, a.id)
  expect(ripple.linked).toMatch(/同步|剪辑点/)
  expect(ripple.marks.map(({ item }) => item).sort()).toEqual(['a', 'b', 'voice', 'words'])
  expect(ripple.marks.find(({ item }) => item === 'words')).toMatchObject({ before: { start: 24 }, after: { start: 12 } })
  const accepted = chooseCut(before, after, [ripple.id])
  expect(accepted).toEqual({ ...before, clips: [after.clips[0], b, c] })
  const later = { ...accepted, clips: [accepted.clips[0]!, { ...b, volume: 0.1 }, c] }
  expect(restoreCut(before, after, [ripple.id], later)).toEqual({ ...before, clips: [a, later.clips[1], c] })
  expect(() => restoreCut(before, after, [ripple.id], { ...after, locked: ['captions'] })).toThrow(/锁定/)
  expect(() => restoreCut(before, after, [ripple.id], { ...later, clips: [later.clips[0]!, { ...b, protected: true }, c] })).toThrow(/保护/)
})

it('never offers half of a sound split or captions detached from the second half', () => {
  const before: Cut = { ...base, captions: [{ id: 'words', start: ['bed', 0], soundId: 'bed', text: '海风', frames: 24 }] }
  const split = editCut(before, { type: 'split', clip: 'bed', at: 10, nextId: 'tail' })
  const after = { ...split, direction: '风声渐远' }
  const group = find(before, after, 'tail')
  const chosen = chooseCut(before, after, [group.id])
  expect(chosen).toEqual(split)
  expect(playedCut(chosen).captions.map(({ start, frames }) => [start, frames])).toEqual([
    [0, 10],
    [10, 14],
  ])
  expect(restoreCut(before, after, [group.id], after)).toEqual({ ...before, direction: after.direction })
})

it('reorders only the changed run and preserves newer edits elsewhere on the same track', () => {
  const after: Cut = { ...base, clips: [b, a, { ...c, volume: 0.5 }] }
  const swap = find(base, after, 'a')
  expect(chooseCut(base, after, [swap.id])).toEqual({ ...base, clips: [b, a, c] })
  const extra = clip('extra')
  const current = { ...after, clips: [b, a, { ...c, zoom: 1.3 }, extra] }
  expect(restoreCut(base, after, [swap.id], current).clips).toEqual([a, b, current.clips[2], extra])
  expect(() => restoreCut(base, after, [swap.id], { ...current, clips: [a, b, c] })).toThrow(/编辑|顺序/)
})

it('restores a deleted shot between its surviving neighbours after a later reorder', () => {
  const x = clip('x')
  const before = { ...base, clips: [a, x, b, c] }
  const after = editCut(before, { type: 'rippleDelete', clip: x.id })
  const current = editCut(after, { type: 'moveClip', clip: c.id, to: 0 })
  expect(restoreCut(before, after, [find(before, after, x.id).id], current).clips).toEqual([c, a, x, b])
  const later = { ...b, zoom: 1.3 }
  const extra = clip('extra')
  const edited = { ...current, clips: [c, a, later, extra] }
  expect(chooseCut(after, before, [find(after, before, x.id).id], edited).clips).toEqual([c, a, x, later, extra])
})

it.each([
  { conflict: 'reversed', clips: [b, a, c] },
  { conflict: 'separated', clips: [a, c, b] },
  { conflict: 'lost', clips: [clip('extra')] },
])('refuses to guess a restored shot’s position when its neighbours are $conflict', ({ clips }) => {
  const before = { ...base, clips: [a, clip('x'), b, c] }
  const after = editCut(before, { type: 'rippleDelete', clip: 'x' })
  const current = { ...after, clips, captions: [] }
  expect(() => restoreCut(before, after, [find(before, after, 'x').id], current)).toThrow(/再次编辑/)
})

it.each([
  { kind: 'marker' as const, start: 30, frames: 1 },
  { kind: 'chapter' as const, start: 20, frames: 28 },
])('rejects an exclusion that would lose a later $kind but still accepts an independent camera edit', (part) => {
  const hidden = editCut(base, { type: 'exclude', clip: b.id })
  const camera = { ...a, zoom: 1.3 }
  const after = { ...hidden, clips: [camera, ...hidden.clips.slice(1)] }
  const current = { ...base, chapters: [{ ...part, id: 'fog', name: '起雾' }] }
  expect(() => chooseCut(base, after, [find(base, after, b.id).id], current)).toThrow(/再次编辑/)
  expect(chooseCut(base, after, [find(base, after, a.id).id], current)).toEqual({ ...current, clips: [camera, b, c] })
})

it('carries later chapters across an exclusion only when their edges and markers round-trip', () => {
  const after = editCut(base, { type: 'exclude', clip: b.id })
  const ids = [find(base, after, b.id).id]
  const current: Cut = {
    ...base,
    chapters: [
      { id: 'fog', kind: 'chapter', name: '起雾', start: 20, frames: 32 },
      { id: 'bell', kind: 'marker', name: '铃声', start: 23, frames: 1 },
      { id: 'boat', kind: 'marker', name: '靠岸', start: 48, frames: 1 },
    ],
  }
  const hidden = chooseCut(base, after, ids, current)
  expect(hidden.chapters).toEqual(editCut(current, { type: 'exclude', clip: b.id }).chapters)
  expect(restoreCut(base, after, ids, hidden).chapters).toEqual(current.chapters)
})

it('rejects a ripple with no safe mapping for a later marker but leaves earlier markers alone', () => {
  const after = editCut(base, { type: 'rippleDelete', clip: b.id })
  const ids = [find(base, after, b.id).id]
  const mark = { id: 'late', name: '起雾', kind: 'marker' as const, start: 23, frames: 1 }
  expect(() => chooseCut(base, after, ids, { ...base, chapters: [{ ...mark, start: 24 }] })).toThrow(/再次编辑/)
  expect(chooseCut(base, after, ids, { ...base, chapters: [mark] })).toEqual({ ...after, chapters: [mark] })
})

it('rejects stale items, foreign identities, unknown choices and attempts to bypass locks or protection', () => {
  const after = { ...base, clips: [{ ...a, zoom: 2 }, b, c] }
  const ids = [find(base, after, 'a').id]
  expect(() => restoreCut(base, after, ids, { ...after, clips: [{ ...a, zoom: 3 }, b, c] })).toThrow(/编辑/)
  expect(() => chooseCut(base, after, ids, { ...base, id: 'other' })).toThrow(/版本/)
  expect(() => chooseCut(base, after, ['stale'])).toThrow(/不存在/)
  expect(() => chooseCut(base, after, ids, { ...base, locked: ['picture'] })).toThrow(/锁定/)
  const pinned: Cut = { ...base, clips: [{ ...a, protected: true }, b, c] }
  expect(() => chooseCut(pinned, base, [find(pinned, base, 'a').id])).toThrow(/保护/)
  const locked: Cut = { ...base, locked: ['music'] }
  const solo: Cut = { ...locked, solo: ['dialogue'] }
  expect(() => chooseCut(locked, solo, [find(locked, solo, 'solo').id])).toThrow(/锁定/)
})

it.each<[string, (cut: Cut) => Cut]>([
  ['caption', (cut) => ({ ...cut, captions: [...cut.captions, { id: 'late', text: '风', start: 48, frames: 12 }] })],
  ['picture', (cut) => ({ ...cut, clips: [...cut.clips, clip('late')] })],
  ['sound', (cut) => ({ ...cut, sounds: [...cut.sounds, { ...bed, id: 'late', start: 48 }] })],
  ['overlay', (cut) => ({ ...cut, overlays: [{ ...a, source: video, id: 'late', start: 48, lane: 1 }] })],
  ['marker', (cut) => ({ ...cut, chapters: [{ id: 'late', name: '风', kind: 'marker', start: 48, frames: 1 }] })],
])('refuses to reinterpret a later %s at another frame rate', (_, add) => {
  const after = changeRate(base, 48)
  const ids = [find(base, after, 'fps').id]
  expect(() => restoreCut(base, after, ids, add(after))).toThrow(/再次编辑/)
  expect(() => chooseCut(base, after, ids, add(base))).toThrow(/再次编辑/)
})

it('restores the frame clock of a sound-only edit and its markers while retaining later directing notes', () => {
  const before: Cut = {
    ...emptyCut('film'),
    sounds: [bed],
    board: [{ id: 'removed', frames: 24 }],
    chapters: [{ id: 'mark', name: '风', kind: 'marker', start: 12, frames: 1 }],
  }
  const after = changeRate(before, 48)
  const current = { ...after, direction: '先听风声' }
  expect(restoreCut(before, after, [find(before, after, 'fps').id], current)).toEqual({ ...before, direction: current.direction })
})

it('rejects deleting a sound after a new cue began depending on it, even without a relative start', () => {
  const before: Cut = { ...base, sounds: [] }
  const later = { ...base, captions: [{ id: 'later', start: 3, frames: 5, soundId: bed.id, text: '潮声' }] }
  expect(() => restoreCut(before, base, [find(before, base, bed.id).id], later)).toThrow(/关联/)
})

it('reviews a handoff between adjacent subtitles as one timing decision, apart from an unrelated line', () => {
  const first = { id: 'first', text: '山', frames: 10, start: 0 }
  const second = { id: 'second', text: '海', frames: 10, start: 10 }
  const third = { id: 'third', text: '城', frames: 4, start: 20 }
  const before: Cut = { ...base, captions: [first, second, third] }
  const after: Cut = {
    ...before,
    captions: [
      { ...first, frames: 6 },
      { ...second, start: 6, frames: 14 },
      { ...third, text: '灯火' },
    ],
  }
  const group = find(before, after, 'second')
  expect(group.linked).toMatch(/重叠/)
  expect(chooseCut(before, after, [group.id]).captions).toEqual([after.captions[0], after.captions[1], third])
  expect(restoreCut(before, after, [group.id], after).captions).toEqual([first, second, after.captions[2]])
})

it('preserves the planned order of independent insertions accepted one at a time and later layers on restore', () => {
  const left = { ...a, id: 'z', source: video, start: 0, lane: 1 }
  const right = { ...a, id: 'd', source: video, start: 24, lane: 1 }
  const after: Cut = { ...base, overlays: [left, right] }
  const first = find(base, after, 'z').id
  const last = find(base, after, 'd').id
  const partial = chooseCut(base, after, [last])
  expect(chooseCut(base, after, [first], partial).overlays).toEqual([left, right])
  const extra = { ...right, id: 'extra', start: 48 }
  expect(restoreCut(base, after, [first], { ...after, overlays: [left, right, extra] }).overlays).toEqual([right, extra])
  expect(restoreCut(base, after, [last], partial)).toEqual(base)
})

it('does not bind a free camera edit to a new cue whose sync anchor merely identifies the shot', () => {
  const after: Cut = {
    ...base,
    clips: [a, { ...b, zoom: 1.2 }, c],
    captions: [...base.captions, { id: 'next', text: '船', frames: 10, start: ['b', 0] }],
  }
  expect(chooseCut(base, after, [find(base, after, 'next').id])).toEqual({ ...base, captions: after.captions })
})

it('describes source replacements without exposing local paths or asset IDs', () => {
  const source: FilmSource = { ...video, asset: 'c'.repeat(64) + '.mp4', name: '/private/recordings/shore.mp4' }
  const group = find(base, { ...base, clips: [{ ...a, name: source.asset, source }, b, c] }, 'a')
  expect(group.marks[0]).toMatchObject({ kind: 'replace', detail: expect.stringContaining('原片') })
  expect(JSON.stringify(group)).not.toMatch(/private|[a-f0-9]{64}/u)
})
