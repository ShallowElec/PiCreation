import { expect, it } from 'vitest'
import { refOf } from './creationMedia'
import { matchingFact } from './directionEvidence'
import { editCut } from './editCut'
import { emptyEpisode, type Episode } from './film'
import { followCut, storedCut } from './followCut'
import { NOTHING_OFFERED } from './image'
import { emptyShot } from './shotTable'
import { factsOnNewTakes, newTakes, onNewTakes, replacesNote, resultOnNewTakes, updatedNote } from './takes'
import { emptyCut, inPointIn, laidOut, type Cut, type FilmClip, type FilmSource } from './timeline'

const video = (digit: string, duration = 5): FilmSource => ({ kind: 'video', asset: `${digit.repeat(64)}.mp4`, name: digit, duration })
const clip = (n: number, source?: FilmSource): FilmClip => ({
  id: `clip-${n}`,
  shotId: `shot-${n}`,
  follows: true,
  name: `镜头${n}`,
  ...(source && { source }),
  inFrame: 0,
  frames: 48,
  speed: 1,
  fit: 'cover',
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
})
const cut = (...sources: (FilmSource | undefined)[]): Cut => ({ ...emptyCut('v'), clips: sources.map((source, i) => clip(i + 1, source)) })
const episode: Episode = {
  ...emptyEpisode('ep', '第一集'),
  story: { title: '', script: '', shots: [1, 2, 3].map((n) => ({ ...emptyShot(`${n}`), id: `shot-${n}`, imageIds: [] })) },
}
/** `made` with its clip `at` changed. */
const edit = (made: Cut, at: number, change: Partial<FilmClip>): Cut => ({
  ...made,
  clips: made.clips.map((one, i) => (i === at ? { ...one, ...change } : one)),
})
const [then, now] = [cut(undefined, video('a')), cut(video('b'), video('c'))]

it('tells the clips whose shots show something else, and nothing of a cut that differs in more', () => {
  expect([...newTakes(then, now)!.keys()]).toEqual(['clip-1', 'clip-2'])
  expect(newTakes(then, edit(now, 0, { volume: 0 }))).toBeNull()
  expect(newTakes(then, { ...now, clips: now.clips.toReversed() })).toBeNull()
})

it('lays a change on the pictures of now, those of the clips it moved, split or left alone alike', () => {
  const [first, second] = edit(then, 1, { volume: 0.5 }).clips
  const half = { ...second!, id: 'half', inFrame: 24, frames: 24 }
  const laid = onNewTakes(then, now, { ...then, clips: [{ ...second!, frames: 24 }, half, first!] }, episode)
  expect(laid.clips.map(({ id, source, volume, inFrame }) => [id, source?.name, volume, inFrame])).toEqual([
    ['clip-2', 'c', 0.5, 0],
    ['half', 'c', 0.5, 24],
    ['clip-1', 'b', 1, 0],
  ])
})

it('splits a trimmed clip where the picture of now goes on without a jump', () => {
  const trims = { [video('a').asset]: 12 }
  const trimmed = edit(cut(video('a')), 0, { trims, inFrame: 12 })
  const anew = edit(cut(video('b')), 0, { trims })
  const next = editCut(trimmed, { type: 'split', clip: 'clip-1', at: 10, nextId: 'half' })
  expect(next.clips.map(({ inFrame }) => inFrame)).toEqual([12, 22])
  const laid = onNewTakes(trimmed, anew, next, episode)
  expect(laid.clips.map(({ inFrame }) => inFrame)).toEqual([0, 10])
  // What is stored of it leads to the same.
  expect(laid.clips.map((one) => inPointIn(one, one.source, laid.fps))).toEqual([0, 10])
})

it('refuses an in-point chosen in the old picture that the one of now has nothing at', () => {
  const trims = { [video('a').asset]: 12 }
  const [trimmed, anew] = [edit(cut(video('a')), 0, { trims, inFrame: 12 }), edit(cut(video('b')), 0, { trims })]
  expect(() => onNewTakes(trimmed, anew, edit(trimmed, 0, { inFrame: 4 }), episode)).toThrow('镜头 1 的画面已更新，请重新处理')
})

const three = cut(video('a'), video('b'), video('c'))
it.each<[string, number, string[], string]>([
  ['of its own', 0, ['a'], '镜头 1 的画面已更新，请重新运行'],
  ['of the clip it was joined with', 1, ['a', 'b'], '镜头 2 的画面已更新，请重新运行'],
  ['of another shot', 2, ['a', 'b'], ''],
])('gives up a file made of a picture once there is a new one %s', (_, changed, from, refusal) => {
  const { follows: _follows, ...own } = clip(1, video('d'))
  const next = { ...three, clips: [own, ...three.clips.slice(1)] }
  const derived = [{ asset: video('d').asset, from: from.map((digit) => video(digit).asset) }]
  const later = edit(three, changed, { source: video('e') })
  const basis = (cut: Cut) => ({
    doc: { nodes: {}, edges: {} },
    film: { episodes: [episode], entities: [], materials: [] },
    episode,
    cut,
    offering: NOTHING_OFFERED,
  })
  const lay = () => resultOnNewTakes(basis(three), basis(later), { cut: next, points: [], notices: [], derived })
  const outcome = () => {
    try {
      return lay().cut!.clips.map(({ source }) => source?.name)
    } catch (error) {
      return error instanceof Error && error.message
    }
  }
  expect(outcome()).toEqual(refusal || ['d', 'b', 'e'])
})

it('keeps a generated candidate that was worked on, and does not have it paid for again where another part of the repair is given up', () => {
  const basis = (cut: Cut) => ({
    doc: { nodes: {}, edges: {} },
    film: { episodes: [episode], entities: [], materials: [] },
    episode,
    cut,
    offering: NOTHING_OFFERED,
  })
  const graded = edit(edit(three, 0, { source: video('d') }), 1, { source: video('e') })
  const cut = { ...graded, clips: graded.clips.map(({ follows: _, ...clip }) => clip) }
  // The first is a generated file, `f`, that was worked on; the second is made of the picture there was.
  const derived = [
    { asset: video('d').asset, from: [video('f').asset] },
    { asset: video('e').asset, from: [video('b').asset] },
  ]
  const lay = (changed: number) =>
    resultOnNewTakes(basis(three), basis(edit(three, changed, { source: video('9') })), {
      cut,
      points: [],
      notices: [],
      derived,
      basedOn: 1,
    })
  expect(lay(0).cut!.clips[0]!.source).toEqual(video('d'))
  expect(() => lay(1)).toThrow('镜头 2 的画面已更新，修复未应用。已生成的候选保留在画布上，可直接选用')
})

it('lays a change of another version on what that plays by now from what the kernel read of it, not from what the page saw', () => {
  const doc = { nodes: {}, edges: {} }
  const { source: _, follows: _follows, ...bare } = clip(0, video('a'))
  const stored = { ...storedCut(cut()), id: 'other', clips: [bare] }
  const there = { ...episode, id: 'there', cuts: [stored] }
  const at = { doc, film: { episodes: [episode, there], entities: [], materials: [] }, episode, cut: three, offering: NOTHING_OFFERED }
  const played = followCut(doc, there, stored, NOTHING_OFFERED)
  const read = edit(played, 0, { source: { kind: 'image', asset: `${'b'.repeat(64)}.png`, name: 'b' } })
  const otherCuts = [{ episodeId: 'there', cut: edit(read, 0, { frames: 12 }) }]
  const workedOn = { rev: 1, cut: three, others: [{ episodeId: 'there', cut: read }] }
  const laid = resultOnNewTakes(at, at, { points: [], notices: [], otherCuts, workedOn })
  expect(laid.otherCuts![0]!.cut.clips[0]).toEqual({ ...played.clips[0], frames: 12 })
})

const trims = { [video('a').asset]: 12 }
const mine = edit(cut(video('a')), 0, { trims, inFrame: 12 })
it.each<[string, FilmSource, Partial<FilmClip>, string[], string, string]>([
  ['another picture than a file was made of', video('b'), { volume: 0.5 }, ['clip-1'], '镜头 1 的画面已更新', '请重新运行'],
  ['one of another length', video('b', 9), { frames: 24 }, [], '镜头 1 的新画面时长不同，按原画面安排的时间已不适用', '请重新处理'],
  ['one without that part', video('b'), { inFrame: 4 }, [], '镜头 1 的画面已更新', '请重新处理'],
])('says of %s to do it again, unless something was paid for: that is there to use', (_, source, change, made, why, again) => {
  const lay = (paid: boolean) => () =>
    onNewTakes(mine, edit(cut(source), 0, { trims }), edit(mine, 0, change), episode, undefined, made, paid)
  expect(lay(false)).toThrow(`${why}，${again}`)
  expect(lay(true)).toThrow(`${why}，修复未应用。已生成的候选保留在画布上，可直接选用`)
})

it('says where a chosen file takes the place of a new picture, and only there', () => {
  const { follows: _, ...own } = then.clips[1]!
  const paid = { ...then, clips: [then.clips[0]!, { ...own, source: video('d') }] }
  expect(replacesNote(then, now, onNewTakes(then, now, paid, episode), episode)).toBe('按镜头 2 之前的画面制作，应用后会替换新画面')
  expect(replacesNote(then, now, now, episode)).toBe('')
})

it('keeps the file that the tool itself put in the place of a picture', () => {
  const { follows: _, ...own } = then.clips[1]!
  const paid = { ...then, clips: [then.clips[0]!, { ...own, source: video('d') }] }
  expect(onNewTakes(then, now, paid, episode).clips.map(({ source }) => source?.name)).toEqual(['b', 'd'])
})

it('lays a copy of the picture as a layer on the picture of now', () => {
  const { shotId: _, follows: __, ...layer } = { ...then.clips[1]!, id: 'layer', source: video('a'), start: 48, lane: 1 }
  const laid = onNewTakes(then, now, { ...then, overlays: [layer] }, episode, { type: 'matte' })
  expect(laid.overlays?.[0]?.source?.name).toBe('c')
})

const longer = cut(undefined, video('c', 9))
const said = (start: number) => ({ ...then, captions: [{ id: 'x', start, frames: 9, text: '海' }] })
const step = { id: 'step', start: 50, frames: 6, track: 'effects', inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 } as const
const refused = '镜头 2 的新画面时长不同，按原画面安排的时间已不适用，请重新处理'
it.each<[string, Cut, string, string]>([
  ['a trim', edit(then, 1, { inFrame: 12, frames: 36 }), 'rework', refused],
  ['a line placed by what was heard in it', said(50), 'alignWords', refused],
  ['a sound placed by its motion', { ...then, sounds: [step] }, 'foley', refused],
  ['a line in another shot', said(5), 'alignWords', 'c'],
  ['a change of its sound', edit(then, 1, { volume: 0.5 }), 'rework', 'c'],
  ['a trim of another shot', edit(then, 0, { frames: 24 }), 'rework', 'c'],
])('with a picture that lasts another time, refuses %s only where that was measured by it', (_, next, type, outcome) => {
  const lay = () => {
    try {
      return onNewTakes(then, longer, next, episode, { type }).clips[1]!.source?.name
    } catch (error) {
      return error instanceof Error && error.message
    }
  }
  expect(lay()).toBe(outcome)
})

it('lets what was seen in a picture be gone by for the one that took its place', () => {
  const saw = {
    beat: 'setup',
    role: 'action',
    size: 'wide',
    emotion: '平静',
    lens: '平视',
    framing: '居中',
    energy: 20,
    acting: 60,
    continuity: 60,
    plot: 60,
    reason: '海面平静',
  } as const
  const [fact] = factsOnNewTakes(then, now, [{ ...saw, item: 'clip-2', frame: 60, second: 0.5, ref: refOf(video('a').asset) }])
  expect(matchingFact(fact!, laidOut(now).clips.get('clip-2')!, now.fps)).toBe(true)
})

it.each<[string, object | undefined, string]>([
  ['小派 looking at the pictures', undefined, '镜头 1、镜头 2 的画面已更新'],
  ['a look at one range', { type: 'audit', range: { start: 48, end: 60 } }, '镜头 2 的画面已更新'],
  ['a tool at one shot', { type: 'trackMask', id: 'clip-1' }, '镜头 1 的画面已更新'],
  ['拟音 at one shot', { type: 'foley', action: 'sync', id: 'clip-2' }, '镜头 2 的画面已更新'],
  ['断句 of a recording', { type: 'performanceVoice', action: 'phrase', id: 'clip-2' }, '镜头 2 的画面已更新'],
  ['casting', { type: 'performanceVoice', action: 'cast' }, ''],
  ['a tool that goes by the words', { type: 'transcript', ids: ['clip-1'] }, ''],
])('names the shots whose new picture was not seen by %s', (_, op, note) => {
  expect(updatedNote(then, now, episode, op)).toBe(note)
})
