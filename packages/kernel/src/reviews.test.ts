/** The comments on a film's cut, stored beside it as its page and the app's commands do. */
import { describe, expect, it } from 'vitest'
import { card, file, setup, shot } from './fakeFilm'
import { editCut, type EditAction } from './shared/editCut'
import { readFilm, replaceEpisode, type Episode, type JoinedShot } from './shared/film'
import { followAgain, storedCut } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import { filmChange, reviewFrame, reviewPlace } from './shared/reviews'
import { withNextJoined } from './shared/shotEdits'
import type { StoryShot } from './shared/story'
import { laidOut, playedCut, type Cut } from './shared/timeline'

type Film = ReturnType<typeof setup>
const act = (film: Film, ...actions: EditAction[]) => {
  for (const action of actions) expect(film.editCut((cut) => editCut(cut, action))).toMatchObject({ ok: true })
}
const says = (film: Film, shots: StoryShot[]) => film.edit({ story: { ...film.episode().story, shots } })
const follow = (film: Film) => film.edit({ cuts: film.episode().cuts.map(followAgain) })
/** A comment at the frame `frame` of the first cut, and where it is from then on. */
const comment = (film: Film, frame: number, account?: string) => {
  const review = { id: 'note', cutId: 'cut-1', created: 1, text: '太暗', author: '导演', assignee: '', status: 'open' as const }
  film.edit({ reviews: [{ ...review, ...reviewPlace(film.cut(), frame) }] }, account)
  return () => reviewFrame(film.episode().reviews[0]!, film.cut(), film.episode())
}
/** What is on the screen at the frame `frame` of `cut`: the clip, its shot, the file and which frame of that. */
const seen = (cut: Cut, frame: number) => {
  const clips = [...laidOut(cut).clips.values()].filter(({ excluded }) => !excluded)
  const clip = clips.find(({ start, frames }) => start <= frame && frame < start + frames)
  if (!clip) return undefined
  const { shotId, source, inFrame, speed } = clip
  return { id: clip.id, shotId, file: source?.asset, at: source?.kind === 'video' ? inFrame + (frame - clip.start) * speed : 0 }
}
/** A still of 3 s, a video of 5 s, another of 5 s and a shot that shows nothing yet. */
const four = () =>
  setup([card('one', [file('1')]), card('two', [file('2', 'mp4')], 's2'), card('three', [file('3', 'mp4')], 's3')], {
    shots: ['s1', 's2', 's3', 's4'].map((id) => shot(id)),
  })

/** What the page of a person sends who makes `change` of the episode as it is now. */
const edited = (film: Film, { joined, ...change }: Partial<Episode> & { joined?: JoinedShot[] }) => {
  const { film: from } = readFilm(film.bus.document.nodes)
  const to = replaceEpisode(from, { ...film.episode(), ...change })
  return { ...filmChange(film.bus.document, from, to, NOTHING_OFFERED, 1), ...(joined && { joined }) }
}

describe('a comment', () => {
  it('stays on its picture as its clip is trimmed, split and moved, slips and plays faster', () => {
    const film = four()
    const at = comment(film, 72 + 60)
    const shows = () => seen(film.cut(), at())
    expect(shows()).toEqual({ id: 's2', shotId: 's2', file: file('2', 'mp4'), at: 60 })
    act(film, { type: 'trimStart', clip: 's2', frames: 96 })
    expect([at(), shows()?.at]).toEqual([72 + 36, 60])
    act(film, { type: 'split', clip: 's2', at: 24, nextId: 's2-b' }, { type: 'moveClip', clip: 's2-b', to: 4 })
    expect([at() > 200, shows()]).toEqual([true, { id: 's2-b', shotId: 's2', file: file('2', 'mp4'), at: 60 }])
    act(film, { type: 'rippleTrim', clip: 's2-b', frames: 60 }, { type: 'slip', clip: 's2-b', frames: -6 })
    expect(shows()?.at).toBe(60)
    act(film, { type: 'setSpeed', clip: 's2-b', speed: 2 })
    expect(shows()?.at).toBe(60)
  })

  it('is so far into the still of its shot, whose halves are one, and as far into a video that has come since', () => {
    const film = four()
    const at = comment(film, 48)
    act(film, { type: 'split', clip: 's1', at: 24, nextId: 's1-b' })
    expect(at()).toBe(48)
    act(film, { type: 'moveClip', clip: 's1-b', to: 4 })
    expect(seen(film.cut(), at())?.id).toBe('s1-b')
    act(film, { type: 'rippleDelete', clip: 's1' })
    expect(seen(film.cut(), at())?.id).toBe('s1-b')
    follow(film)
    expect(at()).toBe(48)
    const video = card('video', [file('4', 'mp4')])
    film.run('canvas.paste', { nodes: [{ key: 'one', type: video.type, position: video.position, params: video.params }], edges: [] })
    expect(seen(film.cut(), at())).toMatchObject({ file: file('4', 'mp4'), at: 48 })
  })

  it.each<[string, (film: Film) => unknown]>([
    ['its shot is deleted', (film) => film.run('shot.delete', { shots: ['s2'] })],
    ['its shot is deleted from a cut that is edited', (film) => (act(film, noise), film.run('shot.delete', { shots: ['s2'] }))],
    ['its shot leaves the script', (film) => says(film, [shot('s1'), shot('s3')])],
    ['its clip is deleted', (film) => act(film, { type: 'rippleDelete', clip: 's2' })],
    ['its clip is left out', (film) => act(film, { type: 'exclude', clip: 's2' })],
  ])('stays where it was last shown as %s, and is back with that', (_, take) => {
    const film = four()
    const at = comment(film, 72 + 60)
    says(film, [shot('s1', { duration: '5' }), ...film.episode().story.shots.slice(1)])
    expect(at()).toBe(120 + 60)
    take(film)
    expect([at(), film.episode().reviews[0]!.time]).toEqual([120 + 60, 7.5])
    // What comes later is no longer about where it was.
    act(film, { type: 'rippleTrim', clip: 's1', frames: 24 })
    expect(at()).toBe(120 + 60)
    film.undo()
    film.undo()
    expect(at()).toBe(120 + 60)
    act(film, { type: 'rippleTrim', clip: 's1', frames: 24 })
    expect(at()).toBe(24 + 60)
  })
  const noise: EditAction = { type: 'setSpeed', clip: 's3', speed: 2 }

  it('on half of a split shot is on that shot in a cut that follows the storyboard again', () => {
    const film = four()
    act(film, { type: 'split', clip: 's2', at: 60, nextId: 's2-b' }, { type: 'moveClip', clip: 's2-b', to: 4 })
    const at = comment(film, seenAt(film, 's2-b') + 10)
    follow(film)
    expect([clipsOf(film), seen(film.cut(), at())]).toMatchObject([['s1', 's2', 's3', 's4'], { id: 's2', at: 70 }])
  })
  const clipsOf = (film: Film) => film.cut().clips.map(({ id }) => id)
  const seenAt = (film: Film, id: string) => laidOut(film.cut()).clips.get(id)!.start

  const waves = { asset: file('5', 'wav'), kind: 'audio' as const, name: '海浪', duration: 60 }
  const plain = { track: 'effects' as const, inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 }
  it.each<[string, EditAction[], number]>([
    ['nobody has edited, whose clip ends sooner', [], 119],
    ['with a sound behind it', [{ type: 'addSound', sound: { ...plain, id: 'waves', source: waves, start: 200, frames: 60 } }], 150],
  ])('goes to the shot its own is joined to, as far behind that as it was, in a cut %s', (_, edits, into) => {
    const film = four()
    act(film, ...edits)
    const at = comment(film, 72 + 120 + 30)
    film.run('shot.join', { shot: 's2' })
    expect([seen(film.cut(), at())?.id, at()]).toEqual(['s2', 72 + into])
    act(film, { type: 'rippleDelete', clip: 's1' })
    expect(at()).toBe(into)
  })

  it('goes no further than the clip it comes to, though another half of that has the picture', () => {
    const film = setup([card('one', [file('2', 'mp4')]), card('two', [file('1')], 's2')])
    act(film, { type: 'split', clip: 's1', at: 60, nextId: 's1-b' }, { type: 'moveClip', clip: 's1-b', to: 0 })
    const at = comment(film, 120 + 10)
    film.run('shot.join', { shot: 's1' })
    expect([clipsOf(film), at()]).toEqual([['s1-b', 's1'], 119])
  })

  const joining = (film: Film, id: string) => {
    const { episode, joined } = withNextJoined(film.bus.document, film.episode(), id)
    return edited(film, { ...episode, joined })
  }
  const orders = [
    ['before', ['b', 'a']],
    ['after', ['a', 'b']],
  ] as const

  it.each(orders)('stays on its picture where somebody else has edited the cut, saved %s its shot was joined', (_, order) => {
    const film = four()
    const at = comment(film, 72 + 60)
    const edits = { a: joining(film, 's1'), b: edited(film, { cuts: [storedCut(editCut(film.cut(), noise))] }) }
    for (const who of order) expect(film.run('film.save', edits[who], who)).toMatchObject({ ok: true })
    act(film, { type: 'rippleTrim', clip: 's1', frames: 24 })
    expect(seen(film.cut(), at())).toEqual({ id: 's2', shotId: 's1', file: file('2', 'mp4'), at: 60 })
  })

  it('made on the clip of a joined shot stays on that once the join is undone', () => {
    const film = four()
    const edits = { a: joining(film, 's1'), b: edited(film, { cuts: [storedCut(editCut(film.cut(), noise))] }) }
    for (const who of ['a', 'b'] as const) film.run('film.save', edits[who], who)
    const at = comment(film, 72 + 60, 'c')
    expect(seen(film.cut(), at())).toMatchObject({ id: 's2', shotId: 's1' })
    film.undo()
    expect(seen(film.cut(), at())).toEqual({ id: 's2', shotId: 's2', file: file('2', 'mp4'), at: 60 })
  })

  it.each(orders)('made by somebody else, saved %s its shot was joined, is at the end of the clip that came to', (_, order) => {
    const film = four()
    const note = { id: 'note', cutId: 'cut-1', created: 1, text: '太暗', author: '导演', assignee: '', status: 'open' as const }
    const edits = { a: joining(film, 's1'), b: edited(film, { reviews: [{ ...note, ...reviewPlace(film.cut(), 72 + 60) }] }) }
    for (const who of order) expect(film.run('film.save', edits[who], who)).toMatchObject({ ok: true })
    says(film, [shot('s1', { duration: '5' }), ...film.episode().story.shots.slice(1)])
    expect(reviewFrame(film.episode().reviews[0]!, film.cut(), film.episode())).toBe(119)
  })

  it.each<[string, (film: Film) => unknown, string]>([
    ['has no clip', (film) => act(film, { type: 'rippleDelete', clip: 's2' }), 's2'],
    ['shows nothing yet', (film) => film.run('node.delete', { ids: ['two'] }), 's2'],
  ])('keeps its picture as its shot is joined to one that %s', (_, make, shotId) => {
    const film = four()
    make(film)
    const at = comment(film, seenAt(film, 's3') + 30)
    film.run('shot.join', { shot: 's2' })
    expect(seen(film.cut(), at())).toMatchObject({ shotId, file: file('3', 'mp4'), at: 30 })
  })

  it('whose clip was deleted stays where that was until the shot its own is joined to has a clip again', () => {
    const film = four()
    const at = comment(film, seenAt(film, 's3') + 30)
    act(film, { type: 'rippleDelete', clip: 's3' }, { type: 'rippleDelete', clip: 's2' })
    film.run('shot.join', { shot: 's2' })
    expect([clipsOf(film), at()]).toEqual([['s1', 's4'], 72 + 120 + 30])
    follow(film)
    expect([clipsOf(film), at()]).toEqual([['s1', 's2', 's4'], 72 + 119])
  })

  it('made before it held a picture, or past the end of the film, is at its time', () => {
    const film = four()
    expect(reviewPlace(film.cut(), 9999)).toEqual({ time: 9999 / 24 })
    expect(reviewFrame({ time: 2 }, film.cut(), film.episode())).toBe(48)
  })
})

/** `cut` after `action`, or as it is where that is refused, as a trim that would leave none of a file. */
const orAsItIs = (cut: Cut, action: EditAction) => {
  try {
    return editCut(cut, action)
  } catch {
    return cut
  }
}

/** Numbers from 0 to 1 that are the same in every run (mulberry32). */
const numbers = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

it('has every shot and a comment on their pictures after any edits of two people in any order, for as long as those are there', () => {
  const did = new Set<string>()
  /** The edits after which the comment was somewhere else. */
  const wrong: string[] = []
  /** The edits after which a shot was without its picture, and nobody was told that something stayed as it is. */
  const lost: string[] = []
  for (let seed = 1; seed <= 60; seed++) {
    const random = numbers(seed)
    const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
    const film = four()
    const length = () => playedCut(film.cut()).clips.reduce((sum, { frames }) => sum + frames, 0)
    const at = comment(film, Math.floor(random() * length()), 'c')
    /** The picture the comment is on, and the shot it is of. */
    const on = seen(film.cut(), at())!
    /** The shots that were joined to another when they left the storyboard, with that. */
    const joinedTo = new Map<string, string>()
    const there = (id: string) => film.episode().story.shots.some((shot) => shot.id === id)
    const shotNow = (id: string): string => (there(id) || !joinedTo.has(id) ? id : shotNow(joinedTo.get(id)!))
    const cards = new Map(['s1', 's2', 's3', 's4'].map((id) => [id, film.shows(id)?.card]))
    let last = at()
    const steps: string[] = []
    for (let step = 1; step <= 12; step++) {
      const { clips } = film.cut()
      if (!clips.length) break
      const { shots } = film.episode().story
      const who = pick(['a', 'b'])
      /** How many values an undo said others have changed since. */
      let kept = 0
      let joins = false
      const clip = pick(clips)
      const some = 1 + Math.floor(random() * (clip.frames - 1))
      const edits: Record<string, () => EditAction | undefined> = {
        trimStart: () => ({ type: 'trimStart', clip: clip.id, frames: some }),
        trimEnd: () => ({ type: 'rippleTrim', clip: clip.id, frames: some }),
        split: () => (clip.frames > 1 ? { type: 'split', clip: clip.id, at: some, nextId: `half-${step}` } : undefined),
        move: () => ({ type: 'moveClip', clip: clip.id, to: Math.floor(random() * clips.length) }),
        delete: () => (clips.length > 1 ? { type: 'rippleDelete', clip: clip.id } : undefined),
        speed: () => ({ type: 'setSpeed', clip: clip.id, speed: pick([0.5, 1, 1.5, 2]) }),
      }
      const travels = (command: 'undo' | 'redo') => {
        const outcome = film[command](who)
        if (!outcome.ok) return
        const { label, kept: stayed } = outcome.result as { label: string; kept: number }
        kept = stayed
        joins = label === '合并镜头'
      }
      const commands: Record<string, () => unknown> = {
        join: () => {
          const index = Math.floor(random() * (shots.length - 1))
          if (shots.length > 1) film.run('shot.join', { shot: shots[index]!.id }, who)
          joins = true
        },
        // Somebody else's edit of the cut, made before the join and saved after it, unless both wrote the same.
        joinBeside: () => {
          const { nodes } = film.bus.document
          const cut = storedCut(orAsItIs(film.cut(), pick(Object.values(edits))() ?? { type: 'setSpeed', clip: clip.id, speed: 2 }))
          const late = edited(film, { cuts: [cut] })
          commands['join']!()
          if (late.put.every(({ id }) => film.bus.document.nodes[id] === nodes[id])) film.run('film.save', late, who === 'a' ? 'b' : 'a')
        },
        deleteShot: () => shots.length > 1 && film.run('shot.delete', { shots: [pick(shots).id] }, who),
        follow: () => film.edit({ cuts: film.episode().cuts.map(followAgain) }, who),
        undo: () => travels('undo'),
        redo: () => travels('redo'),
      }
      const name = pick([...Object.keys(edits), ...Object.keys(commands), 'undo', 'redo'])
      const edit = edits[name]?.()
      const before = film.bus.document
      if (edit) film.editCut((cut) => orAsItIs(cut, edit), who)
      else commands[name]?.()
      if (film.bus.document === before) continue
      did.add(name)
      steps.push(`${who} ${name}${kept ? ` (${kept})` : ''}`)
      for (const { id } of film.episode().story.shots) {
        const [had, card] = [cards.get(id), film.shows(id)?.card]
        if (had && had !== card && !kept) lost.push(`${seed}: ${steps.join(', ')}: ${id} shows ${card}`)
        cards.set(id, card)
      }
      for (const [i, { id }] of shots.entries()) {
        if (there(id)) continue
        if (joins && i > 0) joinedTo.set(id, shots[i - 1]!.id)
        else joinedTo.delete(id)
      }
      const shot = shotNow(on.shotId!)
      const cut = film.cut()
      const all = Array.from({ length: length() }, (_, frame) => seen(cut, frame)!)
      const pictures = all.filter((picture) => (on.file ? picture.file === on.file : !picture.file && picture.shotId === shot))
      const now = seen(cut, at())
      // Within a frame of its picture, or as near as what is left of that goes.
      const off = Math.min(...pictures.map((picture) => Math.abs(picture.at - on.at)))
      const isRight = pictures.length
        ? now?.file === on.file && Math.abs(now!.at - on.at) < off + 1
        : // Its shot may have another picture, as after a join. Without the shot it stays where it was.
          all.some(({ shotId }) => shotId === shot)
          ? now?.shotId === shot
          : ['undo', 'redo'].includes(name) || at() === last
      if (!isRight && !kept) wrong.push(`${seed}: ${steps.join(', ')}`)
      last = at()
    }
  }
  expect([lost, wrong, did.size]).toEqual([[], [], 12])
})
