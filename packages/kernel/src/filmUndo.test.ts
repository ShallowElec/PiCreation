/** People and an agent in one film, on the real bus with the app's commands: what one takes back leaves the others' work. */
import { builtinCommands, CommandBus, equal, type Invocation } from '@picreation/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { APP_NODE_TYPES } from './appManifest'
import { appCommands } from './commands'
import { NodeTypes } from './nodeTypes'
import { Project } from './project'
import type { AskRequest } from './shared/ask'
import { editCut, type EditAction } from './shared/editCut'
import { emptyEpisode, filmEdit, readFilm, replaceEpisode, type Entity, type Episode, type Film } from './shared/film'
import { followCut, storedCut } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import type { StoryDraft } from './shared/story'
import { emptyCut, playedCut, type Cut, type FilmClip, type StoredCut } from './shared/timeline'
import { keepProtectedCut, undoAsking, undoCutProblem } from './undo'

type Edit = (film: Film) => Film
const types = new NodeTypes(APP_NODE_TYPES)

/** A film that people have open on a server, each under their own account. */
function setup() {
  let time = 0
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    newId: () => 'unused',
    onListenerError: (error) => {
      throw error
    },
    check: (changes, document, historyFrom) => types.check(changes, document) ?? undoCutProblem(changes, document, historyFrom),
    holds: keepProtectedCut,
    basis: (node) => types.basis(node),
    restate: (node) => types.restate(node),
    prose: (node) => types.prose(node),
    shown: (node, document) => types.shown(node, document),
  })
  const asked: AskRequest[] = []
  /** The film `nodes` hold, each record of which its type must accept. */
  const film = (nodes = bus.document.nodes) => {
    expect(Object.values(nodes).flatMap((node) => types.validate(node) ?? [])).toEqual([])
    return readFilm(nodes).film
  }
  /** Stores an edit as the page of `account` does. */
  const edit = (account: string, change: Edit, by: Partial<Invocation> = {}) => {
    const args = filmEdit(film(), change(film()), bus.document.nodes, ++time)
    const outcome = bus.execute({ command: 'film.save', args, actor: `user:${account}`, account, ...by })
    if (!outcome.ok) throw new Error(outcome.message)
  }
  const undo = (account: string, { turn, agree = true }: { turn?: string; agree?: boolean } = {}) => {
    const ask = (request: AskRequest) => {
      asked.push(request)
      return Promise.resolve(agree ? { action: 'accept' as const, values: {} } : { action: 'decline' as const })
    }
    return undoAsking({ bus: () => bus, ask, account }, `user:${account}`, undefined, turn, bus.rev)
  }
  const redo = (account: string) => bus.redoByAccount(account, { actor: `user:${account}` })
  /** The film as the project's file holds it. */
  const reopened = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-film-undo-'))
    try {
      await (await Project.open(dir, '片子', '1.0.0')).save(bus.document)
      return film((await Project.open(dir, '片子', '1.0.0')).document.nodes)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  return { bus, asked, film, edit, undo, redo, reopened }
}

const inEpisode =
  (change: (episode: Episode) => Partial<Episode>, at = 0): Edit =>
  (film) =>
    replaceEpisode(film, { ...film.episodes[at]!, ...change(film.episodes[at]!) })
const inStory = (change: (story: StoryDraft) => Partial<StoryDraft>, at?: number) =>
  inEpisode(({ story }) => ({ story: { ...story, ...change(story) } }), at)
/** A cut none of whose clips is a shot's, as it is seen. */
const seen = (cut: StoredCut): Cut =>
  followCut({ nodes: {}, edges: {} }, { story: { title: '', script: '', shots: [] }, shots: [] }, cut, NOTHING_OFFERED)
const inCut = (change: (cut: Cut) => Partial<Cut>, at?: number) =>
  inEpisode(({ cuts: [first, ...others] }) => ({ cuts: [storedCut({ ...seen(first!), ...change(seen(first!)) }), ...others] }), at)
const inEntity =
  (change: (entity: Entity) => Partial<Entity>): Edit =>
  (film) => ({ ...film, entities: film.entities.map((entity) => ({ ...entity, ...change(entity) })) })
const newCut = (id: string, name: string) => inEpisode(({ cuts }) => ({ cuts: [...cuts, emptyCut(id, name)] }))
const added =
  (episode: Episode): Edit =>
  (film) => ({ ...film, episodes: [...film.episodes, episode] })
const changed = <T extends { id: string }>(items: T[], id: string, change: Partial<T>) =>
  items.map((item) => (item.id === id ? { ...item, ...change } : item))
const without = <T extends { id: string }>(items: T[], id: string) => items.filter((item) => item.id !== id)
const ids = (items: { id: string }[]) => items.map((item) => item.id)

const source = { asset: `${'a'.repeat(64)}.png`, kind: 'image' as const, name: '海面' }
const clip = (id: string): FilmClip => {
  return { id, name: id, inFrame: 0, frames: 24, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 }
}
/** It as the project holds it. */
const loose = (id: string) => storedCut({ ...emptyCut('cut-1'), clips: [clip(id)] }).clips[0]!
const shot = (id: string, action = '') => {
  return { id, action, number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
}
const version = (id: string) => ({ id, created: 1, notes: '', avoid: '', references: [], variant: '' })
const entity = (id: string, name: string): Entity => ({
  id,
  name,
  kind: 'character',
  current: 'v1',
  revisions: [version('v1'), version('v2')],
})
const sound = { id: 'w1', start: 0, frames: 24, track: 'dialogue' as const, source, inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 }
const caption = { id: 't1', start: 0, frames: 24, text: '起雾了' }
/** What each sound and caption of `cut` stands on, and how many frames from its start. */
const standing = (cut: Cut) => new Map([...cut.sounds, ...cut.captions].map((item) => [item.id, item.start]))

const words = (film: Film) => film.episodes.map((episode) => [episode.name, episode.story.script, episode.cuts[0]!.name])

describe('taking back an edit of a film others work in', () => {
  it('reopens a production edit and takes it back as one step without losing a later rename', async () => {
    const { edit, undo, redo, reopened } = setup()
    const open = async () => seen((await reopened()).episodes[0]!.cuts[0]!)
    const original = await open()
    const template = { id: 'intro', part: 'intro' as const, source: 'other' }
    const spatial = { pan: -0.4, distance: 0.2, keys: [{ frame: 12, pan: 0.7, distance: 1 }] }
    const production = {
      direction: '海面逐渐清晰',
      memory: [{ key: '镜头', value: '手持' }],
      cast: [{ speaker: '林晚', model: 'speech', voice: 'soft', breath: 0.5, speed: 0.8, pauseMs: 300, emotion: '平静' }],
      chapters: [{ id: 'fog', name: '雾', start: 0, frames: 24, kind: 'chapter' }],
      templateLinks: [{ ...template, sourceCut: 'opening', items: ['c1', 'o1', 'w1', 't1'], stamp: 'x'.repeat(43) }],
      clips: [{ ...clip('c1'), spatial, template }],
      overlays: [{ ...clip('o1'), lane: 1, source, start: 0, spatial, template }],
      sounds: [{ ...sound, start: ['c1', 0], spatial, template }],
      captions: [
        {
          ...caption,
          start: ['c1', 0],
          template,
          timings: [{ from: 0, to: 2, start: 2, end: 13 }],
          positions: [{ frame: 3, x: 0.3, y: 0.7 }],
        },
      ],
    } satisfies Partial<Cut>
    edit(
      'a',
      inCut(() => production),
    )
    edit(
      'b',
      inCut(() => ({ name: '定剪' })),
    )
    const saved = await open()
    expect(saved).toMatchObject({ ...production, name: '定剪' })
    expect(await undo('a')).toMatchObject({ ok: true })
    expect(await open()).toEqual({ ...original, name: '定剪' })
    expect(redo('a')).toMatchObject({ ok: true })
    expect(await open()).toEqual(saved)
  })

  it('leaves an episode that someone else has written in, and every episode its own script', async () => {
    const { asked, edit, undo, redo, reopened } = setup()
    edit(
      'a',
      inStory(() => ({ script: 'A 的第一集' })),
    )
    edit('a', added(emptyEpisode('two', '夜航')))
    edit(
      'b',
      inStory(() => ({ script: 'B 的第二集' }), 1),
    )
    edit(
      'b',
      inCut(() => ({ name: '粗剪' }), 1),
    )
    const first = ['第 1 集', 'A 的第一集', '剪辑 1']
    expect(await undo('a')).toMatchObject({ ok: true })
    expect(words(await reopened())).toEqual([first, ['第 2 集', 'B 的第二集', '粗剪']])
    expect(redo('a')).toMatchObject({ ok: true })
    expect(words(await reopened())).toEqual([first, ['夜航', 'B 的第二集', '粗剪']])
    expect(asked).toEqual([])
  })

  it.each<[string, Edit, Edit]>([
    ['剪辑「预告片」', newCut('cut-2', '预告片'), inEpisode(({ cuts }) => ({ cuts: changed(cuts, 'cut-2', { clips: [loose('c1')] }) }))],
    ['设定「林晚」', (film) => ({ ...film, entities: [entity('lin', '林晚')] }), inEntity(() => ({ current: 'v2' }))],
  ])('asks before it takes away %s with what someone else put in it, and keeps it when told to', async (name, made, filled) => {
    const { asked, edit, film, undo, reopened } = setup()
    edit('a', made)
    edit('b', filled)
    const before = film()
    expect(await undo('a', { agree: false })).toMatchObject({ ok: false, code: 'declined' })
    expect(asked).toMatchObject([{ title: '撤销这一步会删掉别人之后改过的 1 处', details: [{ text: name }] }])
    expect(await reopened()).toEqual(before)
  })

  it.each<[string, Edit, Edit, object, unknown]>([
    [
      'takes one’s first line out of the script someone has gone on writing',
      inStory(() => ({ script: '第一行' })),
      inStory(({ script }) => ({ script: `${script}\n后面都是 B 写的` })),
      { ok: true, result: { kept: 0 } },
      [['第 1 集', '\n后面都是 B 写的', '剪辑 1：']],
    ],
    [
      'leaves one’s first line where someone has written into it, and says so',
      inStory(() => ({ script: '第一行' })),
      inStory(() => ({ script: '第二行' })),
      { ok: false, code: 'conflict', label: '编辑剧本' },
      [['第 1 集', '第二行', '剪辑 1：']],
    ],
    [
      'gives the first cut its name back and leaves the clip someone has put in it',
      inCut(() => ({ name: '预告片' })),
      inCut(() => ({ clips: [clip('c1')] })),
      { ok: true, result: { kept: 0 } },
      [['第 1 集', '', '剪辑 1：c1']],
    ],
    [
      'takes away the second cut and leaves the clip someone has put in the first',
      newCut('cut-2', '剪辑 2'),
      inCut(() => ({ clips: [clip('c1')] })),
      { ok: true, result: { kept: 0 } },
      [['第 1 集', '', '剪辑 1：c1']],
    ],
    [
      'takes away the second cut and leaves the first at the rate someone has given it',
      newCut('cut-2', '剪辑 2'),
      inCut(() => ({ fps: 48 })),
      { ok: true, result: { kept: 0 } },
      [['第 1 集', '', '剪辑 1：']],
    ],
    [
      'takes away the second cut and leaves the first beside the third someone has added',
      newCut('cut-2', '剪辑 2'),
      newCut('cut-3', '剪辑 3'),
      { ok: true, result: { kept: 0 } },
      [['第 1 集', '', '剪辑 1：', '剪辑 3：']],
    ],
    [
      'takes away the second episode and leaves the name someone has given the first',
      added(emptyEpisode('two', '夜航')),
      inEpisode(() => ({ name: '潮声' })),
      { ok: true, result: { kept: 0 } },
      [['潮声', '', '剪辑 1：']],
    ],
  ])('%s, without a question', async (_, a, b, outcome, left) => {
    const { asked, bus, edit, film, undo } = setup()
    edit('a', a)
    edit('b', b)
    expect(await undo('a')).toMatchObject(outcome)
    const shown = film().episodes.map(({ name, story, cuts }) => [
      name,
      story.script,
      ...cuts.map((cut) => `${cut.name}：${ids(cut.clips).join()}`),
    ])
    expect(shown).toEqual(left)
    expect(asked).toEqual([])
    // Everything was there before anyone stored it, so nothing is stored once both have taken back all they did.
    await undo('b')
    await undo('a')
    expect(bus.document.nodes).toEqual({})
  })

  /** Whose undo it is, what comes of it, and the first episode's name, script and clips after it. */
  type Undo = [person: string, outcome: object, left: [name: string, script: string, clips: Record<string, number>]]
  const typed = (words: string) => inStory(({ script }) => ({ script: script + words }))
  const rewritten = (words: string, now: string) => inStory(({ script }) => ({ script: script.replace(words, now) }))
  const [done, refused] = [
    { ok: true, result: { kept: 0 } },
    { ok: false, code: 'conflict' },
  ]

  it.each<[string, [person: string, edit: Edit][], Undo[]]>([
    [
      'words of the script someone has written into',
      [
        ['a', typed('起雾')],
        ['a', typed('了，')],
        ['b', rewritten('了，', '了吗，')],
      ],
      [
        ['a', refused, ['第 1 集', '起雾了吗，', {}]],
        ['b', done, ['第 1 集', '起雾了，', {}]],
        ['a', done, ['第 1 集', '起雾', {}]],
      ],
    ],
    [
      'what one typed after an older step, which goes back alone',
      [
        ['c', typed('海边')],
        ['a', inEpisode(() => ({ name: '潮声' }))],
        ['a', typed('起雾')],
        ['a', typed('了，')],
        ['b', rewritten('起雾了，', '灯灭了。')],
      ],
      [
        ['a', done, ['第 1 集', '海边灯灭了。', {}]],
        ['b', done, ['第 1 集', '海边起雾了，', {}]],
        ['a', done, ['第 1 集', '海边起雾', {}]],
      ],
    ],
    [
      'a clip someone has trimmed',
      [
        ['b', inCut(() => ({ clips: [clip('c1')] }))],
        ['a', inCut((cut) => editCut(cut, { type: 'rippleTrim', clip: 'c1', frames: 12 }))],
      ],
      [
        ['b', refused, ['第 1 集', '', { c1: 12 }]],
        ['a', done, ['第 1 集', '', { c1: 24 }]],
        ['b', done, ['第 1 集', '', {}]],
      ],
    ],
  ])('leaves %s, and takes it back once they have taken back theirs', async (_, edits, undos) => {
    const { edit, film, undo } = setup()
    for (const [person, change] of edits) edit(person, change)
    for (const [person, outcome, left] of undos) {
      expect(await undo(person)).toMatchObject(outcome)
      const { name, story, cuts } = film().episodes[0]!
      expect([name, story.script, Object.fromEntries(cuts[0]!.clips.map((item) => [item.id, item.frames]))]).toEqual(left)
    }
  })

  it('takes back the rest of an agent’s turn once the person has taken back what they wrote over it', async () => {
    const { bus, edit, film, undo } = setup()
    const agent = { actor: 'external:claude', turn: 't1' } as const
    edit('a', typed('起雾了，'), agent)
    edit('a', (all) => ({ ...all, entities: [entity('lin', '林晚')] }), agent)
    edit('a', rewritten('了，', '了吗，'))
    expect(await undo('a', { turn: 't1' })).toMatchObject({ ok: true, result: { kept: 1 } })
    expect(film()).toMatchObject({ episodes: [{ story: { script: '起雾了吗，' } }], entities: [] })
    // The first brings the turn back.
    for (let i = 0; i < 2; i++) await undo('a')
    expect(film().episodes[0]!.story.script).toBe('起雾了，')
    for (let i = 0; i < 2; i++) await undo('a', { turn: 't1' })
    expect(bus.document.nodes).toEqual({})
  })

  it('takes back a turn of 300 captions after 100 later edits of the clips under them', async () => {
    const { bus, film, undo } = setup()
    const write = (person: string, params: object, turn?: string) =>
      bus.execute({
        command: 'node.setParams',
        args: { id: 'cut/episode-1/cut-1', params },
        actor: `user:${person}`,
        account: person,
        ...(turn ? { turn } : {}),
      })
    const clips = Array.from({ length: 200 }, (_, i) => clip(`c${i}`))
    const captions = Array.from({ length: 300 }, (_, i) => ({ ...caption, id: `t${i}`, start: [`c${i % 200}`, 0] }))
    bus.execute({ command: 'film.save', args: filmEdit(film(), inCut(() => ({ clips }))(film()), {}, 1), actor: 'system' })
    for (const i of captions.keys()) write('a', { captions: captions.slice(0, i + 1) }, 't1')
    for (let i = 0; i < 100; i++) write('b', { clips: changed(clips, `c${i}`, { frames: 30 }) })
    expect(await undo('a')).toMatchObject({ ok: true, result: { kept: 0 } })
    expect(film().episodes[0]!.cuts[0]).toMatchObject({ captions: [], clips: changed(clips, 'c99', { frames: 30 }) })
  })

  it('still asks about a clip in a cut whose own undo was refused', async () => {
    const { asked, edit, undo } = setup()
    const inSecond = (change: Partial<StoredCut>) => inEpisode(({ cuts }) => ({ cuts: changed(cuts, 'cut-2', change) }))
    edit('a', newCut('cut-2', '预告片'))
    edit('b', inSecond({ clips: [loose('c1')] }))
    edit('c', inSecond({ fps: 48 }))
    expect(await undo('b')).toMatchObject(refused)
    await undo('c')
    expect(await undo('a', { agree: false })).toMatchObject({ code: 'declined' })
    expect(asked).toHaveLength(1)
  })

  it('brings one’s first line back beside the title someone has given the script since it was undone', async () => {
    const { bus, edit, film, undo, redo } = setup()
    edit(
      'a',
      inStory(() => ({ script: '第一行' })),
    )
    await undo('a')
    expect(bus.document.nodes).toEqual({})
    edit(
      'b',
      inStory(() => ({ title: '海边' })),
    )
    expect(redo('a')).toMatchObject({ ok: true })
    expect(film().episodes[0]!.story).toMatchObject({ title: '海边', script: '第一行' })
  })

  it('takes back only one’s last edit of a cut in which someone else has changed another clip since', async () => {
    const { edit, film, undo } = setup()
    edit(
      'a',
      inCut(() => ({ clips: [clip('c1'), clip('c2')] })),
    )
    for (const frames of [30, 40, 50])
      edit(
        'a',
        inCut(({ clips }) => ({ clips: changed(clips, 'c1', { frames }) })),
      )
    edit(
      'b',
      inCut(({ clips }) => ({ clips: changed(clips, 'c2', { frames: 99 }) })),
    )
    await undo('a')
    const frames = () => film().episodes[0]!.cuts[0]!.clips.map((item) => item.frames)
    expect(frames()).toEqual([40, 99])
    await undo('a')
    expect(frames()).toEqual([30, 99])
  })

  it.each<[string, EditAction, object]>([
    ['put a caption on the next', { type: 'addCaption', caption: { ...caption, id: 't2', start: 24 } }, { w1: 72, t1: 72, t2: 48 }],
    ['trimmed the one before it', { type: 'rippleTrim', clip: 'c0', frames: 14 }, { w1: 62, t1: 62 }],
  ])('brings a deleted clip back with every sound and caption still on its own, after someone has %s', async (_, since, starts) => {
    const { edit, film, undo } = setup()
    const clips = ['c0', 'c1', 'c2', 'c3'].map(clip)
    edit(
      'c',
      inCut(() => ({ clips, sounds: [{ ...sound, start: 72 }], captions: [{ ...caption, start: 72 }] })),
    )
    edit(
      'a',
      inCut((cut) => editCut(cut, { type: 'rippleDelete', clip: 'c1' })),
    )
    edit(
      'b',
      inCut((cut) => editCut(cut, since)),
    )
    expect(await undo('a')).toMatchObject({ ok: true, result: { kept: 0 } })
    const { sounds, captions } = playedCut(seen(film().episodes[0]!.cuts[0]!))
    expect(Object.fromEntries([...sounds, ...captions].map((item) => [item.id, item.start]))).toEqual(starts)
  })

  it.each<[string, Cut['sync'], (cut: Cut) => Partial<Cut>]>([
    [
      'moved to another clip and reworded',
      ['captions'],
      ({ captions }) => ({ captions: changed(captions, 't1', { start: 27, text: '雾散了' }) }),
    ],
    ['taken out of sync with the picture', ['captions'], () => ({ sync: [] })],
    ['brought into sync with the picture', [], () => ({ sync: ['captions'] })],
  ])('keeps a caption one has %s where someone put it since, and every other in its place', async (_, sync, change) => {
    const { edit, film, undo } = setup()
    const captions = [
      { ...caption, start: 5 },
      { ...caption, id: 't2', start: 30 },
    ]
    const was = { clips: [clip('c1'), clip('c2')], captions, sync }
    edit(
      'c',
      inCut(() => was),
    )
    edit('a', inCut(change))
    edit(
      'b',
      inCut((cut) => ({ captions: changed(cut.captions, 't1', { start: 34 }) })),
    )
    expect(await undo('a')).toMatchObject({ ok: true, result: { kept: 1 } })
    const left = seen(film().episodes[0]!.cuts[0]!)
    expect(left.sync).toEqual(sync)
    expect(playedCut(left)).toEqual(playedCut({ ...left, ...was, captions: changed(captions, 't1', { start: 34 }) }))
  })

  const act = (action: EditAction) => inCut((cut) => editCut(cut, action))
  it.each<[string, Edit]>([
    ['protected the next picture', inCut(({ clips }) => ({ clips: changed(clips, 'c2', { protected: true }) }))],
    ['locked the picture track', inCut(() => ({ locked: ['picture'] }))],
    ['locked the linked dialogue', inCut(() => ({ locked: ['dialogue'] }))],
    ['locked the linked captions', inCut(() => ({ locked: ['captions'] }))],
  ])('leaves an earlier trim alone after someone %s, until they take that back', async (_, protect) => {
    const { bus, edit, film, undo } = setup()
    edit(
      'c',
      inCut(() => ({
        clips: [clip('c1'), clip('c2')],
        sounds: [{ ...sound, start: ['c2', 0] }],
        captions: [{ ...caption, start: ['c2', 0] }],
      })),
    )
    const original = film()
    edit('a', act({ type: 'rippleTrim', clip: 'c1', frames: 12 }))
    edit('b', protect)
    const protectedEdit = bus.document
    expect(await undo('a')).toMatchObject(refused)
    expect(bus.document).toBe(protectedEdit)
    expect(await undo('b')).toMatchObject(done)
    expect(await undo('a')).toMatchObject(done)
    expect(film()).toEqual(original)
  })

  it('takes back a rename but cannot redo a trim through a later picture lock', async () => {
    const { bus, edit, film, undo, redo } = setup()
    edit(
      'c',
      inCut(() => ({ clips: [clip('c1')] })),
    )
    edit('a', act({ type: 'rippleTrim', clip: 'c1', frames: 12 }))
    expect(await undo('a')).toMatchObject(done)
    edit(
      'c',
      inCut(() => ({ name: '夜航' })),
    )
    edit(
      'b',
      inCut(() => ({ locked: ['picture'] })),
    )
    expect(await undo('c')).toMatchObject(done)
    expect(film().episodes[0]!.cuts[0]).toMatchObject({ name: '剪辑 1', locked: ['picture'] })
    const protectedEdit = bus.document
    expect(redo('a')).toMatchObject(refused)
    expect(bus.document).toBe(protectedEdit)
  })

  it('allows an explicit unlock and trim together and restores that step exactly', async () => {
    const { edit, film, undo, redo } = setup()
    edit(
      'a',
      inCut(() => ({ clips: [clip('c1')], locked: ['picture'] })),
    )
    const locked = film()
    edit(
      'b',
      inCut((cut) => editCut({ ...cut, locked: [] }, { type: 'rippleTrim', clip: 'c1', frames: 12 })),
    )
    const trimmed = film()
    expect(await undo('b')).toMatchObject(done)
    expect(film()).toEqual(locked)
    expect(redo('b')).toMatchObject(done)
    expect(film()).toEqual(trimmed)
  })

  const unlockedAndTrimmed = () => {
    const work = setup()
    work.edit(
      'a',
      inCut(() => ({ clips: [clip('c1'), clip('c2')], sounds: [{ ...sound, start: ['c2', 0] }], locked: ['picture', 'captions'] })),
    )
    work.edit(
      'b',
      inCut((cut) => editCut({ ...cut, locked: ['captions'] }, { type: 'rippleTrim', clip: 'c1', frames: 12 })),
    )
    return work
  }

  it('redoes an explicit unlock and trim beside a later rename and can take it back again', async () => {
    const { edit, film, undo, redo } = unlockedAndTrimmed()
    expect(await undo('b')).toMatchObject(done)
    edit(
      'a',
      inCut(() => ({ name: '夜航' })),
    )
    expect(redo('b')).toMatchObject(done)
    const cut = () => film().episodes[0]!.cuts[0]!
    expect(cut()).toMatchObject({ name: '夜航', locked: ['captions'], clips: [{ frames: 12 }, { id: 'c2' }] })
    expect(await undo('b')).toMatchObject(done)
    expect(cut()).toMatchObject({ name: '夜航', locked: ['picture', 'captions'], clips: [{ frames: 24 }, { id: 'c2' }] })
  })

  it.each<[string, Edit]>([
    ['a later lock on the linked dialogue', inCut(() => ({ locked: ['dialogue', 'captions'] }))],
    ['a newly protected picture', inCut(({ clips }) => ({ clips: changed(clips, 'c2', { protected: true }) }))],
  ])('cannot redo the unlock and trim through %s', async (_, protect) => {
    const { bus, edit, undo, redo } = unlockedAndTrimmed()
    expect(await undo('b')).toMatchObject(done)
    edit('a', protect)
    const protectedEdit = bus.document
    expect(redo('b')).toMatchObject(refused)
    expect(bus.document).toBe(protectedEdit)
  })

  it('cannot undo the unlock and trim through a picture lock someone put back', async () => {
    const { bus, edit, undo } = unlockedAndTrimmed()
    edit(
      'a',
      inCut(() => ({ name: '夜航', locked: ['picture', 'captions'] })),
    )
    const protectedEdit = bus.document
    expect(await undo('b')).toMatchObject(refused)
    expect(bus.document).toBe(protectedEdit)
  })

  it('keeps a version that someone protected after it was created', async () => {
    const { bus, edit, undo } = setup()
    edit('a', newCut('other', '另一版'))
    edit(
      'b',
      inEpisode(({ cuts }) => ({ cuts: changed(cuts, 'other', { clips: [{ ...loose('c1'), protected: true }] }) })),
    )
    const protectedEdit = bus.document
    expect(await undo('a')).toMatchObject(refused)
    expect(bus.document).toBe(protectedEdit)
  })

  const named = inEpisode(() => ({ name: '潮声' }))
  const mine: [string, EditAction][] = [
    ['a caption one added', { type: 'addCaption', caption: { ...caption, id: 't2', start: 60 } }],
    ['a caption one moved', { type: 'moveCaption', caption: 't1', start: 60 }],
    ['a sound one added', { type: 'addSound', sound: { ...sound, start: 60 } }],
  ]
  const [split, trim, trimStart]: EditAction[] = [
    { type: 'split', clip: 'c2', at: 6, nextId: 'c4' },
    { type: 'rippleTrim', clip: 'c1', frames: 40 },
    { type: 'trimStart', clip: 'c2', frames: 41 },
  ]
  const theirs: [string, EditAction[]][] = [
    ['split the clip under it', [split!]],
    ['put another clip under it', [{ type: 'moveClip', clip: 'c3', to: 1 }]],
    ['rolled the cut past it', [{ type: 'roll', left: 'c1', frames: 24 }]],
    ['trimmed the clip before it and split its own', [trim!, split!]],
    ['trimmed the beginning of its clip', [trimStart!]],
    [
      'slowed its clip down and trimmed the beginning of that',
      [
        { type: 'setSpeed', clip: 'c2', speed: 0.7 },
        { type: 'trimStart', clip: 'c2', frames: 60 },
      ],
    ],
  ]
  const video = { ...source, asset: `${'b'.repeat(64)}.mp4`, kind: 'video' as const }
  const files = [
    ['a still', source],
    ['a video', video],
  ] as const
  it.each(
    files.flatMap(([on, file]) => mine.flatMap(([what, own]) => theirs.map(([how, since]) => [what, on, how, file, own, since] as const))),
  )('takes back %s on %s after someone has %s, and leaves only their edit', async (_what, _on, _how, file, own, since) => {
    const [{ edit, film, undo, redo }, alone] = [setup(), setup()]
    const clips = ['c1', 'c2', 'c3'].map((id) => ({ ...clip(id), source: file, frames: 48 }))
    const start = inCut(() => ({ clips, captions: [caption] }))
    for (const page of [edit, alone.edit]) {
      page('c', start)
      page('a', named)
    }
    const before = film()
    edit('a', act(own))
    for (const action of since) for (const page of [edit, alone.edit]) page('b', act(action))
    const both = film()
    expect(await undo('a')).toMatchObject({ ok: true, result: { kept: 0 } })
    expect(film()).toEqual(alone.film())
    redo('a')
    expect(film()).toEqual(both)
    await undo('a')
    for (let i = 0; i < since.length; i++) await undo('b')
    expect(film()).toEqual(before)
  })

  it.each<[string, EditAction[], Cut['captions'][number]['start']]>([
    ['moved by a frame', [{ type: 'moveCaption', caption: 't2', start: 61 }], ['c2', 13]],
    [
      'put back at its frame after a trim of the clip under it',
      [
        { type: 'trimStart', clip: 'c2', frames: 40 },
        { type: 'moveCaption', caption: 't2', start: 60 },
      ],
      ['c2', 12],
    ],
  ])('keeps a caption one added that someone has %s', async (_, since, start) => {
    const { edit, film, undo } = setup()
    edit(
      'c',
      inCut(() => ({ clips: ['c1', 'c2'].map((id) => ({ ...clip(id), source: video, frames: 48, speed: 0.5 })) })),
    )
    edit('a', act({ type: 'addCaption', caption: { ...caption, id: 't2', start: 60 } }))
    for (const action of since) edit('b', act(action))
    expect(await undo('a')).toMatchObject({ ok: false, code: 'nothing_to_undo' })
    expect(film().episodes[0]!.cuts[0]!.captions).toMatchObject([{ start }])
  })

  it('undoes a caption over the same reversed picture after another editor trims the head', async () => {
    const { edit, undo, reopened } = setup()
    const picture = { ...clip('c1'), source: video, frames: 48, retime: { reverse: true } }
    edit(
      'c',
      inCut(() => ({ clips: [picture] })),
    )
    edit(
      'a',
      inCut(() => ({ captions: [{ ...caption, start: 12, animation: { type: 'rise' } }] })),
    )
    // Both positions show source frame 35. Only the timeline position changed.
    edit(
      'b',
      inCut(({ captions }) => ({ clips: [{ ...picture, frames: 40 }], captions: [{ ...captions[0]!, start: 4 }] })),
    )
    expect(await undo('a')).toMatchObject({ ok: true, result: { kept: 0 } })
    expect((await reopened()).episodes[0]!.cuts[0]).toMatchObject({ clips: [{ ...picture, frames: 40 }], captions: [] })
  })

  it('keeps the clip someone has linked a sound to since one moved it', async () => {
    const { edit, film, undo } = setup()
    edit(
      'c',
      inCut(() => ({ clips: ['c1', 'c2'].map(clip), sounds: [sound] })),
    )
    edit('a', act({ type: 'moveSound', sound: 'w1', start: 30 }))
    edit('b', act({ type: 'linkSound', sound: 'w1', clip: 'c2' }))
    const linked = film().episodes[0]!.cuts[0]!.sounds
    expect(await undo('a')).toMatchObject({ ok: false, code: 'nothing_to_undo' })
    expect(film().episodes[0]!.cuts[0]!.sounds).toEqual(linked)
  })

  it('makes a clip’s own sound that one let go of no own sound of the clip someone has linked it to since', async () => {
    const { edit, film, undo } = setup()
    edit(
      'c',
      inCut(() => ({ clips: ['c1', 'c2'].map((id) => ({ ...clip(id), source: video })) })),
    )
    edit('c', act({ type: 'detachAudio', clip: 'c1', nextId: 'own' }))
    edit('a', act({ type: 'unlinkSound', sound: 'own' }))
    edit('b', act({ type: 'linkSound', sound: 'own', clip: 'c2' }))
    const linked = film().episodes[0]!.cuts[0]!
    expect(await undo('a')).toMatchObject({ ok: false, code: 'conflict' })
    expect(film().episodes[0]!.cuts[0]).toEqual(linked)
  })

  it('reopens a layered cut and takes back a whole agent turn without losing the subsequent manual trim', async () => {
    const { edit, undo, reopened } = setup()
    const agent = { actor: 'external:editor', turn: 't1' } as const
    const first = { ...clip('c1'), source }
    edit(
      'a',
      inCut(() => ({ clips: [first] })),
    )
    const mask = { shape: 'ellipse' as const, x: 0.5, y: 0.3, width: 0.25, height: 0.4, keys: [{ frame: 8, x: 0.4, y: 0.5 }] }
    const preset = { name: '柔光', effects: [{ type: 'blur' as const, amount: 0.25, mask }] }
    const adjustment = { ...preset, id: 'glow', start: 5, frames: 10 }
    const overlay = {
      ...clip('badge'),
      source,
      lane: 1,
      start: 2,
      effects: preset.effects,
      blend: 'screen' as const,
      transition: 'wipe' as const,
      transitionFrames: 4,
      keyframes: [
        { frame: 0, opacity: 0 },
        { frame: 10, opacity: 1 },
      ],
    }
    edit(
      'a',
      inCut(() => ({ overlays: [overlay], adjustments: [adjustment], effectPresets: [preset] })),
      agent,
    )
    const title = { ...caption, lane: 1, style: { color: '#FFF0BE' }, animation: { type: 'credits' as const } }
    edit(
      'a',
      inCut(() => ({ captions: [title] })),
      agent,
    )
    edit(
      'a',
      inCut(() => ({ clips: [{ ...first, frames: 12 }] })),
    )
    const saved = async () => (await reopened()).episodes[0]!.cuts[0]!
    expect(await saved()).toMatchObject({ overlays: [overlay], captions: [title], adjustments: [adjustment], effectPresets: [preset] })
    expect(await undo('a', { turn: 't1' })).toMatchObject({ ok: true })
    const left = await saved()
    expect([left.clips[0]?.frames, left.overlays ?? [], left.captions, left.adjustments ?? [], left.effectPresets ?? []]).toEqual([
      12,
      [],
      [],
      [],
      [],
    ])
  })

  it('keeps direction shared across episodes, lets the author remove it and reopens the graded, protected edit and its review', async () => {
    const { edit, undo, reopened } = setup()
    const preferences = [{ id: 'look', kind: 'look' as const, text: '夜景偏冷' }]
    edit('a', (film) => ({ ...film, preferences }))
    const grade = { exposure: 0.5, temperature: -0.4, contrast: 1.1, saturation: 0.85 }
    const picture = {
      ...clip('c'),
      source,
      grade,
      protected: true as const,
      keyframes: [{ frame: 0, scale: 1.2, ease: 'smooth' as const }],
    }
    const cue = {
      id: 'cue',
      text: '过亮',
      time: 0,
      created: 1,
      cutId: 'cut-1',
      status: 'open' as const,
      author: '小派',
      assignee: '',
      finding: { code: 'light' as const, item: 'c', itemFile: source.asset, ignored: true },
    }
    edit('b', added(emptyEpisode('two', '海边')))
    edit(
      'b',
      inEpisode(() => ({ cuts: [storedCut({ ...emptyCut('cut-1'), clips: [picture] })], reviews: [cue] }), 1),
    )
    edit('a', (film) => ({ ...film, preferences: [] }))
    expect((await reopened()).preferences).toBeUndefined()
    expect(await undo('a')).toMatchObject({ ok: true })
    const film = await reopened()
    expect(film.preferences).toEqual(preferences)
    expect(film.episodes[1]).toMatchObject({ reviews: [cue], cuts: [{ clips: [picture] }] })
  })

  it('takes back the captions of an agent’s turn after the person has moved a clip under them', async () => {
    const { edit, film, undo } = setup()
    const names = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']
    const clips = names.map(clip)
    const captions = names.map((id, i) => ({ ...caption, id: `t-${id}`, start: i * 24 + 6 }))
    const start = inCut(() => ({ clips }))
    edit('a', start)
    const before = film()
    for (const each of captions) edit('a', act({ type: 'addCaption', caption: each }), { actor: 'external:claude', turn: 't1' })
    edit('a', act({ type: 'moveClip', clip: 'c1', to: 4 }))
    expect(await undo('a', { turn: 't1' })).toMatchObject({ ok: true, result: { kept: 0 } })
    expect(film().episodes[0]!.cuts[0]).toMatchObject({ clips: ['c2', 'c3', 'c4', 'c5', 'c1', 'c6'].map(clip), captions: [] })
    // The first brings the turn back.
    for (let i = 0; i < 2; i++) await undo('a')
    await undo('a', { turn: 't1' })
    expect(film()).toEqual(before)
  })

  it('says once that no edit of a cut goes back at the rate someone has given it, and takes all back once that is undone', async () => {
    const { edit, film, undo } = setup()
    const [start, rate] = [inCut(() => ({ clips: [clip('c1')] })), inCut(() => ({ fps: 48 }))]
    edit('c', start)
    edit('a', named)
    for (const frames of [20, 16, 12]) edit('a', act({ type: 'rippleTrim', clip: 'c1', frames }))
    edit('b', rate)
    expect(await undo('a')).toMatchObject(refused)
    expect(await undo('a')).toMatchObject(done)
    const [now] = film().episodes
    expect([now!.name, now!.cuts[0]!.clips[0]!.frames]).toEqual(['第 1 集', 12])
    await undo('b')
    for (const frames of [16, 20, 24]) {
      await undo('a')
      expect(film().episodes[0]!.cuts[0]!.clips).toEqual([{ ...clip('c1'), frames }])
    }
  })

  it('leaves each sound and caption the step did not move on its clip, after any mix of edits, and redoes the step', async () => {
    let checked = 0
    for (let seed = 1; seed <= 30; seed++) {
      let state = seed
      const int = (below: number) => (state = (state * 48271) % 2147483647) % below
      const pick = <T>(items: readonly T[]) => items[int(items.length)]!
      const { edit, film, undo, redo } = setup()
      const cut = () => seen(film().episodes[0]!.cuts[0]!)
      const clips = Array.from({ length: 12 }, (_, i) => clip(`c${i}`))
      const sounds = [1, 5, 9].map((i) => ({ ...sound, id: `w${i}`, start: i * 24 }))
      const captions = [2, 6, 10].map((i) => ({ ...caption, id: `t${i}`, start: i * 24 + 6 }))
      edit(
        'x',
        inCut(() => ({ clips, sounds, captions })),
      )
      const moved = { a: new Set<string>(), b: new Set<string>(), c: new Set<string>() }
      const anyone = () => pick(['a', 'b', 'c'] as const)
      for (let i = 12; i < 24; i++) {
        const [who, was, start] = [anyone(), cut(), int(300)]
        const { id, frames } = pick(was.clips.filter((item) => !item.excluded && item.frames > 1))
        const half = Math.ceil(frames / 2)
        const action = pick<EditAction>([
          { type: 'rippleDelete', clip: id },
          { type: 'rippleTrim', clip: id, frames: half },
          { type: 'exclude', clip: id },
          { type: 'split', clip: id, at: half, nextId: `c${i}` },
          { type: 'moveClip', clip: id, to: int(was.clips.length) },
          { type: 'addCaption', caption: { ...caption, id: `t${i}`, start } },
          { type: 'moveCaption', caption: pick(was.captions).id, start },
          // A deleted clip takes a sound that ends with it along.
          ...(was.sounds.length ? [{ type: 'moveSound' as const, sound: pick(was.sounds).id, start }] : []),
        ])
        const now = editCut(was, action)
        edit(
          who,
          inCut(() => now),
        )
        expect(cut()).toEqual(now)
        const before = standing(was)
        for (const [item, place] of standing(now)) if (!equal(place, before.get(item))) moved[who].add(item)
      }
      const [who, was] = [anyone(), cut()]
      await undo(who)
      const left = standing(cut())
      for (const [item, place] of standing(was)) {
        if (moved[who].has(item)) continue
        expect(left.get(item)).toEqual(place)
        checked++
      }
      redo(who)
      expect(cut()).toEqual(was)
    }
    expect(checked).toBeGreaterThan(100)
  })

  it.each<[string, Edit, Edit]>([
    [
      'at the rate one gave it, once someone has put a caption there',
      inCut(({ clips }) => ({ fps: 48, clips: clips.map((item) => ({ ...item, frames: item.frames * 2 })) })),
      inCut(({ captions }) => ({ captions: [...captions, { ...caption, id: 't2', start: 96 }] })),
    ],
    [
      'with the clip one added, once someone has put a caption there',
      inCut(({ clips }) => ({ clips: [...clips, clip('c3')] })),
      inCut(({ captions }) => ({ captions: [...captions, { ...caption, id: 't2', start: 48 }] })),
    ],
    [
      'with a caption on the sound one has tied it to, once the sound it was on is gone',
      inCut(({ sounds, captions }) => ({
        sounds: [...sounds, { ...sound, id: 'w2' }],
        captions: changed(captions, 't1', { soundId: 'w2' }),
      })),
      inCut(({ sounds }) => ({ sounds: without(sounds, 'w1') })),
    ],
  ])('leaves a cut %s, and says so', async (_, a, b) => {
    const { edit, film, undo } = setup()
    edit(
      'c',
      inCut(() => ({ clips: [clip('c1'), clip('c2')], sounds: [sound], captions: [{ ...caption, soundId: 'w1' }] })),
    )
    edit('a', a)
    edit('b', b)
    const before = film()
    expect(await undo('a')).toMatchObject({ ok: false, code: 'conflict', label: '编辑剪辑' })
    expect(film()).toEqual(before)
  })

  it('takes back an agent’s proposal, the first thing in the film, and nothing made since', async () => {
    const { asked, edit, film, undo } = setup()
    const suggestion = { id: 'g1', created: 1, by: 'external:claude', title: '', source: '', shots: [shot('s9')], notes: '' }
    edit(
      'a',
      inEpisode(() => ({ suggestions: [suggestion] })),
      { actor: 'external:claude', turn: 't1' },
    )
    edit(
      'a',
      inCut(() => ({ name: '第三版粗剪' })),
    )
    edit('a', (all) => ({ ...all, entities: [entity('lin', '林晚')] }))
    edit('a', added(emptyEpisode('two', '归港')))
    const { episodes, entities } = film()
    expect(await undo('a', { turn: 't1' })).toMatchObject({ ok: true })
    const { suggestions: _, ...first } = episodes[0]!
    expect(film()).toEqual({ episodes: [first, episodes[1]], entities, materials: [] })
    expect(asked).toEqual([])
  })

  const start: Edit = (film) => ({
    episodes: [
      {
        ...film.episodes[0]!,
        story: { title: '海边', script: '灯塔亮了。', shots: [shot('s1'), shot('s2')] },
        history: [],
        suggestions: [{ id: 'g1', created: 1, by: 'external:claude', title: '', source: '', shots: [shot('s3')], notes: '' }],
        cuts: [
          storedCut({
            ...emptyCut('cut-1'),
            clips: [clip('c1'), clip('c2')],
            sounds: [sound],
            captions: [{ ...caption, soundId: 'w1' }],
          }),
        ],
        shots: [{ id: 's1', references: [] }],
        reviews: [{ id: 'n1', cutId: 'cut-1', created: 1, time: 0, text: '太暗', author: 'a', assignee: '', status: 'open' }],
      },
    ],
    entities: [entity('lin', '林晚')],
    materials: [{ id: 'm1', source, tags: [], collection: '', origin: '', created: 1 }],
  })

  it.each<[string, Edit, Edit, (film: Film, episode: Episode) => unknown, unknown]>([
    [
      'a rewritten script, under a shot described since',
      inStory(() => ({ script: 'A 的剧本' })),
      inStory(({ shots }) => ({ shots: changed(shots, 's1', { action: 'B' }) })),
      (_, { story }) => [story.script, story.shots.map((s) => s.action)],
      ['灯塔亮了。', ['B', '']],
    ],
    [
      'a new shot, under one added after it',
      inStory(({ shots }) => ({ shots: [...shots, shot('s4')] })),
      inStory(({ shots }) => ({ shots: [...shots, shot('s5')] })),
      (_, { story }) => ids(story.shots),
      ['s1', 's2', 's5'],
    ],
    [
      'a new shot someone has described since, which stays whole',
      inStory(({ shots }) => ({ shots: [shot('s4'), ...shots] })),
      inStory(({ shots }) => ({ shots: changed(shots, 's4', { action: 'B' }) })),
      (_, { story }) => story.shots.map((s) => [s.id, s.action]),
      [
        ['s4', 'B'],
        ['s1', ''],
        ['s2', ''],
      ],
    ],
    [
      'an accepted proposal, under a script rewritten since',
      inEpisode(({ story, suggestions }) => ({
        story: { ...story, shots: [...story.shots, ...suggestions![0]!.shots] },
        suggestions: [],
      })),
      inStory(() => ({ script: 'B 的剧本' })),
      (_, { story, suggestions }) => [story.script, ids(story.shots), ids(suggestions!)],
      ['B 的剧本', ['s1', 's2'], ['g1']],
    ],
    [
      'a deleted clip, under another trimmed since',
      inCut((cut) => editCut(cut, { type: 'rippleDelete', clip: 'c1' })),
      inCut((cut) => editCut(cut, { type: 'rippleTrim', clip: 'c2', frames: 12 })),
      (_, { cuts: [cut] }) => [cut!.clips.map((c) => c.frames), ...standing(seen(cut!))],
      [
        [24, 12],
        ['w1', ['c1', 0]],
        ['t1', ['w1', 0]],
      ],
    ],
    [
      'a new character someone has given a shot since',
      (film) => ({ ...film, entities: [...film.entities, entity('sea', '海')] }),
      inEpisode(({ shots }) => ({ shots: changed(shots, 's1', { references: [{ entityId: 'sea', revisionId: 'v1' }] }) })),
      ({ entities }, { shots }) => [ids(entities), shots[0]!.references],
      [['lin'], []],
    ],
    [
      'a character’s version in use, when the one used before is gone since: the character stays as it is',
      inEntity(() => ({ current: 'v2' })),
      inEntity(({ revisions }) => ({ revisions: without(revisions, 'v1') })),
      ({ entities }) => [entities[0]!.current, ids(entities[0]!.revisions)],
      ['v2', ['v2']],
    ],
    [
      'a deleted version of a character, under a new name',
      inEntity(({ revisions }) => ({ revisions: without(revisions, 'v2') })),
      inEntity(() => ({ name: '林晚秋' })),
      ({ entities }) => [entities[0]!.name, ids(entities[0]!.revisions)],
      ['林晚秋', ['v1', 'v2']],
    ],
    [
      'an answered comment, reworded since',
      inEpisode(({ reviews }) => ({ reviews: changed(reviews, 'n1', { status: 'approved' }) })),
      inEpisode(({ reviews }) => ({ reviews: changed(reviews, 'n1', { text: '还是太暗' }) })),
      (_, { reviews }) => reviews.map((review) => [review.status, review.text]),
      [['open', '还是太暗']],
    ],
    [
      'the tags of a picture that someone has taken from the library since',
      (film) => ({ ...film, materials: changed(film.materials, 'm1', { tags: ['海'] }) }),
      (film) => ({ ...film, materials: [] }),
      ({ materials }) => materials,
      [],
    ],
    [
      'a saved version of the script, under another',
      inEpisode(({ story, history }) => ({ history: [...history, { id: 'h1', name: '一稿', created: 1, story }] })),
      inEpisode(({ story, history }) => ({ history: [...history, { id: 'h2', name: '二稿', created: 2, story }] })),
      (_, { history }) => ids(history),
      ['h2'],
    ],
    [
      'the episode’s name, under a new episode',
      inEpisode(() => ({ name: '潮声' })),
      added(emptyEpisode('two', '夜航')),
      ({ episodes }) => episodes.map((episode) => episode.name),
      ['第 1 集', '夜航'],
    ],
  ])('takes back %s; redone, and with the later edit undone, it stands alone', async (_, a, b, read, left) => {
    const { edit, film, undo, redo } = setup()
    edit('c', start)
    edit('a', a)
    edit('b', b)
    const both = film()
    await undo('a')
    expect(read(film(), film().episodes[0]!)).toEqual(left)
    redo('a')
    expect(film()).toEqual(both)
    await undo('b')
    const alone = setup()
    alone.edit('c', start)
    alone.edit('a', a)
    expect(film()).toEqual(alone.film())
  })
})
