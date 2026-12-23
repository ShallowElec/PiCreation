/** A film's cut beside its storyboard and the cards of its shots, on the real bus with the app's commands. */
import { describe, expect, it } from 'vitest'
import { card, file, setting, setup, shot, starts } from './fakeFilm'
import { boardOf, shotRuns, storedCut, takeShots } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import { editCut, type EditAction } from './shared/editCut'
import { shotVersions } from './shared/shots'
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
  track: 'effects' as const,
  source: sound,
  inFrame: 0,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
}
const [lin, hall] = [setting('lin', '林晚', 'character'), setting('hall', '候船室', 'place')]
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

describe('a shot moved in the storyboard', () => {
  const order = (film: Film) => [film.episode().story.shots.map(({ id }) => id), clips(film)]

  it('takes its clips and what lies on them along while the cut has the order of the storyboard', () => {
    const film = three()
    film.editCut(act({ type: 'split', clip: 's2', at: 30, nextId: 's2-b' }))
    film.editCut((cut) => ({ ...cut, captions: [{ id: 'said', start: 80, frames: 20, text: '船来了' }] }))
    const before = film.bus.document
    film.run('shot.move', { shot: 's2', after: 's3' })
    expect(order(film)).toEqual([
      ['s1', 's3', 's2'],
      ['s1', 's3', 's2', 's2-b'],
    ])
    expect(playedCut(film.cut()).captions[0]!.start).toBe(152)
    film.undo()
    expect(film.bus.document).toEqual(before)
    // One of its own order keeps that, and so does one whose picture is locked.
    film.editCut(act({ type: 'moveClip', clip: 's3', to: 0 }))
    film.run('shot.move', { shot: 's1', after: 's3' })
    expect(order(film)[1]).toEqual(['s3', 's1', 's2', 's2-b'])
  })

  it('leaves a cut whose picture is locked as it is', () => {
    const film = three()
    film.editCut((cut) => ({ ...cut, locked: ['picture'] }))
    film.run('shot.move', { shot: 's3', after: null })
    expect(order(film)).toEqual([
      ['s3', 's1', 's2'],
      ['s1', 's2', 's3'],
    ])
  })
})

describe('the length of a shot', () => {
  const runs = (film: Film, id = 's1') =>
    shotRuns(
      film.bus.document,
      film.episode().story.shots.find((shot) => shot.id === id)!,
      NOTHING_OFFERED,
    )

  it('is set in the storyboard alone while nobody has edited the cut, which has it then', () => {
    const film = three()
    film.run('shot.setLength', { shot: 's1', seconds: 1.5 })
    expect(film.episode().story.shots[0]).toMatchObject({ duration: '1.5s', held: true })
    expect([film.cut().clips[0]!.frames, runs(film)]).toEqual([36, { seconds: 1.5, clips: 1, inCut: false }])
  })

  it('is how long it runs in a cut somebody has edited, whose clip is trimmed as it is set', () => {
    const film = three()
    film.editCut((cut) => ({ ...cut, sounds: [waves] }))
    film.editCut(act({ type: 'rippleTrim', clip: 's1', frames: 48 }))
    const before = film.bus.document
    expect(runs(film)).toEqual({ seconds: 2, clips: 1, inCut: true })
    film.run('shot.setLength', { shot: 's1', seconds: 5 })
    // What lies on the next shot stays there.
    expect([runs(film).seconds, playedCut(film.cut()).sounds[0]!.start]).toEqual([5, 80 - 24 + 72])
    film.run('shot.setLength', { shot: 's1', seconds: null })
    expect([runs(film).seconds, film.episode().story.shots[0]]).toEqual([3, shot('s1', { action: '起雾' })])
    film.undo()
    film.undo()
    expect(film.bus.document).toEqual(before)
  })

  it('may be more than its video has, whose last picture is held', () => {
    const film = setup([card('video', [file('2', 'mp4')])])
    film.editCut((cut) => ({ ...cut, sounds: [waves] }))
    film.run('shot.setLength', { shot: 's1', seconds: 8 })
    expect(shortBy(film.cut().clips[0]!, 24)).toBe(72)
  })

  it('is not set for all the clips it has, nor under a lock, and says which cut refuses it', () => {
    const film = three()
    film.editCut((cut) => ({ ...cut, name: '粗剪', locked: ['picture'] }))
    const refused = (shot: string) => film.run('shot.setLength', { shot, seconds: 5 })
    expect(refused('s1')).toMatchObject({ ok: false, message: '剪辑「粗剪」的画面轨已锁定' })
    film.editCut((cut) => editCut({ ...cut, locked: [] }, { type: 'split', clip: 's2', at: 30, nextId: 's2-b' }))
    expect(runs(film, 's2')).toEqual({ seconds: 3, clips: 2, inCut: true })
    expect(refused('s2')).toMatchObject({ ok: false, message: '这个镜头在剪辑中有 2 个片段，请在剪辑中调整时长' })
  })
})

describe('a shot taken out of the storyboard', () => {
  /** Two shots with pictures that feed each other, the first with a voice that is heard and written out in the cut. */
  const said = () => {
    const voice = card('voice', [file('4', 'wav')])
    const film = setup([card('one', [file('1')]), card('two', [file('2')], 's2'), voice, lin], {
      edges: [starts('one', 'two')],
      shots: [shot('s1', { sound: '林晚：船来了。' }), shot('s2'), shot('s3')],
    })
    film.edit({ shots: [{ id: 's1', references: [{ entityId: 'lin', revisionId: 'v1' }], card: 'one' }] })
    const line = { ...waves, id: 'line', start: 60, track: 'dialogue' as const, source: { ...sound, asset: file('4', 'wav'), duration: 2 } }
    film.editCut((cut) => ({
      ...cut,
      sounds: [waves, line],
      captions: [
        { id: 'heard', start: 60, frames: 48, text: '船来了', soundId: 'line' },
        { id: 'written', start: 50, frames: 40, text: '船来了。' },
        { id: 'note', start: 60, frames: 30, text: '第二天' },
      ],
    }))
    return film
  }

  it('goes with its cards, their lines, its clips and what is said in it, in every cut, and comes back whole', () => {
    const film = said()
    const { episode, bus } = film
    film.edit({ cuts: [...episode().cuts, storedCut({ ...film.cut(), id: 'trailer', name: '预告' })] })
    // Its lock is of what the shot has nothing to do with.
    film.editCut((cut) => ({ ...cut, sounds: [], captions: [], clips: cut.clips.slice(1), locked: ['picture'] }), 'a', 1)
    const before = bus.document
    expect(film.run('shot.delete', { shots: ['s1'] })).toMatchObject({ ok: true })
    expect([Object.keys(bus.document.nodes), Object.keys(bus.document.edges)]).toEqual([
      expect.not.arrayContaining(['one', 'voice', 'shot/episode-1/s1']),
      [],
    ])
    expect([clips(film), clips(film, 1), film.cut().sounds, film.cut().captions]).toMatchObject([
      ...[
        ['s2', 's3'],
        ['s2', 's3'],
      ],
      [{ id: 'waves', start: ['s2', 8] }],
      [{ id: 'note', start: ['s2', 0] }],
    ])
    expect(boardOf(episode(), film.cut())).toEqual({ lacking: [], gone: [] })
    film.undo()
    expect(bus.document).toEqual(before)
    episode()
  })

  it('stays where a cut that has it is locked, which is named', () => {
    const film = said()
    film.editCut((cut) => ({ ...cut, name: '粗剪', locked: ['picture'] }))
    const before = film.bus.document
    for (const [command, args] of [
      ['shot.delete', { shots: ['s1'] }],
      ['shot.replace', { episode: 'episode-1', shots: [shot('s2')] }],
      ['shot.join', { shot: 's1' }],
    ] as const)
      expect(film.run(command, args)).toMatchObject({ ok: false, message: '剪辑「粗剪」的画面轨已锁定' })
    expect(film.bus.document).toBe(before)
  })

  it('leaves a cut nobody has edited by itself, one deleted among many as well as all of them replaced', () => {
    const film = three()
    film.run('shot.delete', { shots: ['s2'] })
    expect(clips(film)).toEqual(['s1', 's3'])
    film.run('shot.replace', { episode: 'episode-1', shots: [shot('new'), shot('s3')] })
    expect([clips(film), film.bus.document.nodes['picture']]).toEqual([['new', 's3'], undefined])
  })
})

describe('a shot joined to the one before it', () => {
  it('hands that its words, its cards with their lines and what it is bound to, each once', () => {
    const [one, video] = [card('one', [file('1')]), card('video', [file('3', 'mp4')], 's2')]
    const film = setup(
      [{ ...one, params: { ...one.params, shotSince: 1 } }, card('two', [file('2')], 's2'), video, card('later', [], 's3'), lin, hall],
      {
        edges: [starts('two', 'video')],
        shots: [shot('s1', { action: '起雾' }), shot('s2', { action: '船来了' }), shot('s3')],
      },
    )
    const bound = (id: string) => ({ entityId: id, revisionId: 'v1' })
    film.edit({
      shots: [
        { id: 's1', references: [bound('lin')] },
        { id: 's2', references: [bound('lin'), bound('hall')] },
      ],
    })
    film.editCut((cut) => ({ ...cut, sounds: [waves] }))
    const before = film.bus.document
    expect(film.run('shot.join', { shot: 's1' })).toMatchObject({ ok: true })
    const { story, shots } = film.episode()
    expect(story.shots.map(({ id, action }) => [id, action])).toEqual([
      ['s1', '起雾\n船来了'],
      ['s3', ''],
    ])
    expect(shots).toEqual([{ id: 's1', references: [bound('lin'), bound('hall')], card: 'one' }])
    // It goes on showing its picture, though the other had a video.
    expect([film.shows(), shotVersions(film.bus.document, 's1').map((version) => version.card), clips(film)]).toMatchObject([
      { card: 'one' },
      ['one', 'two', 'video'],
      ['s1', 's3'],
    ])
    expect(film.bus.document.edges).toEqual(before.edges)
    film.undo()
    expect(film.bus.document).toEqual(before)
  })
})
