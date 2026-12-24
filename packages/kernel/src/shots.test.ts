/** A shot of a film, its cards on the canvas and its clips, on the real bus with the app's commands. */
import type { EdgeRecord, NodeRecord } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { card, file, recipe, result, setting, setup, shot, starts } from './fakeFilm'
import { editCut } from './shared/editCut'
import { emptyEpisode, filmEdit, filmId, readFilm, replaceEpisode } from './shared/film'
import { IMAGE, OUT, readImage, runRecipe, type Offering, type Recipe, type Result } from './shared/image'
import { shotLength, withLength } from './shared/shotLength'
import { cardOfShot, shotVersions, takesOver } from './shared/shots'
import { shotRecipe } from './shared/shotRecipe'
import type { StoryShot } from './shared/story'

const lin = setting('lin', '林晚', 'character', '二十六岁，短发。')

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

  describe('goes by when its cards came to it', () => {
    const at = (digit: string, time: number) => ({ ...result(file(digit, 'mp4')), made: { recipe, inputs: [], at: time } })
    /** A film with a card of the shot for each of `cards`, one put there after the other. */
    const shotOf = (...cards: Result[][]) => {
      const film = setup([])
      for (const results of cards) {
        const { type, position, params } = card('镜头 1')
        film.run('canvas.paste', { nodes: [{ key: 'one', type, position, params: { ...params, results } }], edges: [] })
      }
      return film
    }

    it('whichever of their results are removed', () => {
      const film = shotOf([at('1', 10), at('3', 30)], [at('2', 20)])
      film.run('node.setParams', { id: 'new-1', params: { current: 1 } })
      film.run('image.removeResults', { id: 'new-1', assets: [file('1', 'mp4')] })
      expect(film.shows()?.card).toBe('new-1')
      expect(shotVersions(film.bus.document, 's1').map(({ result }) => result.asset)).toEqual([file('3', 'mp4'), file('2', 'mp4')])
    })

    it.each<[string, Result[]]>([
      ['none of them is made', []],
      ['one is a copy of the other', [at('1', 10)]],
    ])('when one is deleted and brought back, though %s', (_, results) => {
      const film = shotOf(results, results)
      film.run('node.delete', { ids: ['new-1'] })
      expect(cardOfShot(film.bus.document, 's1')).toBe('new-2')
      film.undo()
      expect(cardOfShot(film.bus.document, 's1')).toBe('new-1')
    })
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

  it('say nothing of a field that a table fills with 无 or a dash', () => {
    const table = { ...words, size: '-', people: '无', scene: '——' }
    expect(runs(setup([prompted('c', {})], { shots: [shot('s1', table)] }))).toBe('林晚推开门')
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

    const own = ({ bus }: ReturnType<typeof setup>, id = 'c') => readImage(bus.document.nodes[id])!.recipe!.prompt

    it.each<[string, (film: ReturnType<typeof setup>) => void, string]>([
      ['follow it again once it is back, whatever it says by then', () => undefined, ''],
      ['stay those somebody has written since', (film) => film.run('image.setRecipe', { id: 'c', recipe: { prompt: '雾' } }), '雾'],
    ])('%s', (_, meanwhile, prompt) => {
      const film = setup([card('c')], { shots: [shot('s1', { ...words, action: '林晚关上门' })] })
      film.edit(story())
      meanwhile(film)
      film.edit(story(shot('s1', words)))
      expect(own(film)).toBe(prompt)
    })

    it('stay its own where it had them, though the shot says just that when it is back', () => {
      const film = setup([prompted('c', { prompt: said })], { shots: [shot('s1', { ...words, action: '林晚关上门' })] })
      film.edit(story())
      film.edit(story(shot('s1', words)))
      expect(own(film)).toBe(said)
    })

    it('are left to cards that somebody else made of it, by an undo that takes it out, as one write of no one’s', () => {
      const film = setup([], { shots: [shot('s2')] })
      film.edit(story(shot('s2'), shot('s1', words)))
      const { type, position, params } = card('镜头 1')
      const pasted = ['one', 'two'].map((key) => ({ key, type, position, params }))
      film.run('canvas.paste', { nodes: pasted, edges: [] }, 'b')
      const before = film.bus.document
      const { rev } = film.bus
      film.undo()
      expect([film.bus.rev - rev, runs(film, 'new-1'), runs(film, 'new-2')]).toEqual([2, said, said])
      film.redo()
      expect(film.bus.document).toEqual(before)
      film.undo()
      film.undo('b')
      expect(Object.keys(film.bus.document.nodes)).toEqual([filmId('story', 'episode-1')])
    })

    it('are not given back to a card somebody emptied since, by an undo of something else', () => {
      const film = setup([card('c')], { shots: [shot('s1', words)] })
      film.edit(story())
      film.run('image.setRecipe', { id: 'c', recipe: { prompt: '' } })
      film.run('node.setParams', { id: 'c', params: { name: '码头' } })
      film.undo()
      expect(own(film)).toBe('')
      film.undo()
      expect(own(film)).toBe(said)
    })

    it('are given to a card that an undo brings back after somebody else took the shot out', () => {
      const film = setup([card('c')], { shots: [shot('s1', words)] })
      film.run('node.delete', { ids: ['c'] })
      film.edit(story(), 'b')
      film.undo()
      expect(runs(film)).toBe(said)
      film.undo('b')
      expect([own(film), runs(film)]).toEqual(['', said])
    })

    it('are not put over a prompt somebody wrote that whoever took it out has not seen', () => {
      const film = setup([card('c')], { shots: [shot('s1', words)] })
      const { rev, document } = film.bus
      const { film: read } = readFilm(document.nodes)
      const args = filmEdit(read, replaceEpisode(read, { ...film.episode(), ...story() }), document.nodes, 1)
      film.run('image.setRecipe', { id: 'c', recipe: { seed: 7 } }, 'b')
      const take = { command: 'film.save', args, actor: 'user:a' as const, baseRev: rev }
      expect(film.bus.execute(take)).toMatchObject({ ok: false, code: 'stale', by: 'user:b' })
    })

    it('go on following it in another episode, and in the script brought back', () => {
      const film = setup([card('c')], { shots: [shot('s1', words)] })
      const { film: read } = readFilm(film.bus.document.nodes)
      const moved = [
        { ...read.episodes[0]!, ...story() },
        { ...emptyEpisode('two', '第 2 集'), ...story(shot('s1', words)) },
      ]
      film.run('film.save', filmEdit(read, { ...read, episodes: moved }, film.bus.document.nodes, 1))
      expect([own(film), runs(film)]).toEqual(['', said])
      film.undo()
      film.edit(story())
      film.edit(story(shot('s1', words)))
      expect([own(film), runs(film)]).toEqual(['', said])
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
  expect([own('c'), own('new-1')]).toEqual(['', ''])
})

it.each<[string, EdgeRecord[], string]>([
  ['on its own is called what adding any other card is', [], '添加卡片'],
  ['with a line is called a paste', [{ from: 'c', to: 'd', port: 'first', fromPort: OUT }] as never, '粘贴'],
])('a card of a shot added %s', (_, edges, label) => {
  const film = setup([card('c', [file('1')])])
  const { type, position, params } = card('d')
  film.run('canvas.paste', { nodes: [{ key: 'd', type, position, params }], edges })
  expect(film.bus.undoLabelOf({ account: 'a' })).toBe(label)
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
  const make = ({ run }: ReturnType<typeof setup>, own: Partial<Recipe> = {}) => {
    const params = { ...card('镜头 1').params, recipe: { ...recipe, output: 'video', duration: 5, ...own } }
    const edges = [{ from: 'picture', to: 'new', port: 'first', fromPort: OUT }]
    const nodes = [{ key: 'new', type: IMAGE, position: { x: 0, y: 0 }, params }]
    return run('canvas.paste', { nodes, edges, use: ['new'] })
  }

  it('is what the shot shows once it is there, and one undo takes it back', () => {
    const film = setup([picture])
    const before = film.bus.document
    expect(make(film)).toMatchObject({ ok: true })
    expect(film.shows()?.card).toBe('picture')
    film.run('node.setParams', { id: 'new-1', params: { results: [result(file('2', 'mp4'))] } }, 'worker')
    expect(film.shows()?.card).toBe('new-1')
    film.undo('worker')
    film.undo()
    expect(film.bus.document).toEqual(before)
  })

  describe('is as long as the shot', () => {
    const offering = (takes?: 'prompt'[]): Offering => ({
      ...{ capabilities: [], loras: [], vaes: [], samplers: [], schedulers: [], controls: [] },
      models: [{ id: 'moss', name: 'MOSS', tiers: ['high'], ...(takes && { takes }) }],
    })
    const lengthOf = (film: ReturnType<typeof setup>, info = offering()) =>
      shotLength(film.bus.document, film.episode().story.shots[0]!, info)
    const makes = (film: ReturnType<typeof setup>, id: string, digit: string, duration: number) =>
      film.run('node.setParams', { id, params: { results: [{ ...result(file(digit, 'mp4')), duration }] } }, 'worker')

    it('as it is set until it is there, then as it came out, and as another one is used', () => {
      const film = setup([picture, card('other')], {
        shots: [shot('s1', { duration: '4s', sound: '林晚：船要开了，我们得走了，快一点，再晚就来不及了。' })],
      })
      const seen = [lengthOf(film)]
      make(film)
      seen.push(lengthOf(film))
      film.run('image.setRecipe', { id: 'new-1', recipe: { duration: 8 } })
      seen.push(lengthOf(film))
      makes(film, 'new-1', '2', 8.04)
      seen.push(lengthOf(film))
      makes(film, 'other', '3', 10)
      seen.push(lengthOf(film))
      film.run('shot.use', { shot: 's1', card: 'other', asset: file('3', 'mp4') })
      seen.push(lengthOf(film))
      expect(seen.map(({ seconds, held }) => [seconds, held])).toEqual([6.5, 5, 8, 8.04, 8.04, 10].map((seconds) => [seconds, false]))
    })

    it.each<[string, Offering]>([
      ['lets nobody say how long', offering(['prompt'])],
      ['is not on this computer, which cannot tell', { ...offering(), models: [] }],
    ])('only once it is there, of a model that %s', (_, info) => {
      const film = setup([picture])
      make(film)
      const awaited = lengthOf(film, info).seconds
      makes(film, 'new-1', '2', 5)
      expect([awaited, lengthOf(film, info).seconds]).toEqual([3, 5])
    })

    it.each([
      ['Wan', { step: 4, fps: 16 }],
      ['LTX', { step: 8, fps: 24 }],
    ])('and so is each further one, though %s makes a frame more than it is asked for', (_, { step, fps }) => {
      const film = setup([picture], { shots: [shot('s1'), shot('s2')] })
      const asked = ['2', '3', '4'].map((digit) => {
        const { duration } = shotRecipe(film.bus.document, 's1', { ...recipe, output: 'video' }, offering())
        const { ids } = (make(film, { duration }) as { result: { ids: string[] } }).result
        makes(film, ids[0]!, digit, (step * Math.round((duration * fps - 1) / step) + 1) / fps)
        return duration
      })
      expect(asked).toEqual([3, 3, 3])
      expect(lengthOf(film).seconds).toBeGreaterThan(3)
    })

    it('and, once somebody has edited the cut, as long as its clips play of one that is not trimmed yet', () => {
      const film = setup([picture])
      const asks = () => shotRecipe(film.bus.document, 's1', { ...recipe, output: 'video' }, offering()).duration
      film.editCut((cut) => editCut(cut, { type: 'rippleTrim', clip: 's1', frames: 180 }))
      film.editCut((cut) => editCut(cut, { type: 'split', clip: 's1', at: 60, nextId: 'half' }))
      expect(asks()).toBe(8)
      film.editCut((cut) => editCut(cut, { type: 'rippleDelete', clip: 'half' }))
      make(film, { duration: 3 })
      makes(film, 'new-1', '2', 49 / 16)
      film.editCut((cut) => editCut(cut, { type: 'rippleTrim', clip: 's1', frames: 73 }))
      expect(asks()).toBe(3)
    })

    it.each(['3s', '12s'])('unless somebody typed %s', (text) => {
      const film = setup([picture], { shots: [withLength(shot('s1'), text)] })
      make(film)
      makes(film, 'new-1', '2', 5)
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

describe('the people and places the words of a shot name', () => {
  const people = [
    lin,
    setting('wan', '林晚晴', 'character'),
    setting('pier', '防波堤', 'place'),
    setting('hai', '海', 'place'),
    setting('al', 'Al', 'character'),
    setting('kay', 'K.（少年）', 'character'),
  ]
  const ref = (entityId: string, revisionId = 'v1') => ({ entityId, revisionId })
  const says = (action: string, words: Partial<StoryShot> = {}) => [shot('s1', { action, ...words }), shot('s2')]

  it.each<[string, Partial<StoryShot>, string[]]>([
    ['one in what is seen and one in the script', { action: '林晚回头', source: '夜，防波堤。' }, ['lin', 'pier']],
    ['the longer of two names, one of which holds the other', { action: '林晚晴回头' }, ['wan']],
    ['both of those where both stand', { action: '林晚晴看着林晚' }, ['lin', 'wan']],
    ['none of a single character', { action: '海面起雾' }, []],
    ['a Latin name as a word only', { action: 'Also Al waits' }, ['al']],
    ['no Latin name inside another word', { action: 'Also waits' }, []],
    ['a Latin name in capitals, as a script first has it', { action: 'AL waits' }, ['al']],
    ['a name with signs in it', { people: 'K.（少年）' }, ['kay']],
  ])('are its own as they are written: %s', (_, words, found) => {
    const { edit, episode } = setup(people)
    edit({ story: { ...episode().story, shots: [shot('s1', words), shot('s2')] } })
    expect(episode().shots.find(({ id }) => id === 's1')?.references ?? []).toEqual(found.map((id) => ref(id)))
  })

  it('go again with their names, and one that stays keeps its version', () => {
    const { edit, episode, run } = setup(people)
    edit({ story: { ...episode().story, shots: says('林晚在防波堤') } })
    const { id, type: _, position: _at, params } = lin
    const revisions = [...(params.revisions as object[]), { id: 'v2', created: 2, notes: '长发', avoid: '', references: [], variant: '' }]
    run('film.save', { put: [{ id, params: { ...params, revisions, current: 'v2' } }], remove: [] })
    edit({ story: { ...episode().story, shots: says('林晚转身') } })
    expect(episode().shots).toEqual([{ id: 's1', references: [ref('lin')], chosen: false }])
  })

  it('stay when one is called something else and the words do not change that name', () => {
    const { edit, episode, run } = setup(people)
    edit({ story: { ...episode().story, shots: says('林晚走来') } })
    run('film.save', { put: [{ id: lin.id, params: { ...lin.params, name: '少女' } }], remove: [] })
    edit({ story: { ...episode().story, shots: says('林晚走来。') } })
    expect(episode().shots[0]?.references).toEqual([ref('lin')])
  })

  it('come with a shot table read in', () => {
    const { run, episode } = setup(people)
    expect(run('shot.replace', { episode: 'episode-1', shots: [shot('n1', { action: '林晚回头' })] }).ok).toBe(true)
    expect(episode().shots).toEqual([{ id: 'n1', references: [ref('lin')], chosen: false }])
  })

  it.each([
    ['one taken off', []],
    ['one put in by hand', [ref('pier')]],
  ])('do not change what a person said the shot has: %s', (_, references) => {
    const { edit, episode } = setup(people)
    edit({ shots: [{ id: 's1', references, chosen: true }] })
    edit({ story: { ...episode().story, shots: says('林晚走来') } })
    expect(episode().shots[0]?.references).toEqual(references)
  })

  it.each([
    ['follow the words of both', undefined, ['lin', 'pier'], false],
    ['stay what a person said of one', [ref('lin')], ['lin'], true],
  ])('in a shot joined to the next %s', (_, chosen, found, isChosen) => {
    const { edit, episode, run } = setup(people)
    if (chosen) edit({ shots: [{ id: 's1', references: chosen, chosen: true }] })
    const shots = [shot('s1', { action: '林晚走来' }), shot('s2', { action: chosen ? '起雾' : '防波堤起雾' })]
    edit({ story: { ...episode().story, shots } })
    expect(run('shot.join', { shot: 's1' }).ok).toBe(true)
    expect(episode().shots[0]).toMatchObject({ id: 's1', references: found.map((id) => ref(id)), chosen: isChosen })
  })

  it('leave a shot of an older project as it is until its words change', () => {
    const { edit, episode } = setup(people, { shots: says('林晚走来') })
    edit({ story: { ...episode().story, title: '潮声' } })
    expect(episode().shots).toEqual([])
  })
})
