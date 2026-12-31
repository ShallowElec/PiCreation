import { expect, it } from 'vitest'
import { refOf } from './creationMedia'
import { matchingFact } from './directionEvidence'
import { emptyEpisode, type Episode } from './film'
import { emptyShot } from './shotTable'
import { factsOnNewTakes, newTakes, onNewTakes, updatedNote } from './takes'
import { emptyCut, laidOut, type Cut, type FilmClip, type FilmSource } from './timeline'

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
const refused = '镜头 2 的新画面时长不同，按原画面安排的时间已不适用，请重新处理'
it.each<[string, Cut, string, string]>([
  ['a trim', edit(then, 1, { inFrame: 12, frames: 36 }), 'rework', refused],
  ['a line placed by what was heard in it', said(50), 'alignWords', refused],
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
  ['a tool that goes by the words', { type: 'transcript', ids: ['clip-1'] }, ''],
])('names the shots whose new picture was not seen by %s', (_, op, note) => {
  expect(updatedNote(then, now, episode, op)).toBe(note)
})
