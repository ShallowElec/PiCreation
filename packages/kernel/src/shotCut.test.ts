/** A film's cut beside its storyboard and the cards of its shots, on the real bus with the app's commands. */
import { describe, expect, it } from 'vitest'
import { card, file, setup, shot } from './fakeFilm'
import { boardOf, storedCut, takeShots } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import { editCut, type EditAction } from './shared/editCut'
import type { StoryShot } from './shared/story'
import { cutRecordSchema, playedCut, shortBy, type Cut, type FilmSource, type StoredCut } from './shared/timeline'

type Film = ReturnType<typeof setup>
const act = (action: EditAction) => (cut: Cut) => editCut(cut, action)
const clips = (film: Film, at = 0) => film.cut(at).clips.map(({ id }) => id)
const says = (film: Film, shots: StoryShot[], account?: string) => film.edit({ story: { ...film.episode().story, shots } }, account)
const sound: FilmSource = { asset: file('5', 'wav'), kind: 'audio', name: '海浪', duration: 60 }
const waves = {
  id: 'waves',
  start: 80,
  frames: 48,
  track: 'ambience' as const,
  source: sound,
  inFrame: 0,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
}
/** Three shots of three seconds each, the first with a picture. */
const three = () => setup([card('picture', [file('1')])], { shots: [shot('s1', { action: '起雾' }), shot('s2'), shot('s3')] })

describe('a cut nobody has edited', () => {
  it('has the shots of the storyboard as they are by now, and is not stored', () => {
    const film = three()
    expect(film.cut().clips).toMatchObject([
      { id: 's1', shotId: 's1', name: '起雾', source: { asset: file('1') }, frames: 72, fit: 'cover' },
      { id: 's2', name: '空镜头', frames: 72 },
      { id: 's3' },
    ])
    says(film, [shot('new', { duration: '2' }), shot('s3', { action: '灯灭' }), shot('s1')])
    expect(film.cut().clips.map(({ id, name, frames }) => [id, name, frames])).toEqual([
      ['new', '空镜头', 48],
      ['s3', '灯灭', 72],
      ['s1', 'picture', 72],
    ])
    expect(Object.keys(film.bus.document.nodes).filter((id) => id.startsWith('cut/'))).toEqual([])
  })

  it('goes on following it once its size is set, which any other edit ends', () => {
    /** Every field of a cut that says something else than which shots it took. A new one counts as an edit too. */
    const edits: Required<Omit<StoredCut, 'id' | 'name' | 'fps' | 'width' | 'height' | 'board' | 'clips'>> = {
      sounds: [waves],
      captions: [{ id: 't1', start: 0, frames: 24, text: '起雾了' }],
      locked: ['music'],
      muted: ['music'],
      solo: ['music'],
      sync: [],
      language: '国语',
      captionSize: 5,
    }
    expect(Object.keys(cutRecordSchema.shape).sort()).toEqual(
      [...Object.keys(edits), 'name', 'fps', 'width', 'height', 'board', 'clips', 'created'].sort(),
    )
    for (const edit of [{ width: 1080, height: 1920 }, ...Object.entries(edits).map(([key, value]) => ({ [key]: value }))]) {
      const film = three()
      film.editCut((cut) => ({ ...cut, ...edit }))
      says(film, [shot('s2')])
      expect([Object.keys(edit), clips(film)]).toEqual([Object.keys(edit), 'width' in edit ? ['s2'] : ['s1', 's2', 's3']])
    }
  })

  it('follows it again once every edit of it is taken back, by itself or by hand', () => {
    const film = three()
    film.editCut(act({ type: 'moveClip', clip: 's1', to: 2 }))
    film.editCut(act({ type: 'moveClip', clip: 's1', to: 0 }))
    says(film, [shot('s2'), shot('s1')])
    expect(clips(film)).toEqual(['s2', 's1'])
  })
})

describe('a cut somebody has edited', () => {
  it('keeps its order, and is offered the shots it has not taken, but none that was taken out of it', () => {
    const film = three()
    film.editCut(act({ type: 'moveClip', clip: 's1', to: 2 }))
    film.editCut(act({ type: 'rippleDelete', clip: 's2' }))
    says(film, [shot('s1'), shot('new'), shot('s2'), shot('later')])
    expect(clips(film)).toEqual(['s3', 's1'])
    const board = () => {
      const { lacking, gone } = boardOf(film.episode(), film.cut())
      return [lacking, gone].map((items) => items.map(({ id }) => id))
    }
    expect(board()).toEqual([['new', 'later'], ['s3']])
    film.editCut((cut) => takeShots(film.bus.document, film.episode(), cut, NOTHING_OFFERED))
    // Each stands after the shot before it, and there is nothing left to take but by hand.
    expect([clips(film), board()]).toEqual([
      ['s3', 's1', 'new', 'later'],
      [[], ['s3']],
    ])
    film.editCut((cut) => takeShots(film.bus.document, film.episode(), cut, NOTHING_OFFERED, ['s2']))
    expect(clips(film)).toEqual(['s3', 's1', 'new', 's2', 'later'])
  })

  it('takes no shot while its picture is locked', () => {
    const film = three()
    film.editCut((cut) => ({ ...cut, locked: ['picture'] }))
    says(film, [shot('s1'), shot('new')])
    expect(() => takeShots(film.bus.document, film.episode(), film.cut(), NOTHING_OFFERED)).toThrow('画面轨已锁定')
  })

  it.each([
    ['before', ['b', 'a']],
    ['after', ['a', 'b']],
  ])('shows a shot someone else added just %s its first edit once that is taken back', (_, order) => {
    const film = three()
    const edits: Record<string, () => unknown> = {
      a: () => film.editCut(act({ type: 'rippleTrim', clip: 's1', frames: 24 }), 'a'),
      b: () => says(film, [shot('s1'), shot('new'), shot('s2'), shot('s3')], 'b'),
    }
    for (const who of order) edits[who]!()
    film.undo('a')
    expect(film.cut().clips.map(({ id, frames }) => [id, frames])).toEqual(['s1', 'new', 's2', 's3'].map((id) => [id, 72]))
    film.editCut(act({ type: 'rippleTrim', clip: 's2', frames: 12 }), 'a')
    film.editCut((cut) => ({ ...cut, sounds: [waves] }), 'b')
    film.undo('a')
    // The other's sound is an edit of the cut, whose clips are as they were shown.
    expect([film.cut().clips.map(({ frames }) => frames), film.cut().sounds.length]).toEqual([[72, 72, 72, 72], 1])
  })
})

describe('a clip of a shot', () => {
  const edited = () => {
    const film = three()
    film.editCut((cut) => ({ ...cut, sounds: [waves] }))
    return film
  }
  const makes = (film: Film, id: string, asset: string, duration: number, account?: string) => {
    const made = card(id, [asset])
    const params = { ...made.params, results: [{ ...(made.params['results'] as object[])[0], duration }] }
    film.run('canvas.paste', { nodes: [{ key: 'one', type: made.type, position: made.position, params }], edges: [] }, account)
  }

  it('plays the video the shot has got, at its place and length, and the picture again as it was trimmed', () => {
    const film = edited()
    makes(film, 'first', file('2', 'mp4'), 5)
    film.editCut(act({ type: 'slip', clip: 's1', frames: 20 }))
    const heard = () => playedCut(film.cut()).sounds.map(({ id, start }) => [id, start])
    const before = [film.cut().clips[0], heard()]
    expect(before).toMatchObject([{ source: { asset: file('2', 'mp4') }, inFrame: 20, frames: 72 }, [['waves', 80]]])
    makes(film, 'second', file('3', 'mp4'), 6)
    film.run('shot.use', { shot: 's1', card: 'new-2', asset: file('3', 'mp4') })
    expect(film.cut().clips[0]).toMatchObject({ source: { asset: file('3', 'mp4') }, inFrame: 0, frames: 72 })
    film.run('shot.use', { shot: 's1', card: 'new-1', asset: file('2', 'mp4') })
    expect([film.cut().clips[0], heard()]).toEqual(before)
    // Nothing of what it plays is stored with it.
    expect(film.episode().cuts[0]!.clips[0]).not.toHaveProperty('source')
  })

  it('that keeps a version goes on playing it', () => {
    const film = edited()
    film.editCut(act({ type: 'lockVersion', clip: 's1' }))
    makes(film, 'first', file('2', 'mp4'), 5)
    expect(film.cut().clips[0]!.source?.asset).toBe(file('1'))
  })

  it('goes on playing what a shot deleted since showed', () => {
    const film = edited()
    says(film, [shot('s2')])
    expect(film.cut().clips[0]).toMatchObject({ id: 's1', source: { asset: file('1') } })
  })

  it('holds the last picture of a version too short for it, and is trimmed in each by itself, whoever does it', () => {
    const film = edited()
    makes(film, 'first', file('2', 'mp4'), 2)
    expect(shortBy(film.cut().clips[0]!, 24)).toBe(24)
    film.editCut(act({ type: 'cutToSource', clip: 's1' }), 'a')
    makes(film, 'second', file('3', 'mp4'), 8, 'b')
    film.run('shot.use', { shot: 's1', card: 'new-2', asset: file('3', 'mp4') }, 'b')
    film.editCut(act({ type: 'slip', clip: 's1', frames: 30 }), 'b')
    film.undo('a')
    expect(film.cut().clips[0]).toMatchObject({ frames: 72, inFrame: 30 })
  })

  it('is as long as the whole of its video, and never a frame longer than that', () => {
    const film = three()
    makes(film, 'first', file('2', 'mp4'), 4.98)
    // Half a frame would round up to one that the file lacks.
    expect(film.cut().clips[0]!.frames).toBe(119)
    expect(storedCut(film.cut()).clips[0]).toEqual({
      ...{ id: 's1', shotId: 's1', frames: 119, speed: 1, volume: 1 },
      ...{ fit: 'cover', transition: 'cut', transitionFrames: 0 },
    })
  })
})
