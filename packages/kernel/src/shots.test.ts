/** A shot of a film, its cards on the canvas and its clips, on the real bus with the app's commands. */
import { builtinCommands, CommandBus, type EdgeRecord, type NodeRecord } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { APP_NODE_TYPES } from './appManifest'
import { appCommands } from './commands'
import { NodeTypes } from './nodeTypes'
import { emptyEpisode, filmEdit, filmId, readFilm, replaceEpisode, type Episode } from './shared/film'
import { defaultRecipe, IMAGE, OUT, readImage, runRecipe, type Offering, type Recipe, type Result } from './shared/image'
import { shotLength, withLength } from './shared/shotLength'
import { cardOfShot, shotShows, shotVersions, takesOver } from './shared/shots'
import type { StoryShot } from './shared/story'

const types = new NodeTypes(APP_NODE_TYPES)
const recipe = defaultRecipe(
  { model: 'moss', tier: 'high', width: 1024, height: 1024, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
)

const file = (digit: string, ext = 'png') => `${digit.repeat(64)}.${ext}`
/** What a run made, by the kind of its file. */
function result(asset: string): Result {
  if (asset.endsWith('.png')) return { asset, width: 1920, height: 1080 }
  if (asset.endsWith('.wav')) return { kind: 'audio', asset, width: 512, height: 128, duration: 2 }
  return { kind: 'video', asset, width: 1280, height: 720, duration: 5, poster: file('f') }
}
/** A card of shot `shotId` that shows the last of `files`. */
const card = (id: string, files: string[] = [], shotId = 's1'): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, shotId, recipe, results: files.map(result), current: Math.max(0, files.length - 1), size: 256 },
})
const starts = (from: string, to: string): EdgeRecord => ({
  id: `${from}-${to}`,
  from: { node: from, port: OUT },
  to: { node: to, port: 'first' },
})
const shot = (id: string, words: Partial<StoryShot> = {}): StoryShot => {
  const empty = { number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '' }
  return { id, action: '', ...empty, imageIds: [], ...words }
}

const setting = (id: string, name: string, kind: string, notes = ''): NodeRecord => {
  const revision = { id: 'v1', created: 1, notes, avoid: '', references: [], variant: '' }
  const params = { name, kind, current: 'v1', revisions: [revision], created: 1 }
  return { id: filmId('entity', id), type: 'entity', position: { x: 0, y: 0 }, params }
}
const lin = setting('lin', '林晚', 'character', '二十六岁，短发。')

/** A film of `shots` with `nodes` on its canvas, open to people who each have an account. */
function setup(nodes: NodeRecord[], { edges = [], shots = [shot('s1'), shot('s2')] }: { edges?: EdgeRecord[]; shots?: StoryShot[] } = {}) {
  const story: NodeRecord = {
    id: filmId('story', 'episode-1'),
    type: 'story',
    position: { x: 0, y: 0 },
    params: { title: '', script: '', shots },
  }
  const table = <T extends { id: string }>(items: T[]) => Object.fromEntries(items.map((item) => [item.id, item]))
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
    newId: () => 'unused',
    document: { nodes: table([story, ...nodes]), edges: table(edges) },
    onListenerError: (error) => {
      throw error
    },
    check: (changes, document) => types.check(changes, document),
    basis: (node) => types.basis(node),
    restate: (node) => types.restate(node),
    shown: (node, document) => types.shown(node, document),
  })
  const run = (command: string, args: unknown, account = 'a') => bus.execute({ command, args, actor: `user:${account}`, account })
  /** The first episode, each record of the document being one its type accepts. */
  const episode = () => {
    expect(Object.values(bus.document.nodes).flatMap((node) => types.validate(node) ?? [])).toEqual([])
    return readFilm(bus.document.nodes).film.episodes[0]!
  }
  const edit = (change: Partial<Episode>, account = 'a') => {
    const { film } = readFilm(bus.document.nodes)
    return run('film.save', filmEdit(film, replaceEpisode(film, { ...episode(), ...change }), bus.document.nodes, 1), account)
  }
  const undo = (account = 'a') => bus.undoByAccount(account, { actor: `user:${account}` })
  const shows = (id = 's1') => shotShows(bus.document, id)
  return { bus, run, edit, undo, episode, shows }
}

describe('what a shot shows', () => {
  const picture = card('picture', [file('1')])
  const video = card('video', [file('2', 'mp4')])
  const waiting = card('waiting')

  it.each<[string, { cards: NodeRecord[]; edges?: EdgeRecord[]; named?: string }, string | undefined]>([
    ['nothing while no card has anything to show', { cards: [waiting] }, undefined],
    ['its first video, whatever stands before it', { cards: [picture, video, card('later', [file('3', 'mp4')])] }, 'video'],
    ['its first picture while no video is there', { cards: [waiting, picture, card('later', [file('3')])] }, 'picture'],
    ['the card chosen, though it has a video', { cards: [picture, video], named: 'picture' }, 'picture'],
    [
      'the picture that the video chosen starts from, until the video is there',
      { cards: [card('before', [file('3')]), picture, waiting], edges: [starts('picture', 'waiting')], named: 'waiting' },
      'picture',
    ],
    [
      'as if none were chosen while a video chosen starts from a picture of something else',
      { cards: [card('other', [file('3')], 's2'), picture, waiting], edges: [starts('other', 'waiting')], named: 'waiting' },
      'picture',
    ],
    ['as if none were chosen once the card chosen is gone', { cards: [picture, video], named: 'gone' }, 'video'],
    [
      'as if none were chosen when the card shows another shot',
      { cards: [picture, card('other', [file('3')], 's2')], named: 'other' },
      'picture',
    ],
    ['no voice made for it', { cards: [card('voice', [file('4', 'wav')]), picture] }, 'picture'],
  ])('is %s', (_, { cards, edges = [], named }, shown) => {
    const { edit, shows } = setup(cards, { edges })
    if (named) edit({ shots: [{ id: 's1', references: [], card: named }] })
    expect(shows()?.card).toBe(shown)
  })

  it.each([
    ['picture', [card('voice', [file('4', 'wav')]), waiting, picture]],
    ['waiting', [card('voice', [file('4', 'wav')]), waiting]],
    [undefined, [card('voice', [file('4', 'wav')])]],
  ])('is found on the canvas at the card that shows it, else at one that waits to be made: %s', (id, cards) => {
    expect(cardOfShot(setup(cards).bus.document, 's1')).toBe(id)
  })

  it('stays what it was, its versions in their order, when a card of it is deleted and brought back', () => {
    const at = (node: NodeRecord, ...times: number[]) => {
      const results = times.map((at, i) => ({
        ...result(file(node.id, 'mp4')),
        asset: file(String(i + times[0]!), 'mp4'),
        made: { recipe, inputs: [], at },
      }))
      return { ...node, params: { ...node.params, results } }
    }
    const { bus, run, shows, undo } = setup([waiting, at(card('one'), 1, 7), at(card('two'), 4), card('brought', [file('9', 'mp4')])])
    const versions = () => shotVersions(bus.document, 's1').map(({ card, result }) => [card, result.asset])
    const before = [shows()?.card, versions()]
    expect(before).toEqual([
      'one',
      [
        ['one', file('1', 'mp4')],
        ['one', file('2', 'mp4')],
        ['two', file('4', 'mp4')],
        ['brought', file('9', 'mp4')],
      ],
    ])
    expect(run('node.delete', { ids: ['one'] })).toMatchObject({ ok: true })
    expect(shows()?.card).toBe('two')
    undo()
    expect([shows()?.card, versions()]).toEqual(before)
  })

  it('is what a film plays: the file, how long it runs and the card to find it on', () => {
    const { shows } = setup([video])
    const source = { asset: file('2', 'mp4'), kind: 'video', name: 'video', nodeId: 'video', width: 1280, height: 720 }
    expect(shows()?.source).toEqual({ ...source, duration: 5, poster: file('f') })
  })
})

describe('the words a card of a shot runs with', () => {
  const words = { size: '近景', action: '林晚推开门。', camera: '缓推', people: '林晚、老船长', scene: '候船室' }
  const prompted = (id: string, own: Partial<Recipe>, files: string[] = []) => {
    const { params, ...rest } = card(id, files)
    return { ...rest, params: { ...params, recipe: { ...recipe, ...own } } }
  }
  const runs = ({ bus }: ReturnType<typeof setup>, id = 'c') =>
    runRecipe(bus.document, id, readImage(bus.document.nodes[id])!.recipe!).prompt

  it.each<[string, Partial<Recipe>, string]>([
    ['of a picture are how wide it is and what happens, then who and where that does not say', {}, '近景，林晚推开门，老船长，候船室'],
    ['of a video say how the camera moves as well', { output: 'video' }, '近景，林晚推开门，缓推，老船长，候船室'],
    ['are its own while it has some', { prompt: '雾中的码头' }, '雾中的码头'],
    ['of a sound are only its own', { output: 'audio' }, ''],
  ])('%s', (_, own, prompt) => {
    expect(runs(setup([prompted('c', own)], { shots: [shot('s1', words)] }))).toBe(prompt)
  })

  it('end with what each setting bound to the shot looks like, but for a voice', () => {
    const film = setup([card('c'), lin, setting('hall', '候船室', 'place'), setting('low', '低沉', 'voice', '沙哑')], {
      shots: [shot('s1', words)],
    })
    film.edit({ shots: [{ id: 's1', references: ['lin', 'hall', 'low'].map((entityId) => ({ entityId, revisionId: 'v1' })) }] })
    expect(runs(film)).toBe('近景，林晚推开门，老船长，候船室。林晚：二十六岁，短发。')
  })

  describe('once its shot is taken out', () => {
    const story = (...shots: StoryShot[]) => ({ story: { title: '', script: '', shots } })
    const said = '近景，林晚推开门，老船长，候船室'

    it.each<[string, Partial<Recipe>, string]>([
      ['are the last its shot said, for one never made', {}, said],
      ['are for a video what its shot said of one', { output: 'video' }, '近景，林晚推开门，缓推，老船长，候船室'],
      ['are its own where it had some', { prompt: '雾中的码头' }, '雾中的码头'],
    ])('%s, and one undo has them follow it again', (_, own, prompt) => {
      const film = setup([prompted('c', own)], { shots: [shot('s1', words), shot('s2')] })
      const before = film.bus.document
      film.edit(story(shot('s2')))
      expect(runs(film)).toBe(prompt)
      film.undo()
      expect(film.bus.document).toEqual(before)
    })

    it('are the same whichever of its results it shows', () => {
      const made = (own: object, prompt: string) => ({ recipe: { ...recipe, prompt }, inputs: [], ...own })
      const film = setup([card('c')], { shots: [shot('s1', words)] })
      const results = [
        { ...result(file('1')), made: made({ ownPrompt: '雾中的码头' }, '雾中的码头') },
        { ...result(file('2')), made: made({ followed: said }, said) },
      ]
      film.run('node.setParams', { id: 'c', params: { results, current: 1 } })
      film.edit(story())
      film.run('node.setParams', { id: 'c', params: { current: 0 } })
      expect(runs(film)).toBe(said)
    })

    it('are those someone else gave the shot after whoever took it out last read it', () => {
      const film = setup([card('c')], { shots: [shot('s1', words)] })
      const { film: read } = readFilm(film.bus.document.nodes)
      const out = filmEdit(read, replaceEpisode(read, { ...film.episode(), ...story() }), film.bus.document.nodes, 1)
      film.edit(story(shot('s1', { ...words, action: '林晚关上门' })), 'b')
      film.run('film.save', out)
      expect(runs(film)).toBe('近景，林晚关上门，老船长，候船室')
    })

    it('go on following it in another episode, and in the script brought back', () => {
      const film = setup([card('c')], { shots: [shot('s1', words)] })
      const { film: read } = readFilm(film.bus.document.nodes)
      const moved = [
        { ...read.episodes[0]!, ...story() },
        { ...emptyEpisode('two', '第 2 集'), ...story(shot('s1', words)) },
      ]
      film.run('film.save', filmEdit(read, { ...read, episodes: moved }, film.bus.document.nodes, 1))
      const own = () => readImage(film.bus.document.nodes['c'])!.recipe!.prompt
      expect([own(), runs(film)]).toEqual(['', said])
      film.undo()
      film.edit(story())
      film.edit(story(shot('s1', words)))
      expect([own(), runs(film)]).toEqual(['', said])
    })
  })
})

it('a card of a shot set to just what the shot says, or added so, goes on following it', () => {
  const film = setup([card('c')], { shots: [shot('s1', { action: '林晚推开门' })] })
  const own = (id: string) => readImage(film.bus.document.nodes[id])!.recipe!.prompt
  const setTo = (prompt: string) => film.run('image.setRecipe', { id: 'c', recipe: { prompt } })
  setTo('林晚关上门')
  expect(own('c')).toBe('林晚关上门')
  setTo('林晚推开门')
  const { type, position, params } = card('d')
  const node = { key: 'd', type, position, params: { ...params, recipe: { ...recipe, prompt: '林晚推开门' } } }
  film.run('canvas.paste', { nodes: [node], edges: [] })
  expect([own('c'), own('unused')]).toEqual(['', ''])
})

describe('using a version of a shot', () => {
  const cards = [card('one', [file('1'), file('2')]), card('two', [file('3'), file('4')]), card('other', [file('5')], 's2')]
  const inUse = ({ bus }: ReturnType<typeof setup>) =>
    shotVersions(bus.document, 's1').map(({ card, result, current, inUse }) => [card, result.asset, current, inUse])

  it('shows it wherever the shot is shown, and one undo takes that back', () => {
    const film = setup(cards)
    const before = film.bus.document
    expect(inUse(film)).toEqual([
      ['one', file('1'), false, false],
      ['one', file('2'), true, true],
      ['two', file('3'), false, false],
      ['two', file('4'), true, false],
    ])
    expect(film.run('shot.use', { shot: 's1', card: 'two', asset: file('3') })).toMatchObject({ ok: true })
    expect(film.shows()?.source.asset).toBe(file('3'))
    expect(inUse(film)).toEqual([
      ['one', file('1'), false, false],
      ['one', file('2'), true, false],
      ['two', file('3'), true, true],
      ['two', file('4'), false, false],
    ])
    film.undo()
    expect(film.bus.document).toEqual(before)
  })

  it('leaves what someone else bound to the shot since when it is undone', () => {
    const film = setup([...cards, lin])
    film.run('shot.use', { shot: 's1', card: 'two', asset: file('3') })
    const references = [{ entityId: 'lin', revisionId: 'v1' }]
    film.edit({ shots: [{ id: 's1', references, card: 'two' }] }, 'b')
    film.undo()
    expect(film.episode().shots).toEqual([{ id: 's1', references }])
  })

  it.each([
    ['a file its card does not have', { shot: 's1', card: 'one', asset: file('3') }],
    ['a card of another shot', { shot: 's1', card: 'other', asset: file('5') }],
    ['a shot that is in no storyboard', { shot: 's9', card: 'one', asset: file('1') }],
  ])('refuses %s', (_, args) => {
    const film = setup(cards)
    const before = film.bus.document
    expect(film.run('shot.use', args)).toMatchObject({ ok: false, code: 'failed' })
    expect(film.bus.document).toBe(before)
  })
})

describe('a video made of what a shot shows', () => {
  const picture = card('picture', [file('1')])
  const make = ({ run }: ReturnType<typeof setup>) => {
    const params = { ...card('镜头 1').params, recipe: { ...recipe, output: 'video', duration: 5 } }
    const edges = [{ from: 'picture', to: 'new', port: 'first', fromPort: OUT }]
    const nodes = [{ key: 'new', type: IMAGE, position: { x: 0, y: 0 }, params }]
    return run('canvas.paste', { nodes, edges, use: ['new'] })
  }

  it('is what the shot shows once it is there, and one undo takes it back', () => {
    const film = setup([picture])
    const before = film.bus.document
    expect(make(film)).toMatchObject({ ok: true })
    expect(film.shows()?.card).toBe('picture')
    film.run('node.setParams', { id: 'unused', params: { results: [result(file('2', 'mp4'))] } }, 'worker')
    expect(film.shows()?.card).toBe('unused')
    film.undo('worker')
    film.undo()
    expect(film.bus.document).toEqual(before)
  })

  describe('is as long as the shot', () => {
    const offering = (takes?: 'prompt'[]): Offering => ({
      ...{ capabilities: [], loras: [], vaes: [], samplers: [], schedulers: [], controls: [] },
      models: [{ id: 'moss', name: 'MOSS', tiers: ['high'], ...(takes && { takes }) }],
    })
    const lengthOf = (film: ReturnType<typeof setup>, takes?: 'prompt'[]) =>
      shotLength(film.bus.document, film.episode().story.shots[0]!, offering(takes))
    const makes = (film: ReturnType<typeof setup>, id: string, digit: string, duration: number) =>
      film.run('node.setParams', { id, params: { results: [{ ...result(file(digit, 'mp4')), duration }] } }, 'worker')

    it('as it is set until it is there, then as it came out, and as another one is used', () => {
      const film = setup([picture, card('other')], {
        shots: [shot('s1', { duration: '4s', sound: '林晚：船要开了，我们得走了，快一点，再晚就来不及了。' })],
      })
      const seen = [lengthOf(film)]
      make(film)
      seen.push(lengthOf(film))
      film.run('image.setRecipe', { id: 'unused', recipe: { duration: 8 } })
      seen.push(lengthOf(film))
      makes(film, 'unused', '2', 8.04)
      seen.push(lengthOf(film))
      makes(film, 'other', '3', 10)
      seen.push(lengthOf(film))
      film.run('shot.use', { shot: 's1', card: 'other', asset: file('3', 'mp4') })
      seen.push(lengthOf(film))
      expect(seen.map(({ seconds, held }) => [seconds, held])).toEqual([6.5, 5, 8, 8.04, 8.04, 10].map((seconds) => [seconds, false]))
    })

    it('only once it is there, of a model that lets nobody say how long', () => {
      const film = setup([picture])
      make(film)
      expect(lengthOf(film, ['prompt']).seconds).toBe(3)
      makes(film, 'unused', '2', 5)
      expect(lengthOf(film, ['prompt']).seconds).toBe(5)
    })

    it.each(['3s', '12s'])('unless somebody typed %s', (text) => {
      const film = setup([picture], { shots: [withLength(shot('s1'), text)] })
      make(film)
      makes(film, 'unused', '2', 5)
      expect(lengthOf(film)).toMatchObject({ seconds: Number.parseInt(text), held: true })
    })
  })

  it.each<[string, { from?: string; cards?: NodeRecord[]; edges?: EdgeRecord[]; named?: string }, boolean]>([
    ['the picture the shot shows', {}, true],
    [
      'that picture again, while a video of it is being made',
      { cards: [card('video')], edges: [starts('picture', 'video')], named: 'video' },
      true,
    ],
    ['that picture again, once the shot shows a video of it', { cards: [card('video', [file('2', 'mp4')])] }, false],
    ['another picture of the shot', { from: 'other', cards: [card('other', [file('3')])] }, false],
    ['a picture of a shot that is in no storyboard', { from: 'other', cards: [card('other', [file('3')], 'gone')] }, false],
  ])('takes the shot over when it is made of %s: %s', (_, { from = 'picture', cards = [], edges = [], named }, takes) => {
    const { bus, edit } = setup([picture, ...cards], { edges })
    if (named) edit({ shots: [{ id: 's1', references: [], card: named }] })
    expect(takesOver(bus.document, 'video', [{ from, role: 'first' }])).toBe(takes)
  })
})
