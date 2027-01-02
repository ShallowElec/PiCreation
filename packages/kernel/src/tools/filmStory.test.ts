import { expect, it } from 'vitest'
import { file, result, shot } from '../fakeFilm'
import { computeCatalog } from '../fixtures/computeCatalog'
import { replying } from '../fixtures/decided'
import { filmTools } from '../fixtures/filmTools'
import { sourceRefusal, withKeptSources } from '../keptSources'
import { othersPictures } from '../othersPictures'
import type { Session } from '../session'
import { filmId, readFilm } from '../shared/film'
import { followCut } from '../shared/followCut'
import { FRAME, readFrame } from '../shared/frame'
import { defaultRecipe, NOTHING_OFFERED, promptOf, readImage } from '../shared/image'
import { cardsOf, shotShows } from '../shared/shots'

const filmOf = (session: Session) => readFilm(session.bus.document.nodes).film
const episode = (session: Session) => filmOf(session).episodes[0]!
const first = (session: Session) => episode(session).story.shots[0]!
const put = (text: string) => ({ operations: [{ op: 'put', text }] })
const add = { op: 'add', number: '01', action: '车门开了。' }
const picture = { op: 'card', shot: '01', output: 'image' }
const splitRequest = (text: string): unknown => JSON.parse(/\bedit_shots\b[^{]*(\{.*\})/.exec(text)![1]!)

it.each([
  ['local', 'image', 'local'],
  ['owned', 'image', 'local'],
  ['remote', 'video', 'movie'],
  ['cloud', 'image', 'cloud'],
] as const)('chooses a runnable %s model for a new %s shot with no inputs', async (compute, output, model) => {
  const { call, session } = await filmTools(computeCatalog())
  const reply = await call('edit_shots', { operations: [add, { ...picture, output }] }, { compute })
  expect(reply.text).toContain('Call generate.')
  const card = cardsOf(session.bus.document.nodes, first(session).id)[0]!
  expect(readImage(session.bus.document.nodes[card.id])?.recipe).toMatchObject({ model, output })
})

it('starts a storyboard image with the sampling defaults of the selected compute model', async () => {
  const catalog = computeCatalog()
  const cloud = catalog.models.find((m) => m.id === 'cloud')!
  cloud.samplingDefaults = { cfg: 7, negative: 'blurry' }
  const remote = catalog.models.find((m) => m.id === 'remote')!
  remote.takes = ['prompt', 'steps', 'cfg', 'negative']
  remote.samplingDefaults = { steps: 11, cfg: 5.5, negative: 'fog' }
  const { call, session } = await filmTools(catalog)
  await call('edit_shots', { operations: [add, picture] }, { compute: 'remote' })
  const [card] = cardsOf(session.bus.document.nodes, first(session).id)
  expect(card?.p.recipe).toMatchObject({ model: remote.id, ...remote.samplingDefaults })
})

it.each([{ output: 'video' }, { model: 'cloud' }, { model: 'unknown' }, { model: 'shared' }, { model: 'oversize' }])(
  'refuses the whole storyboard edit if there is no matching local offer for %j',
  async (choice) => {
    const { call, session } = await filmTools(computeCatalog())
    const before = session.bus.document
    const reply = await call('edit_shots', { operations: [add, picture, { ...picture, ...choice }] }, { compute: 'local' })
    expect(reply).toMatchObject({ isError: true, text: expect.stringContaining('prepare_compute') })
    expect(session.bus.document).toBe(before)
  },
)

/** As a run does, store results outside the person's and the agent's history. */
async function withResults() {
  const { call, session } = await filmTools()
  const added = await call('edit_shots', { operations: [add, picture] })
  expect(added.text).toContain('p1')
  const card = cardsOf(session.bus.document.nodes, first(session).id)[0]!.id
  const params = { results: [result(file('a')), result(file('b')), result(file('c', 'mp4'))] }
  const outcome = session.bus.execute({ actor: 'system', command: 'node.setParams', args: { id: card, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  const read = await call('read_film', { parts: ['shots'], full: true })
  expect(read.text).toContain('a3')
  return { call, session, card }
}

it.each([
  [{ op: 'put', text: '只剩一盏路灯。' }, '只剩一盏路灯。'],
  [{ op: 'replace', passage: '晚风', occurrence: 2, text: '晨雾' }, '晚风。\n晨雾又起。'],
  [{ op: 'append', passage: '晚风。', text: '路灯亮了。' }, '晚风。路灯亮了。\n晚风又起。'],
  [{ op: 'append', text: '\n电车开过。' }, '晚风。\n晚风又起。\n电车开过。'],
] as const)('writes %s and keeps the original shot list with the previous version', async (operation, expected) => {
  const { call, session } = await filmTools()
  await call('write_script', put('晚风。\n晚风又起。'))
  await call('edit_shots', { operations: [add] })
  const before = episode(session)
  const answer = await call('write_script', { operations: [operation] })
  expect(answer.text).toMatch(/Saved versions: v\d+/)
  expect(answer.text).not.toContain('edit_shots')
  expect(episode(session).story).toEqual({ ...before.story, script: expected })
  expect(episode(session).history.at(-1)?.story).toEqual(before.story)
})

it.each(['雨停之前\n\n', '雨停之前\r\n\r\n', ''])(
  'keeps an explicit scene name out of the ordered shots with heading %j',
  async (heading) => {
    const { call, session } = await filmTools()
    const lines = ['末班车驶离。', '红伞收起。', '车票对折。', '纸船落下。', '水洼泛起涟漪。', '倒影散开。', '路灯熄灭。', '天光亮起。']
    const script = lines.join('\n')
    await call('write_script', { operations: [{ op: 'put', title: '雨停之前', text: heading + script }] })
    expect(episode(session).story).toEqual({ title: '雨停之前', script, shots: [] })
    await call('edit_shots', { operations: [{ op: 'replace', script: true }] })
    const { story } = episode(session)
    expect(story.shots.map((shot) => shot.action)).toEqual(lines)
    expect(story).toMatchObject({ title: '雨停之前', script })
  },
)

it.each([
  { text: '「别走」\n\n她回过头。' },
  { title: '别走', text: '「别走」\n\n她回过头。' },
  { text: '站台\n\n她回过头。' },
  { title: '站台', text: '阿禾：「站台」\n\n她回过头。' },
  { title: '站台', text: '站台\n站台\n她回过头。' },
  { title: '站台', text: '站台\n\n她回过头。', keepHeading: true },
  { title: '站台', text: '站台\n\n' },
])('preserves opening words that are not a redundant heading: %j', async (fields) => {
  const { call, session } = await filmTools()
  await call('write_script', { operations: [{ op: 'put', ...fields }] })
  expect(episode(session).story).toMatchObject({ title: fields.title ?? '', script: fields.text })
})

it('keeps a person’s opening paragraph and shot correction through a rewrite and undo', async () => {
  const { call, session } = await filmTools()
  await call('edit_shots', { operations: [add] })
  const { id, story } = episode(session)
  const shots = [{ ...story.shots[0]!, action: '车门没有开。' }]
  const params = { title: '站台', script: '站台\n\n有人来了。', shots }
  const result = session.execute({ command: 'node.setParams', args: { id: filmId('story', id), params } }, undefined)
  if (!result.ok) throw new Error(result.message)
  await call('read_film', { parts: ['script', 'shots'], full: true })
  const script = '站台\n\n她等了一夜。'
  await call('write_script', { operations: [{ op: 'put', title: '站台', text: script }] }, { turn: 'revise' })
  expect(episode(session).story).toEqual({ ...params, script })
  expect(episode(session).history.at(-1)?.story).toEqual(params)
  expect(session.bus.undoTurn('revise', { actor: 'user' }).ok).toBe(true)
  expect(episode(session).story).toEqual(params)
})

it('shows the separated scene name and body and does not apply that approval to a literal opening', async () => {
  const { call, session } = await filmTools()
  const before = session.bus.document
  const text = '归航\n\n船离开港口。'
  await call('write_script', { operations: [{ op: 'put', title: '归航', text }] }, { mode: 'review' })
  const [waiting] = session.questions!.pending()
  expect(waiting!.lines[0]!.gives).toEqual(
    expect.arrayContaining([
      { title: '场景名称', value: '归航' },
      { title: '正文', value: '船离开港口。' },
    ]),
  )
  await session.questions!.answer(waiting!.id, replying(waiting!.lines, true), { account: waiting!.account, admin: true })
  expect((await call('write_script', put(text), { mode: 'review' })).text).toMatch(/q\d+/)
  expect(session.bus.document).toBe(before)
})

it('takes a named snapshot, restores its storyboard too, and leaves the open episode alone when starting another', async () => {
  const { call, session } = await filmTools()
  await call('write_script', put('猫沿着瓦片往前走。'))
  await call('edit_shots', { operations: [add] })
  const original = episode(session).story
  const saved = await call('write_script', { operations: [{ op: 'save', name: '屋顶' }] })
  await call('write_script', put('下起了小雨。'))
  await call('edit_shots', { operations: [{ op: 'delete', shot: '01' }] })
  const version = saved.text.match(/\bv\d+/)?.[0]
  await call('write_script', { operations: [{ op: 'restore', version }] })
  expect(episode(session).story).toEqual(original)
  expect(episode(session).history.at(-1)?.story.script).toBe('下起了小雨。')
  await call('write_script', { newEpisode: '天晴', ...put('猫回到院子里。') })
  expect(filmOf(session).episodes.map((one) => one.story.script)).toEqual([original.script, '猫回到院子里。'])
})

it.each([
  [{ op: 'replace', passage: '电车', text: '列车' }, 'read_film'],
  [{ op: 'append', passage: '灯', text: '光' }, 'occurrence'],
  [{ op: 'append', occurrence: 2, text: '光' }, 'passage'],
] as const)('refuses an uncertain script location (%s) without saving a partial draft', async (operation, advice) => {
  const { call, session } = await filmTools()
  await call('write_script', put('路灯，车灯。'))
  const before = session.bus.document
  const reply = await call('write_script', { operations: [{ op: 'append', text: '风。' }, operation] })
  expect(reply).toMatchObject({ isError: true, text: expect.stringContaining(advice) })
  expect(session.bus.document).toBe(before)
})

it.each([
  [
    { op: 'change', shot: 'h1', action: '列车停靠。', size: '特写', camera: '跟拍' },
    { action: '列车停靠。', size: '特写', camera: '跟拍' },
  ],
  [
    { op: 'length', shot: '01', seconds: 1.25 },
    { held: true, duration: '1.25s' },
  ],
  [
    { op: 'change', shot: '01', people: '青禾', scene: '东站', sound: '青禾：到了。' },
    { people: '青禾', scene: '东站', sound: '青禾：到了。' },
  ],
  [
    { op: 'replace', text: '镜号\t画面\t景别\nT2\t屋顶的鸽子\t中景' },
    { number: 'T2', action: '屋顶的鸽子', size: '中景' },
  ],
  [
    { op: 'replace', shots: [{ action: '纸伞落地', seconds: 2 }] },
    { action: '纸伞落地', duration: '2s', held: true },
  ],
] as const)('edits the shot through the dispatcher: %s', async (operation, expected) => {
  const { call, session } = await filmTools()
  await call('edit_shots', { operations: [add] })
  const reply = await call('edit_shots', { operations: [operation] })
  expect(reply.text).toContain('Edited:')
  expect(first(session)).toMatchObject(expected)
})

it('offers the built-in agent a single undoable call for the exact lines of the episode it just wrote', async () => {
  const { session, call } = await filmTools()
  const actor = 'agent:builtin'
  const lines = ['场景：站台', '角色：林', '镜号\t画面', '林：“停？！”', '车票落地……', '车票落地……']
  const script = lines.join('\r\n \r\n')
  await call('write_script', put('序幕。'), { actor, turn: 'opening' })
  const written = await call('write_script', { newEpisode: '来信', ...put(script) }, { actor, turn: 'script' })
  const before = filmOf(session)
  const next = before.episodes.at(-1)!
  expect(written.createdEpisode).toEqual({ episode: next.id, cut: next.activeCut })
  const reply = await call('edit_shots', splitRequest(written.text), { actor, turn: 'board' })
  expect(reply.text).toContain('6 shots')
  const { story } = filmOf(session).episodes.at(-1)!
  expect(story.script).toBe(script)
  expect(story.shots.map(({ number, action, source }) => ({ number, action, source }))).toEqual(
    lines.map((action, i) => ({ number: String(i + 1), action, source: action })),
  )
  expect(story.shots[3]?.sound).toBe(lines[3])
  expect(Object.values(session.bus.document.nodes).some((node) => readImage(node))).toBe(false)
  expect(session.bus.undoTurn('board', { actor: 'user' }).ok).toBe(true)
  expect(filmOf(session)).toEqual(before)
})

it('refuses an unseen script correction during save and never retargets the old split request after a fresh read', async () => {
  const { session, call } = await filmTools()
  const committed = Promise.withResolvers<void>()
  const off = session.bus.subscribe(() => committed.resolve())
  const writing = call('write_script', put('她抬头。\n灯亮了。'))
  await committed.promise
  off()
  const { id, story } = episode(session)
  const params = { ...story, script: '她低头。\n灯灭了。' }
  const changed = session.execute({ command: 'node.setParams', args: { id: filmId('story', id), params } }, undefined)
  if (!changed.ok) throw new Error(changed.message)
  const written = await writing
  const before = session.bus.document
  const shots = JSON.parse((await call('read_film', { parts: ['shots'] })).text)
  const stale = { isError: true, text: expect.stringContaining('read_film') }
  const split = (rev?: number) => call('edit_shots', { operations: [{ op: 'replace', script: true, rev }] })
  expect(await split()).toMatchObject(stale)
  expect(await split(shots.rev)).toMatchObject(stale)
  const latest = JSON.parse((await call('read_film', { parts: ['script', 'shots'] })).text)
  expect(await call('edit_shots', splitRequest(written.text))).toMatchObject(stale)
  expect(await split(latest.rev + 1)).toMatchObject(stale)
  expect(session.bus.document).toBe(before)
  await split(latest.rev)
  expect(episode(session).story.shots.map(({ action }) => action)).toEqual(['她低头。', '灯灭了。'])
})

it('keeps a reviewed human correction and its linked card even when the agent can replace shots without approval', async () => {
  const { session, call } = await filmTools()
  await call('write_script', put('列车停了。'))
  await call('edit_shots', { operations: [add, picture] })
  const { id, story } = episode(session)
  const params = { ...story, shots: [{ ...first(session), action: '车门依旧紧闭。' }] }
  const changed = session.execute({ command: 'node.setParams', args: { id: filmId('story', id), params } }, undefined)
  if (!changed.ok) throw new Error(changed.message)
  await call('read_film', { parts: ['script', 'shots'], full: true })
  const before = session.bus.document
  const split = { op: 'replace', script: true }
  for (const operations of [[split], [{ op: 'delete', shot: '01' }, split]])
    expect(await call('edit_shots', { operations }, { mode: 'bypass' })).toMatchObject({
      isError: true,
      text: expect.stringContaining('read_film'),
    })
  expect(session.bus.document).toBe(before)
})

it('requires edit rights and normal review for a split but allows unrelated timeline changes', async () => {
  const { session, call } = await filmTools()
  const args = splitRequest((await call('write_script', put('灯亮了。'))).text)
  await call('edit_cut', { operations: [{ op: 'rename', name: '早班车' }] })
  const before = session.bus.document
  expect(await call('edit_shots', args, { mode: 'bypass', tier: 'read' })).toMatchObject({ isError: true })
  const split = () => call('edit_shots', args, { mode: 'review' })
  expect((await split()).text).toMatch(/q\d+/)
  expect(session.bus.document).toBe(before)
  const [waiting] = session.questions!.pending()
  await session.questions!.answer(waiting!.id, replying(waiting!.lines, true), { account: waiting!.account, admin: true })
  await split()
  expect(first(session).action).toBe('灯亮了。')
  expect(episode(session).cuts[0]?.name).toBe('早班车')
})

it('splits script lines and applies a split, a move, a join and an undoable removal in order in one step', async () => {
  const { session, call } = await filmTools()
  await call('write_script', put('列车靠站。\n车门打开。'))
  await call('edit_shots', { operations: [{ op: 'replace', script: true }] })
  const before = episode(session).story
  const rev = session.bus.rev
  const reply = await call(
    'edit_shots',
    {
      operations: [
        { op: 'split', shot: 1, at: 2 },
        { op: 'join', shot: 1 },
        { op: 'move', shot: 2, after: null },
        { op: 'delete', shot: 1 },
      ],
    },
    { turn: 'trim' },
  )
  expect(reply).not.toHaveProperty('isError', true)
  expect(episode(session).story.shots).toEqual([before.shots[1]])
  expect(session.bus.rev).toBe(rev + 1)
  expect(session.questions?.pending()).toEqual([])
  expect(session.bus.undoTurn('trim', { actor: 'user' }).ok).toBe(true)
  expect(episode(session).story).toEqual(before)
})

it('binds settings by handle, keeps them on both halves, and makes the new cards follow later changes', async () => {
  const { session, call } = await filmTools()
  const added = await call('edit_settings', {
    operations: [
      { op: 'add', kind: 'character', name: '青禾', notes: '绿围巾' },
      { op: 'add', kind: 'place', name: '北站', notes: '白墙' },
    ],
  })
  expect(added.text).toContain('b2')
  const edit = await call('edit_shots', {
    operations: [
      add,
      { op: 'bind', shot: '01', setting: 'b1' },
      { op: 'bind', shot: '01', setting: 'b2' },
      { op: 'split', shot: '01', at: 2 },
      picture,
    ],
  })
  expect(edit.text).toContain('p1')
  expect(episode(session).shots.map((row) => row.references.length)).toEqual([2, 2])
  const id = cardsOf(session.bus.document.nodes, first(session).id)[0]!.id
  expect(promptOf(session.bus.document, id).text).toContain('白墙')
  await call('edit_shots', {
    operations: [
      { op: 'bind', shot: 'h1', setting: 'b2', version: null },
      { op: 'change', shot: 'h1', action: '人影移近。' },
    ],
  })
  expect(promptOf(session.bus.document, id)).toMatchObject({ follows: true, text: expect.stringContaining('人影移近') })
  expect(promptOf(session.bus.document, id).text).not.toContain('白墙')
  expect(promptOf(session.bus.document, id).text).toContain('绿围巾')
})

it.each([
  [{ limits: { durations: [2, 4] } }, '4 s of video'],
  [{ takes: ['prompt' as const] }, 'video length set by the workflow'],
])('quotes the video length before generation only where the model takes it: %s', async (options, length) => {
  const { call } = await filmTools({
    backends: [],
    models: [{ id: 'short', backend: 'local', name: 'Short', tiers: ['high'], capabilities: ['text-to-video'], ...options }],
  })
  const reply = await call('edit_shots', {
    operations: [
      { ...add, seconds: 6 },
      { ...picture, output: 'video' },
    ],
  })
  expect(reply.text).toContain(`p1 unrun, ${length}.`)
  const read = await call('read_film', { parts: ['shots'] })
  expect(JSON.parse(read.text).shots).toMatchObject([{ seconds: 6, cards: ['p1'] }])
})

it('shows the current shot number alongside a card named before the storyboard was renumbered', async () => {
  const { call, session } = await withResults()
  await call('edit_shots', { operations: [{ op: 'change', shot: 'h1', number: '04' }] })
  await call('edit_shots', { operations: [{ op: 'use', shot: 'h1', card: 'p1', asset: 'a2' }] }, { mode: 'review' })
  const line = session.questions!.pending()[0]!.lines[0]!
  expect(line.gives).toContainEqual({ title: '卡片', value: '「镜头 04（卡片：车门开了）」' })
})

it('uses a chosen result, wires it as the first frame and follows the generated clip into the cut', async () => {
  const { session, call, card } = await withResults()
  const reply = await call('edit_shots', {
    operations: [
      { op: 'change', shot: '01', seconds: 4, camera: '推镜' },
      { op: 'use', shot: '01', card: 'p1', asset: 'a2' },
      { op: 'card', shot: '01', output: 'video', from: 'p1' },
    ],
  })
  expect(reply.text).toContain('p2')
  const doc = session.bus.document
  const shot = first(session).id
  const video = cardsOf(doc.nodes, shot)[1]!.id
  expect(shotShows(doc, shot)?.source.asset).toBe(file('b'))
  expect(readImage(doc.nodes[video])?.recipe).toMatchObject({ prompt: '', model: 'movie', output: 'video', duration: 4 })
  expect(promptOf(doc, video).text).toContain('推镜')
  expect(Object.values(doc.edges)).toContainEqual(
    expect.objectContaining({ from: { node: card, port: 'image' }, to: { node: video, port: 'first' } }),
  )
  const params = { results: [result(file('e', 'mp4'))] }
  session.bus.execute({ command: 'node.setParams', actor: 'system', args: { id: video, params } })
  const now = episode(session)
  const cut = followCut(session.bus.document, now, now.cuts[0]!, NOTHING_OFFERED)
  expect(cut.clips[0]?.source?.asset).toBe(file('e', 'mp4'))
})

it.each([
  [{ op: 'change', shot: '999', action: '新台词' }, 'read_film'],
  [{ op: 'join', shot: '01' }, 'read_film'],
  [{ op: 'split', shot: '01', at: 100 }, 'read_film'],
  [{ op: 'replace', script: true }, 'structured shots'],
  [{ op: 'replace', script: true, shots: [] }, 'exactly one'],
  [{ op: 'replace', shots: [], rev: 0 }, 'only with script'],
  [{ op: 'replace', text: '车门开了。', rev: 0 }, 'only with script'],
  [{ ...picture, output: 'video', model: 'plain' }, 'find_models'],
] as const)('refuses the whole batch with recovery guidance: %s', async (bad, advice) => {
  const { call, session } = await filmTools()
  const before = session.bus.document
  expect(await call('edit_shots', { operations: [add, picture, bad] })).toMatchObject({
    isError: true,
    text: expect.stringContaining(advice),
  })
  expect(session.bus.document).toBe(before)
})

it.each(['character', 'place', 'style', 'prop', 'world', 'voice'])(
  'writes a %s, names two versions and returns to the original',
  async (kind) => {
    const { call, session } = await filmTools()
    await call('edit_settings', { operations: [{ op: 'add', kind, name: '蓝调', notes: '冷光' }] })
    const reply = await call('edit_settings', { operations: [{ op: 'revise', setting: 'b1', notes: '暖光', variant: '晚间' }] })
    expect(reply.text).toContain('v2')
    await call('edit_settings', { operations: [{ op: 'use', setting: 'b1', version: 'v1' }] })
    const entity = filmOf(session).entities[0]!
    expect(entity.current).toBe(entity.revisions[0]!.id)
    expect(entity.revisions).toMatchObject([{ notes: '冷光' }, { notes: '暖光', variant: '晚间' }])
  },
)

it('gives an existing shot its first picture but keeps it on the old look until explicitly updated', async () => {
  const { session, call } = await withResults()
  await call('edit_settings', { operations: [{ op: 'add', kind: 'prop', name: '车门', bindNamed: true }] })
  const give = (asset: string) => call('edit_settings', { operations: [{ op: 'picture', setting: 'b1', asset }] })
  await give('p1')
  const original = episode(session).shots[0]!.references[0]!.revisionId
  await give('a2')
  const entity = filmOf(session).entities[0]!
  expect(entity.revisions.map((item) => item.references[0]?.asset)).toEqual([file('a'), file('b')])
  expect(episode(session).shots[0]!.references[0]!.revisionId).toBe(original)
  await call('edit_settings', { operations: [{ op: 'update', setting: 'b1' }] })
  expect(episode(session).shots[0]!.references[0]!.revisionId).toBe(entity.current)
})

it.each([
  [{ op: 'add', kind: 'voice', name: '报站', pictures: ['a1'] }, 'audio'],
  [{ op: 'add', kind: 'prop', name: '车票', pictures: ['a3'] }, 'image'],
  [{ op: 'use', setting: 'b1', version: 'v2' }, 'read_film'],
] as const)('refuses mismatched settings and versions without applying earlier edits: %s', async (bad, advice) => {
  const { call, session } = await withResults()
  const add = (name: string) => ({ op: 'add', kind: 'style', name })
  await call('edit_settings', { operations: [add('阴影'), add('光斑')] })
  const before = session.bus.document
  const reply = await call('edit_settings', { operations: [{ op: 'delete', setting: 'b2' }, bad] })
  expect(reply).toMatchObject({ isError: true, text: expect.stringContaining(advice) })
  expect(session.bus.document).toBe(before)
})

it('accepts a display label, not the bare id behind the shot handle', async () => {
  const { call, session } = await filmTools()
  await call('edit_shots', { operations: [{ ...add, number: 'T-3' }] })
  const change = (shot: unknown) => call('edit_shots', { operations: [{ op: 'change', shot, camera: '手持' }] })
  expect(await change(first(session).id)).toMatchObject({ isError: true, text: expect.stringMatching(/handle/i) })
  expect(first(session).camera).toBeUndefined()
  await change({ number: 'T-3' })
  expect(first(session).camera).toBe('手持')
})

it.each(['bind', 'card'])('does not %s to a different shot under a number the person moved', async (op) => {
  const { session, call } = await filmTools()
  await call('edit_settings', { operations: [{ op: 'add', kind: 'style', name: '水墨' }] })
  await call('edit_shots', { operations: [{ op: 'add', action: '屋檐滴水。' }] })
  await call('read_film', { parts: ['shots'] })
  const { id, story } = episode(session)
  const old = first(session)
  const params = { ...story, shots: [shot('other', { action: '行人收伞。' }), old] }
  const inserted = session.execute({ command: 'node.setParams', args: { id: filmId('story', id), params } }, undefined)
  if (!inserted.ok) throw new Error(inserted.message)
  const apply = (shot: string) =>
    call('edit_shots', { operations: [op === 'bind' ? { op, shot, setting: 'b1' } : { op, shot, output: 'image' }] })
  const before = session.bus.document
  expect(await apply('1')).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(session.bus.document).toBe(before)
  expect(await apply('h1')).not.toHaveProperty('isError', true)
  const changed =
    op === 'bind' ? episode(session).shots.map(({ id }) => id) : cardsOf(session.bus.document.nodes, old.id).map(({ p }) => p.shotId)
  expect(changed).toEqual([old.id])
})

it.each([
  ['the first script', 'write_script', { op: 'put', text: '风穿过拱门。' }, ['写入', '风穿过拱门。']],
  ['a shot without cards', 'edit_shots', { op: 'change', shot: 'h1', camera: '拉远' }, ['修改镜头', '01', '拉远']],
  ['a removal', 'edit_shots', { op: 'delete', shot: 'h1' }, ['删除镜头', '01']],
] as const)('the question describes %s with its actual content and target', async (_, tool, operation, shown) => {
  const { call, session } = await filmTools()
  if (tool === 'edit_shots') await call('edit_shots', { operations: [add] })
  const before = session.bus.document
  await call(tool, { operations: [operation] }, { mode: 'review' })
  const fields = session.questions!.pending()[0]!.lines[0]!.gives
  expect(fields.map(({ value }) => value)).toEqual(expect.arrayContaining([...shown]))
  expect(session.bus.document).toBe(before)
})

it.each([
  ['no prompt', false, { ...add, action: '' }, 'Edit the shot'],
  ['no model', true, add, 'find_models'],
] as const)('puts an unrun card on the canvas with %s and says what is missing', async (_, offline, row, advice) => {
  const { session, call } = await filmTools(offline ? NOTHING_OFFERED : undefined)
  const answer = await call('edit_shots', { operations: [row, picture] })
  expect(answer.text).toContain(advice)
  const [card] = cardsOf(session.bus.document.nodes, first(session).id)
  expect(card?.p.results).toEqual([])
  expect(card?.p.shotId).toBe(first(session).id)
})

async function voiced() {
  const tools = await filmTools()
  const { session, call } = tools
  const source = { kind: 'audio', asset: file('d', 'wav'), name: '广播', duration: 2 }
  const params = { source, tags: [], collection: '', origin: '导入', created: 1 }
  const args = { put: [{ id: filmId('material', 'voice'), params }], remove: [] }
  const made = session.execute({ command: 'film.save', args }, undefined)
  if (!made.ok) throw new Error(made.message)
  await call('read_film', { parts: ['materials'] })
  await call('edit_settings', { operations: [{ op: 'add', name: '播音', kind: 'voice', pictures: ['m1'] }] })
  const operations = [add, { op: 'bind', shot: '01', setting: 'b1' }]
  await call('edit_shots', { operations })
  const second = await call('write_script', { ...put('雨落在车窗上。'), newEpisode: '回程' })
  await call('edit_shots', { episode: second.text.match(/\be\d+/)?.[0], operations })
  await call('edit_settings', { operations: [{ op: 'change', setting: 'b1', notes: '轻声' }] })
  return tools
}

it('keeps a bound audio version in every episode until the chosen episode is updated', async () => {
  const { call, session } = await voiced()
  const entity = filmOf(session).entities[0]!
  const before = entity.revisions[0]!.id
  expect(entity.current).not.toBe(before)
  const versions = () => filmOf(session).episodes.map((one) => one.shots[0]!.references[0]!.revisionId)
  expect(versions()).toEqual([before, before])
  await call('edit_settings', { operations: [{ op: 'update', setting: 'b1' }] })
  expect(versions()).toEqual([entity.current, before])
})

it('does not spend approval to update one episode on another after a page switch and a fresh read', async () => {
  const { session, call, views } = await voiced()
  const update = () => call('edit_settings', { operations: [{ op: 'update', setting: 'b1' }] }, { mode: 'review' })
  expect((await update()).text).toMatch(/q\d+/)
  const [waiting] = session.questions!.pending()
  await session.questions!.answer(waiting!.id, replying(waiting!.lines, true), { account: waiting!.account, admin: true })
  const second = filmOf(session).episodes[1]!
  views.report('owner', {
    focused: true,
    viewport: { x: 0, y: 0, width: 500, height: 500, zoom: 1 },
    selection: [],
    film: { episode: second.id, cuts: {} },
  })
  await call('read_film')
  const before = session.bus.document
  expect((await update()).text).toMatch(/q\d+/)
  expect(session.bus.document).toBe(before)
  const [again] = session.questions!.pending()
  expect(again!.lines[0]!.objects.map(({ id }) => id)).toContain(filmId('shot', second.id, second.shots[0]!.id))
})

it('rejects a raw batch omitting a card from another person that a preceding join will move into the deletion', async () => {
  const { session, call } = await filmTools()
  await call('edit_shots', { operations: [{ ...add, number: '00' }, add, picture] })
  const [left, right] = episode(session).story.shots
  const id = cardsOf(session.bus.document.nodes, right!.id)[0]!.id
  session.bus.execute({ actor: 'system', command: 'node.setParams', args: { id, params: { startedBy: { account: 'b', name: '西风' } } } })
  const before = session.bus.document
  const steps = [{ join: { shot: left!.id } }, { delete: { shots: [left!.id] } }]
  const command = 'shot.edit'
  const args = { episode: episode(session).id, steps, cards: [], removing: [id] }
  expect(othersPictures(before, { command, args }, 'a')).toEqual([{ name: '车门开了', by: '西风' }])
  const reply = session.execute({ command, args: { ...args, removing: [] } }, undefined)
  expect(reply).toMatchObject({ ok: false, message: expect.stringContaining('重新查看') })
  expect(session.bus.document).toBe(before)
})

it('keeps the project source of a storyboard card and refuses a missing file just as for a pasted picture', async () => {
  const { session } = await withResults()
  const source = { model: 'plain', plugin: 'fixture', asset: file('1', 'json') }
  const request = { command: 'shot.edit', args: { cards: [{ recipe: { model: source.model } }] } }
  const kept = await withKeptSources(request, session.bus.document, async () => source)
  expect(kept.args).toMatchObject({ cards: [{ recipe: { source } }] })
  expect(sourceRefusal(kept, session.bus.document, () => false)).toContain('重新拖入')
})

it('stands the cards of an agent in the frame of the storyboard, as those of a person, with the model used there last', async () => {
  const { session, call } = await filmTools(computeCatalog())
  await call('edit_shots', { operations: [add, { ...picture, model: 'cloud' }] })
  await call('edit_shots', {
    operations: [
      { ...add, number: '02' },
      { ...picture, shot: '02' },
    ],
  })
  const { nodes } = session.bus.document
  const cards = episode(session).story.shots.map(({ id }) => cardsOf(nodes, id)[0]!)
  expect(cards.map(({ p }) => p.recipe?.model)).toEqual(['cloud', 'cloud'])
  const frames = Object.values(nodes).filter(({ type }) => type === 'frame')
  expect(frames).toHaveLength(1)
  const { position, params } = frames[0]!
  for (const { id } of cards) {
    const { x, y } = nodes[id]!.position
    expect(x > position.x && y > position.y && x < position.x + Number(params['w']) && y < position.y + Number(params['h'])).toBe(true)
  }
})

/** A storyboard of `shots` shots that the agent has read, and what adds a card to one as the page of person `account` does. */
async function shared(shots: number) {
  const { session, call } = await filmTools()
  const numbers = Array.from({ length: shots }, (_, i) => `0${i + 1}`)
  await call('edit_shots', { operations: numbers.map((number) => ({ ...add, number })) })
  await call('read_film')
  const recipe = { ...defaultRecipe({ model: 'plain', tier: 'high', width: 320, height: 180, count: 1 }, NOTHING_OFFERED, ''), prompt: '' }
  const put = (index: number, account = 'a') => {
    const { id, story } = episode(session)
    const args = { episode: id, steps: [], removing: [], cards: [{ shot: story.shots[index]!.id, recipe, missing: true }] }
    const outcome = session.bus.execute({ command: 'shot.edit', args, actor: `user:${account}`, account })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { ids: string[] }).ids[0]!
  }
  const cards = (index: number) => cardsOf(session.bus.document.nodes, episode(session).story.shots[index]!.id).map(({ id }) => id)
  const frames = () => Object.values(session.bus.document.nodes).filter(({ type }) => type === FRAME)
  return { session, call, put, cards, frames }
}

it('lets an agent add a card where that makes the frame a person’s card brought larger', async () => {
  const { session, call, put, cards, frames } = await shared(2)
  put(0)
  const [board] = frames()
  // Room for the one card there is, as after the person has made it smaller.
  const small = { ...board!.params, w: 452, h: 330 }
  session.bus.execute({ command: 'node.setParams', args: { id: board!.id, params: small }, actor: 'user:a', account: 'a' })
  await call('edit_shots', { operations: [{ ...picture, shot: '02' }] })
  expect([cards(1).length, frames().length]).toEqual([1, 1])
  expect(readFrame(frames()[0])!.h).toBeGreaterThan(330)
})

it('answers an agent with the card a person gave the shot since it looked, and adds a version when asked again', async () => {
  const { call, put, cards } = await shared(1)
  const theirs = put(0)
  const reply = await call('edit_shots', { operations: [picture] })
  expect(reply.text).toContain('added by someone else')
  expect(cards(0)).toEqual([theirs])
  await call('edit_shots', { operations: [picture] })
  expect(cards(0)).toHaveLength(2)
})

it('draws one picture of a shot for an agent, however many a person’s new pictures draw', async () => {
  const { session, call } = await filmTools(undefined, 4)
  await call('edit_shots', { operations: [add, picture] })
  const [card] = cardsOf(session.bus.document.nodes, first(session).id)
  expect(card!.p.recipe?.count).toBe(1)
})

it('keeps the frame a person undoes while it holds the card of somebody else', async () => {
  const { session, put, cards, frames } = await shared(2)
  put(0)
  const theirs = put(1, 'b')
  session.bus.undoByAccount('a', { actor: 'user:a' })
  expect([cards(0), cards(1), frames().length]).toEqual([[], [theirs], 1])
  session.bus.redoByAccount('a', { actor: 'user:a' })
  expect([cards(0).length, cards(1), frames().length]).toEqual([1, [theirs], 1])
})
