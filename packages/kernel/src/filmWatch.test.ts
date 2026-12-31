import { expect, it } from 'vitest'
import { card, file, result, setup, shot, starts } from './fakeFilm'
import { seenSince, showsSince, watchFilm } from './filmWatch'
import { workOn } from './routes/film'
import type { Session } from './session'
import { NOTHING_OFFERED } from './shared/image'
import { storedCut } from './shared/followCut'
import { emptyCut } from './shared/timeline'

/**
 * A shot of one card and one shown by a card that has only the picture `from` to start from, and a card of no shot. The cut
 * `cuts[1]` plays the first shot alone.
 */
function project() {
  const { shotId: _, ...ofNoShot } = card('apart', [file('4'), file('5')]).params
  const apart = { ...card('apart'), params: ofNoShot }
  const nodes = [
    card('a', [file('1'), file('2')]),
    card('other', [file('7')]),
    card('early', [file('6')], 's2'),
    card('from', [file('3')], 's2'),
    card('b', [], 's2'),
    apart,
  ]
  const film = setup(nodes, { edges: [starts('from', 'b')] })
  const { bus, episode, cut } = film
  watchFilm(bus)
  const only = { ...emptyCut('only', '单镜'), clips: cut().clips.slice(0, 1) }
  expect(film.edit({ cuts: [...episode().cuts, storedCut(only)], shots: [{ id: 's2', card: 'b', references: [] }] }).ok).toBe(true)
  const choose = (id: string, index: number) => {
    const { ok } = film.run('image.setCurrent', { id, index })
    expect(ok).toBe(true)
  }
  const session = { bus, documentId: 'film' } as unknown as Session
  const work = (at = 1, rev = bus.rev) =>
    workOn(session, { documentId: 'film', episodeId: episode().id, cut: episode().cuts[at]!, rev }, () => NOTHING_OFFERED)
  return { ...film, choose, work }
}

const changes: [string, boolean, (p: ReturnType<typeof project>) => unknown][] = [
  ['a picture of no shot', true, ({ choose }) => choose('apart', 0)],
  ['a shot that the cut does not play', true, ({ run }) => run('edge.disconnect', { id: 'from-b' })],
  ['how the card it plays is laid out', true, ({ run }) => run('node.setParams', { id: 'a', params: { size: 300 } })],
  ['the picture it plays', true, ({ choose }) => choose('a', 0)],
  ['the card that shows the shot it plays', true, ({ run }) => run('shot.use', { shot: 's1', card: 'other', asset: file('7') })],
  ['a setting of the film', false, ({ edit }) => edit({ name: '第二集' })],
]

it.each(changes)('tells of a change of %s whether a cut still is as it was seen: %s', (_, same, change) => {
  const at = project()
  const { rev } = at.bus
  change(at)
  expect(at.bus.rev).toBeGreaterThan(rev)
  expect(seenSince(at.bus, rev, at.cut(1))).toBe(same)
})

it('knows the picture a shot starts from for what it plays, until it has its own', () => {
  const { bus, run, cut } = project()
  const { rev } = bus
  expect(run('edge.disconnect', { id: 'from-b' }).ok).toBe(true)
  expect([showsSince(bus, rev, 's2'), showsSince(bus, rev, 's1')]).toEqual([false, true])
  expect(seenSince(bus, rev, cut(0))).toBe(true)
})

it('tells an edited cut, and one that follows the storyboard, of a shot that came to last another time', () => {
  const takes = [5, 5, 2].map((duration, i) => ({ ...result(file(`${i}`, 'mp4')), duration }))
  const long = card('a')
  const { bus, run, cut, edit, episode } = setup([{ ...long, params: { ...long.params, results: takes } }], { shots: [shot('s1')] })
  watchFilm(bus)
  expect(edit({ cuts: [...episode().cuts, storedCut({ ...cut(), id: 'edited', edited: true })] }).ok).toBe(true)
  const { rev } = bus
  const same = (index: number) => {
    expect(run('image.setCurrent', { id: 'a', index }).ok).toBe(true)
    return [0, 1].map((at) => seenSince(bus, rev, cut(at)))
  }
  expect([same(1), same(2)]).toEqual([
    [true, true],
    [false, false],
  ])
})

it.each(changes)('goes on with a job across a change of %s: %s', (_, same, change) => {
  const at = project()
  const job = at.work()!
  const { rev } = at.bus
  change(at)
  expect([job.holds(), at.work(1, rev) !== null]).toEqual([same, same])
})

it('ends a job that read the files of the canvas once one of them is gone', () => {
  const { work, run } = project()
  const [plain, reads] = [work()!, work()!]
  expect(reads.media().length).toBeGreaterThan(0)
  expect(run('node.delete', { ids: ['apart'] }).ok).toBe(true)
  expect([plain.holds(), reads.holds()]).toEqual([true, false])
})
