/** A film's cut beside its storyboard and the cards of its shots, on the real bus with the app's commands. */
import { describe, expect, it } from 'vitest'
import { card, file, recipe, setting, setup, shot, starts } from './fakeFilm'
import { filmEdit, readFilm, replaceEpisode, type Episode, type JoinedShot } from './shared/film'
import { boardOf, cutWithout, followAgain, shotRuns, storedCut, takenOut, takeShots } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import { editCut, type EditAction } from './shared/editCut'
import { withNextJoined } from './shared/shotEdits'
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
const preset = { name: '柔光', effects: [{ type: 'blur' as const, amount: 0.4 }] }
const adjustment = { ...preset, id: 'mist', start: 12, frames: 36 }
const marker = { id: 'bell', kind: 'marker' as const, name: '铃声', start: 9, frames: 1 }
const link = { id: 'intro', part: 'intro' as const, source: 'other', sourceCut: 'rough', stamp: 'x'.repeat(43), items: ['opening'] }
const directions = {
  direction: '保持长镜头',
  cast: [{ speaker: '林晚', model: 'speech', voice: 'warm' }],
  memory: [{ key: '色调', value: '暖色' }],
}
const [lin, hall] = [setting('lin', '林晚', 'character'), setting('hall', '候船室', 'place')]
/** Three shots of three seconds each, the first with a picture. */
const three = () => setup([card('picture', [file('1')])], { shots: [shot('s1', { action: '起雾' }), shot('s2'), shot('s3')] })
/** A video for shot `id`, which `account` brings in. */
const makes = (film: Film, id: string, asset: string, duration: number, account?: string, shotId = 's1') => {
  const made = card(id, [asset], shotId)
  const params = { ...made.params, results: [{ ...(made.params['results'] as object[])[0], duration }] }
  film.run('canvas.paste', { nodes: [{ key: 'one', type: made.type, position: made.position, params }], edges: [] }, account)
}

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

  it('goes on following it however it is named, sized and listened to, which anything put in it or locked ends', () => {
    /** Every other field of a cut. Of a new one somebody has to say here which it is. */
    type Edits = 'overlays' | 'adjustments' | 'sounds' | 'captions' | 'locked' | 'chapters' | 'templateLinks'
    const kept: Required<Omit<StoredCut, 'id' | 'board' | 'edited' | 'clips' | Edits>> = {
      ...directions,
      effectPresets: [preset],
      captionStyle: { color: '#FFF0BE' },
      ...{ name: '粗剪', fps: 24, width: 1080, height: 1920, language: '国语', captionSize: 5, captionHeight: 40 },
      ...{ muted: ['music'], solo: ['music'], sync: [] },
    }
    const edits: Pick<StoredCut, Edits> = {
      chapters: [marker],
      templateLinks: [link],
      adjustments: [adjustment],
      overlays: [
        {
          id: 'overlay',
          name: '雾',
          start: 3,
          lane: 1,
          source: { asset: file('1'), kind: 'image', name: '雾' },
          inFrame: 0,
          frames: 20,
          speed: 1,
          fit: 'contain',
          transition: 'cut',
          transitionFrames: 0,
          volume: 0,
        },
      ],
      sounds: [waves],
      captions: [{ id: 't1', start: 0, frames: 24, text: '起雾了' }],
      locked: ['music'],
    }
    expect(Object.keys(cutRecordSchema.shape).sort()).toEqual(
      [...Object.keys({ ...kept, ...edits }), 'board', 'edited', 'clips', 'created'].sort(),
    )
    const after = (edit: Partial<Cut>) => {
      const film = three()
      film.editCut((cut) => ({ ...cut, ...edit }))
      says(film, [shot('s2')])
      return [clips(film), film.cut().follows]
    }
    expect(after(kept)).toEqual([['s2'], true])
    for (const [key, value] of Object.entries(edits))
      expect([key, ...after({ [key]: value })]).toEqual([key, ['s1', 's2', 's3'], undefined])
  })

  it.each<[string, (cut: Cut) => Cut, (cut: Cut) => Cut]>([
    ['the order', act({ type: 'moveClip', clip: 's1', to: 2 }), act({ type: 'moveClip', clip: 's1', to: 0 })],
    ['a length', act({ type: 'rippleTrim', clip: 's1', frames: 48 }), act({ type: 'rippleTrim', clip: 's1', frames: 72 })],
    ['a sound', (cut) => ({ ...cut, sounds: [waves] }), act({ type: 'deleteSound', sound: 'waves' })],
    ['a lock', (cut) => ({ ...cut, locked: ['picture'] }), (cut) => ({ ...cut, locked: [] })],
    ['all of it', (cut) => ({ ...cut, clips: cut.clips.filter(({ id }) => id === 's1') }), act({ type: 'rippleDelete', clip: 's1' })],
  ])('follows it again when %s is taken back by an undo, and not by hand', (_, edit, back) => {
    const film = three()
    const seen = () => film.cut().clips.map(({ id, frames }) => [id, frames])
    const changes = () => {
      says(film, [shot('s3'), shot('s1'), shot('s2')])
      makes(film, 'video', file('2', 'mp4'), 5)
    }
    film.editCut(edit)
    film.undo()
    changes()
    expect(seen()).toEqual([
      ['s3', 72],
      ['s1', 120],
      ['s2', 72],
    ])
    film.editCut(edit)
    film.editCut(back)
    const before = seen()
    says(film, [shot('new'), ...film.episode().story.shots.toReversed()])
    makes(film, 'other', file('3', 'mp4'), 6, undefined, 's2')
    expect([seen(), film.cut().follows]).toEqual([before, undefined])
  })

  it('does not follow it again by what a second person undoes, once a first has taken out by hand what they put in', () => {
    const film = three()
    film.editCut((cut) => ({ ...cut, sounds: [waves] }), 'b')
    film.editCut((cut) => ({ ...cut, width: 1080 }))
    film.editCut(act({ type: 'deleteSound', sound: 'waves' }), 'b')
    film.undo()
    expect(film.cut()).toMatchObject({ width: 1920, sounds: [] })
    says(film, [shot('s3'), shot('s1')])
    expect([clips(film), film.cut().follows]).toEqual([['s1', 's2', 's3'], undefined])
  })

  it('stays empty as the last of what was put in it before there was a storyboard is taken out by hand', () => {
    const film = setup([], { shots: [] })
    film.editCut((cut) => ({ ...cut, sounds: [waves] }))
    says(film, [shot('s1')])
    film.editCut(act({ type: 'deleteSound', sound: 'waves' }))
    expect([clips(film), film.cut().follows]).toEqual([[], undefined])
    film.undo()
    film.undo()
    film.undo()
    says(film, [shot('s1')])
    expect(clips(film)).toEqual(['s1'])
  })

  it('does not follow it again as the only shot that made it another leaves', () => {
    const film = three()
    film.editCut(act({ type: 'moveClip', clip: 's2', to: 0 }))
    film.run('shot.delete', { shots: ['s2'] })
    says(film, [shot('s3'), shot('s1')])
    expect(clips(film)).toEqual(['s1', 's3'])
  })

  it('follows it again when somebody asks for that, which one undo takes back', () => {
    const film = three()
    film.editCut((cut) => ({
      ...cut,
      ...directions,
      chapters: [marker],
      templateLinks: [
        link,
        { ...link, id: 'voice', part: 'cast', items: ['林晚'] },
        { ...link, id: 'style', part: 'subtitles', items: [] },
      ],
      name: '粗剪',
      width: 1080,
      muted: ['music'],
      sounds: [waves],
      clips: cut.clips.slice(1),
      adjustments: [adjustment],
      effectPresets: [preset],
    }))
    says(film, [shot('new'), shot('s1')])
    const before = film.bus.document
    film.edit({ cuts: [followAgain(film.episode().cuts[0]!)] })
    expect(film.cut()).toMatchObject({ name: '粗剪', width: 1080, muted: ['music'], sounds: [], effectPresets: [preset] })
    expect(film.cut().adjustments).toBeUndefined()
    expect(film.cut().chapters).toBeUndefined()
    expect(film.cut()).toMatchObject({ ...directions, templateLinks: [{ id: 'voice' }, { id: 'style' }] })
    expect([clips(film), film.cut().follows]).toEqual([['new', 's1'], true])
    film.undo()
    expect(film.bus.document).toEqual(before)
  })

  it('is as long for whoever knows nothing of the models as the video asked for will be', () => {
    const waiting = card('video')
    const film = setup([{ ...waiting, params: { ...waiting.params, recipe: { ...recipe, output: 'video', duration: 8 } } }])
    film.edit({ shots: [{ id: 's1', references: [], card: 'video' }] })
    expect(film.cut().clips[0]!.frames).toBe(192)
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

  it('takes shots whose ids are in use by layers without changing those layers', () => {
    const film = three()
    const { shotId: _shot, follows: _follows, ...image } = film.cut().clips[0]!
    const overlay = { ...image, source: image.source!, id: 'extra', start: 0, lane: 1 }
    film.editCut((cut) => ({ ...cut, overlays: [overlay], adjustments: [adjustment] }))
    says(film, [shot('s1'), shot('s2'), shot('s3'), shot('extra'), shot('mist')])
    film.editCut((cut) => takeShots(film.bus.document, film.episode(), cut, NOTHING_OFFERED))
    const cut = film.cut()
    expect(cut.clips.slice(-2).map((clip) => clip.shotId)).toEqual(['extra', 'mist'])
    expect(cut.clips.at(-2)?.id).not.toBe(overlay.id)
    expect(cut.clips.at(-1)?.id).not.toBe(adjustment.id)
    expect(cut.overlays).toEqual([overlay])
    expect(cut.adjustments).toEqual([adjustment])
  })

  it('keeps a protected picture and its label when the storyboard changes and refuses a reset or an insertion before it', () => {
    const film = three()
    const { follows: _, ...pin } = film.cut().clips[0]!
    const pinned = { ...pin, protected: true } as const
    film.editCut((cut) => ({ ...cut, clips: cut.clips.toSpliced(0, 1, pinned) }))
    says(film, [shot('new'), shot('s1', { action: '放晴' }), shot('s2'), shot('s3')])
    makes(film, 'replacement', file('2', 'mp4'), 5)
    expect(film.cut().clips[0]).toEqual(pinned)
    expect(() => followAgain(film.episode().cuts[0]!)).toThrow('保护')
    expect(() => takeShots(film.bus.document, film.episode(), film.cut(), NOTHING_OFFERED)).toThrow('保护')
    expect(film.run('shot.delete', { shots: ['s1'] })).toMatchObject({ ok: false })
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

  it('keeps trims and locked versions local to each use of a shared video, even after its card is deleted', () => {
    const asset = file('2', 'mp4')
    const film = setup([card('a', [asset], 's1'), card('b', [asset], 's2')])
    const before = film.cut().clips[1]!
    film.editCut(act({ type: 'rippleTrim', clip: 's1', frames: 48 }))
    film.editCut(act({ type: 'slip', clip: 's1', frames: 12 }))
    film.editCut(act({ type: 'lockVersion', clip: 's1' }))
    expect(film.run('node.delete', { ids: ['a'] })).toMatchObject({ ok: true })
    const [locked, following] = film.cut().clips
    expect(locked).toMatchObject({ inFrame: 12, frames: 48, source: { asset, duration: 5, poster: file('f') } })
    expect(following).toEqual(before)
    expect(following?.source).toMatchObject({ asset, nodeId: 'b' })
    expect(film.episode().cuts[0]!.clips[1]).not.toHaveProperty('source')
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

  const grouped = (locked = false) => {
    const film = three()
    film.editCut((cut) => {
      const { shotId: _shot, follows: _follows, ...picture } = cut.clips[0]!
      return {
        ...cut,
        name: '粗剪',
        clips: cut.clips.map((clip) => (clip.id === 's2' ? { ...clip, group: 'scene' } : clip)),
        overlays: [{ ...picture, id: 'mist', source: picture.source!, lane: 1, start: 84, group: 'scene' }],
        captions: [{ id: 'title', text: '雾中', lane: 1, start: 80, frames: 12, group: 'scene' }],
        locked: locked ? ['captions'] : [],
      }
    })
    return film
  }

  it('carries a grouped overlay and title with the next shot when the storyboard shortens the first', () => {
    const film = grouped()
    expect(film.run('shot.setLength', { shot: 's1', seconds: 2 })).toMatchObject({ ok: true })
    expect(playedCut(film.cut())).toMatchObject({
      clips: [{ frames: 48 }, { id: 's2', start: 48 }, { start: 120 }],
      overlays: [{ id: 'mist', start: 60 }],
      captions: [{ id: 'title', start: 56 }],
    })
  })

  it('refuses the storyboard and cut change together if the displaced title is locked', () => {
    const film = grouped(true)
    const before = film.bus.document
    expect(film.run('shot.setLength', { shot: 's1', seconds: 2 })).toMatchObject({ ok: false, message: '剪辑「粗剪」的字幕轨已锁定' })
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
    const [s1] = episode().story.shots
    expect(takenOut(bus.document, episode(), (cut) => cutWithout(bus.document, cut, [s1!]))).toEqual({ clips: 1, sounds: 1, captions: 2 })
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
    const joined = [{ shot: 's2', card: 'video' }]
    expect(shots).toEqual([{ id: 's1', references: [bound('lin'), bound('hall')], card: 'one', joined }])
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

  it('has the cards that came to it since a page made it so without a connection, and none of a shot that stayed', () => {
    const came = ({ params, ...node }: ReturnType<typeof card>, shotSince: number) => ({ ...node, params: { ...params, shotSince } })
    const film = setup([came(card('one', [file('1')]), 1), came(card('two', [file('2')], 's2'), 2)], {
      shots: [shot('s1'), shot('s2'), shot('s3')],
    })
    const doc = film.bus.document
    const edit = edited(film, withNextJoined(doc, withNextJoined(doc, film.episode(), 's2').episode, 's1').episode)
    film.run('film.save', { put: edit.put.filter(({ id }) => id.startsWith('shot/')), remove: [] })
    expect([film.shows('s1')?.card, film.shows('s2')?.card]).toEqual(['one', 'two'])
    makes(film, 'late', file('3', 'mp4'), 3, 'b', 's3')
    const late = Object.keys(film.bus.document.nodes).find((id) => film.bus.document.nodes[id]!.params['name'] === 'late')
    expect(film.run('film.save', edit)).toMatchObject({ ok: true })
    expect(shotVersions(film.bus.document, 's1').map((version) => version.card)).toEqual(['one', 'two', late])
  })

  const videos = () => {
    const cards = ['1', '2', '3'].map((n) => card(n, [file(n, 'mp4')], `s${n}`))
    return setup(cards, { shots: [shot('s1'), shot('s2'), shot('s3')] })
  }
  /** What the page of a person sends who makes `change` of the episode as it is now. */
  const edited = (film: Film, { joined, ...change }: Partial<Episode> & { joined?: JoinedShot[] }) => {
    const { nodes } = film.bus.document
    const { film: from } = readFilm(nodes)
    return { ...filmEdit(from, replaceEpisode(from, { ...film.episode(), ...change }), nodes, 1), ...(joined && { joined }) }
  }
  const joining = (film: Film, id: string) => {
    const { episode, joined } = withNextJoined(film.bus.document, film.episode(), id)
    return edited(film, { ...episode, joined })
  }
  const played3 = (film: Film) => film.cut().clips.map(({ shotId, source, inFrame }) => [shotId, source?.asset, inFrame])

  it.each([
    ['before', ['b', 'a']],
    ['after', ['a', 'b']],
  ])('goes on in the cut somebody else has edited first without knowing, saved %s it, until one undo', (_, order) => {
    const film = videos()
    const edits = {
      a: joining(film, 's1'),
      b: edited(film, { cuts: [storedCut(act({ type: 'trimStart', clip: 's2', frames: 48 })(film.cut()))] }),
    }
    for (const who of order) expect(film.run('film.save', edits[who as 'a' | 'b'], who)).toMatchObject({ ok: true })
    const [one, two, three] = [file('1', 'mp4'), file('2', 'mp4'), file('3', 'mp4')]
    expect(played3(film)).toEqual([
      ['s1', one, 0],
      ['s1', two, 72],
      ['s3', three, 0],
    ])
    expect(boardOf(film.episode(), film.cut())).toEqual({ lacking: [], gone: [] })
    expect(shotRuns(film.bus.document, film.episode().story.shots[0]!, NOTHING_OFFERED).clips).toBe(2)
    // The trim can still be taken back alone, and so can the join.
    film.undo('b')
    expect(film.cut().follows).toBe(true)
    film.redo('b')
    film.undo()
    expect(played3(film)).toEqual([
      ['s1', one, 0],
      ['s2', two, 72],
      ['s3', three, 0],
    ])
  })

  type Step = (film: Film) => unknown
  const join =
    (who: string, id: string): Step =>
    (film) =>
      film.run('shot.join', { shot: id }, who)
  const undo =
    (who: string): Step =>
    (film) =>
      film.undo(who)
  const deleteCard: Step = (film) => film.run('node.delete', { ids: ['2'] }, 'b')
  /** Keeps shot 2, which somebody else has joined since, for the words one wrote in it. */
  const keepsOwn: Step = (film) => {
    const { story } = film.episode()
    return film.edit({ story: { ...story, shots: story.shots.toSpliced(1, 0, shot('s2', { action: '船来了' })) } }, 'b')
  }
  const apart = ['s1 shows 1', 's2 shows 2', 's3 shows 3']
  it.each<[string, Step[], string[]]>([
    ['whose join is undone after another to it', [join('a', 's1'), join('b', 's1'), undo('a')], ['s1 shows 1, with s3', 's2 shows 2']],
    ['whose join is undone after another to it, which then is too', [join('a', 's1'), join('b', 's1'), undo('a'), undo('b')], apart],
    [
      'whose join is undone after that of the one it came to',
      [join('a', 's2'), join('b', 's1'), undo('a')],
      ['s1 shows 1, with s2', 's3 shows 3'],
    ],
    ['whose join and that of the one it came to are undone', [join('a', 's2'), join('b', 's1'), undo('a'), undo('b')], apart],
    ['that somebody keeps for what they wrote in it', [join('a', 's1'), keepsOwn], apart],
    ['no more once whoever kept it undoes that', [join('a', 's1'), keepsOwn, undo('b')], ['s1 shows 1, with s2', 's3 shows 3']],
    ['whose card comes back after the join', [deleteCard, join('a', 's1'), undo('b')], ['s1 shows 1, with s2', 's3 shows 3']],
    ['whose card came back after a join that is undone', [deleteCard, join('a', 's1'), undo('b'), undo('a')], apart],
  ])('has its picture with it, %s', (_, steps, shown) => {
    // By itself a video shows a shot before a picture does.
    const cards = ['1', '2'].map((n) => card(n, [file(n)], `s${n}`))
    const film = setup([...cards, card('3', [file('3', 'mp4')], 's3')], { shots: [shot('s1'), shot('s2'), shot('s3')] })
    for (const step of steps) expect(step(film)).toMatchObject({ ok: true })
    const { story, shots } = film.episode()
    const says = story.shots.map(({ id }) => {
      const joined = shots.find((record) => record.id === id)?.joined?.map((one) => one.shot) ?? []
      return `${id} shows ${film.shows(id)?.card}${joined.length ? `, with ${joined.join(' and ')}` : ''}`
    })
    expect(says).toEqual(shown)
    const { nodes } = film.bus.document
    expect(['1', '2', '3'].filter((id) => !story.shots.some((one) => one.id === nodes[id]?.params['shotId']))).toEqual([])
  })

  it('has its clip again once that is undone, in a cut that was edited without knowing and once more since', () => {
    const film = videos()
    const first = edited(film, { cuts: [storedCut(act({ type: 'rippleTrim', clip: 's3', frames: 30 })(film.cut()))] })
    film.run('shot.join', { shot: 's1' })
    film.run('film.save', first, 'b')
    film.editCut(act({ type: 'rippleTrim', clip: 's3', frames: 40 }), 'b')
    expect(film.cut().clips.map(({ shotId, frames }) => [shotId, frames])).toEqual([
      ['s1', 120],
      ['s1', 120],
      ['s3', 40],
    ])
    film.undo()
    expect(film.cut().clips.map(({ shotId, follows }) => [shotId, follows])).toEqual(['s1', 's2', 's3'].map((id) => [id, true]))
  })

  it('is in one list with those joined to it before, which goes with the shot they came to', () => {
    const film = videos()
    const late = edited(film, { cuts: [storedCut(act({ type: 'setSpeed', clip: 's1', speed: 2 })(film.cut()))] })
    film.run('shot.join', { shot: 's2' })
    film.run('shot.join', { shot: 's1' })
    const joined = [
      { shot: 's2', card: '2' },
      { shot: 's3', card: '3' },
    ]
    expect(film.episode().shots).toEqual([{ id: 's1', references: [], card: '1', joined }])
    film.run('film.save', late, 'b')
    expect(played3(film)).toEqual(['1', '2', '3'].map((n) => ['s1', file(n, 'mp4'), 0]))
    film.run('shot.delete', { shots: ['s1'] })
    expect([film.episode().shots, clips(film)]).toEqual([[], []])
  })

  it('is looked for no further where a file written by hand has two shots joined to each other', () => {
    const film = videos()
    const by = (id: string, shot: string) => ({ id, references: [], joined: [{ shot }] })
    film.editCut(act({ type: 'setSpeed', clip: 's1', speed: 2 }))
    film.edit({ story: { ...film.episode().story, shots: [shot('s3')] }, shots: [by('s1', 's2'), by('s2', 's1')] })
    expect(boardOf(film.episode(), film.cut()).gone.map(({ id }) => id)).toEqual(['s1', 's2'])
  })

  /** Shots of 3 s, the second a video with its own sound taken apart, a voice, its caption and a sound that stands on it. */
  const heard = () => {
    const film = setup([card('one', [file('1')]), card('two', [file('3', 'mp4')], 's2')], {
      shots: [shot('s1'), shot('s2', { duration: '3s', held: true }), shot('s3')],
    })
    const voice = { ...sound, asset: file('4', 'wav'), duration: 2 }
    film.editCut((cut) => ({ ...cut, sounds: [{ ...waves, id: 'voice', track: 'dialogue', start: 84, frames: 36, source: voice }] }))
    film.editCut(act({ type: 'linkSound', sound: 'voice', clip: 's2' }))
    film.editCut(act({ type: 'detachAudio', clip: 's2', nextId: 'own' }))
    film.editCut(act({ type: 'trimSound', sound: 'own', frames: 24 }))
    film.editCut((cut) => ({
      ...cut,
      sounds: [...cut.sounds, { ...waves, start: 100, frames: 10 }],
      captions: [
        { id: 'said', start: 84, frames: 36, text: '船来了', soundId: 'voice' },
        { id: 'after', start: 150, frames: 20, text: '第二天' },
      ],
    }))
    return film
  }
  const played = (film: Film) => {
    const { sounds, captions } = playedCut(film.cut())
    return Object.fromEntries([...sounds, ...captions].map(({ id, start, frames }) => [id, [start, frames]]))
  }

  it('hands its clip what is heard and written over it, which is played as it was, for as long as that needs', () => {
    const film = heard()
    const [before, was] = [film.bus.document, played(film)]
    expect(was).toEqual({ voice: [84, 36], own: [72, 24], waves: [100, 10], said: [84, 36], after: [150, 20] })
    expect(film.run('shot.join', { shot: 's1' })).toMatchObject({ ok: true })
    expect(film.cut().clips.map(({ id, frames }) => [id, frames])).toEqual([
      ['s1', 120],
      ['s3', 72],
    ])
    // The next shot, with what stands on it, comes where nothing is left to hear.
    expect(played(film)).toEqual({ ...was, after: [126, 20] })
    expect(film.cut().sounds.map(({ id, start, source }) => [id, typeof start !== 'number' && start[0], source?.asset])).toEqual([
      ['voice', 's1', file('4', 'wav')],
      ['own', 's1', file('3', 'mp4')],
      ['waves', 's1', file('5', 'wav')],
    ])
    film.undo()
    expect(film.bus.document).toEqual(before)
  })

  it.each<[string, EditAction[], object[]]>([
    ['cut off at its start', [], [{ id: 's1', inFrame: 48, frames: 132 }]],
    [
      'split',
      [{ type: 'split', clip: 's1', at: 24, nextId: 's1-b' }],
      [
        { id: 's1', inFrame: 48, frames: 24 },
        { id: 's1-b', inFrame: 72, frames: 108 },
      ],
    ],
  ])('holds the last picture of a clip %s, which begins where it did, for what is heard over the other', (_, edits, now) => {
    const film = setup([], { shots: [shot('s1'), shot('s2')] })
    makes(film, 'video', file('3', 'mp4'), 5)
    film.editCut((cut) => ({ ...cut, sounds: [{ ...waves, start: 192 }] }))
    film.editCut(act({ type: 'trimStart', clip: 's1', frames: 72 }))
    for (const edit of edits) film.editCut(act(edit))
    expect(film.cut().sounds).toMatchObject([{ start: ['s2', 72] }])
    film.editCut(act({ type: 'moveSound', sound: 'waves', start: 84 }))
    film.run('shot.join', { shot: 's1' })
    expect(film.cut().clips).toMatchObject(now)
    expect(playedCut(film.cut()).sounds).toMatchObject([{ start: 84, frames: 48 }])
    const held = film.cut().clips.at(-1)!
    // It ends as the sound does, over the last picture of the file.
    expect([held.follows, held.source?.asset, shortBy(held, 24)]).toEqual([undefined, file('3', 'mp4'), 60])
  })

  it('has its clip where only that is in the cut, which goes on as it was', () => {
    const film = heard()
    film.editCut(act({ type: 'rippleDelete', clip: 's1' }))
    const was = played(film)
    film.run('shot.join', { shot: 's1' })
    expect(film.cut().clips).toMatchObject([{ id: 's2', shotId: 's1', source: { asset: file('3', 'mp4') } }, { id: 's3' }])
    expect([played(film), boardOf(film.episode(), film.cut())]).toEqual([was, { lacking: [], gone: [] }])
  })
})
