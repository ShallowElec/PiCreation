import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { replying } from '../fixtures/decided'
import { dispatching, unused } from '../fixtures/dispatching'
import { agent } from '../mcp/testing'
import { ROLES, type Principal } from '../shared/auth'
import type { AgentMode } from '../shared/agentMode'
import { defaultRecipe, IMAGE, NOTHING_OFFERED } from '../shared/image'
import type { Session } from '../session'
import { registerGeneral, type ActionAnswer, type Invoke } from './general'

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-general-'))
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

async function setup(principal: Principal = agent([...ROLES.owner]), invoke: Invoke = unused) {
  const fixture = await dispatching(dir)
  session = fixture.session
  registerGeneral(fixture.registry, invoke)
  const caller = { actor: 'external:a1' as const, name: 'Codex', signal: new AbortController().signal, turn: 'task-one', progress: unused }
  const call = (lines: object[], options: object = {}, mode: AgentMode = 'auto') =>
    fixture.dispatcher.call('do_actions', { lines, ...options }, caller, {
      audience: 'mcp',
      tier: 'run',
      admin: principal.scopes.includes('admin'),
      principal,
      mode,
    })
  return { ...fixture, call }
}

const note = (name: string) => ({ id: 'node.create', args: { type: 'note', position: { x: 10, y: 20 }, params: { name } } })
const names = () => Object.values(session.bus.document.nodes).map((node) => node.params.name)
const rename = (id: unknown, name: string) => ({ id: 'node.setParams', args: { id, params: { name } } })

it('uses the first command’s result in a later command and undoes twelve renames in one step', async () => {
  const { call } = await setup()
  const original = names()
  const lines = Array.from({ length: 12 }, (_, i) => [
    { ...note('底稿'), as: `card${i}` },
    rename({ $: `card${i}.id` }, `镜头 ${i + 1}`),
  ]).flat()
  const result = await call(lines)
  expect(result.isError, result.text).toBeUndefined()
  expect(names()).toEqual([...original, ...Array.from({ length: 12 }, (_, i) => `镜头 ${i + 1}`)])
  expect(session.bus.undoTurn('task-one', { actor: 'user' }).ok).toBe(true)
  expect(names()).toEqual(original)
})

it.each([false, true])('stops at a failed line and rolls back only this batch when all is %s', async (all) => {
  const { call } = await setup()
  await call([note('先前的工作')])
  const before = names()
  const result = await call([note('第一项'), { id: 'execute', args: [] }, note('跳过')], all ? { all } : {})
  expect(result.isError).toBe(true)
  expect((JSON.parse(result.text) as ActionAnswer[]).map(({ status }) => status)).toEqual([all ? 'undone' : 'done', 'failed', 'skipped'])
  expect(names()).toEqual(all ? before : [...before, '第一项'])
})

function wiring() {
  const make = (command: string, args: object) => {
    const made = session.execute({ command, args }, undefined)
    if (!made.ok) throw new Error(made.message)
    return (made.result as { id: string }).id
  }
  const card = () => make('node.create', picture())
  const [a, b, c] = [card(), card(), card()]
  const connect = (node: string) => make('edge.connect', { from: { node: card(), port: 'image' }, to: { node, port: 'init' } })
  const move = (id: string, node: string) => ({ id: 'edge.rewire', args: { id, to: { node, port: 'init' } } })
  return { a, b, c, x: connect(a), y: connect(b), move, connect }
}

it('rolls back both single inputs after a later action in the batch fails', async () => {
  const { call } = await setup()
  const { a, b, c, x, y, move } = wiring()
  const before = session.bus.document.edges
  const reply = await call([move(x, c), move(y, a), move(x, b), { id: 'execute', args: [] }], { all: true })
  expect((JSON.parse(reply.text) as ActionAnswer[]).map((r) => r.status)).toEqual(['undone', 'undone', 'undone', 'failed'])
  expect(session.bus.stepsOf('task-one')).toEqual([])
  expect(session.bus.document.edges).toEqual(before)
})

it('undoes and redoes a swap of two single inputs in one step', async () => {
  const { call } = await setup()
  const { a, b, c, x, y, move } = wiring()
  const before = session.bus.document.edges
  const result = await call([move(x, c), move(y, a), move(x, b)])
  expect(result.isError, result.text).toBeUndefined()
  const swapped = session.bus.document.edges
  expect([swapped[x]?.to.node, swapped[y]?.to.node]).toEqual([b, a])
  expect(session.bus.undoByActor('external:a1', { actor: 'user' }).ok).toBe(true)
  expect(session.bus.document.edges).toEqual(before)
  expect(session.bus.redoByActor('external:a1', { actor: 'user' }).ok).toBe(true)
  expect(session.bus.document.edges).toEqual(swapped)
})

it('reports a partial rollback when another person blocks a chain of moves and keeps those moves undoable', async () => {
  const { call } = await setup()
  const { a, b, c, x, y, move, connect } = wiring()
  const original = session.bus.document.edges
  let later: string | undefined
  const off = session.bus.subscribe(({ command }) => {
    if (command === 'edge.rewire' && session.bus.document.edges[y]?.to.node === a) later = connect(b)
  })
  const reply = await call([note('临时草稿'), move(x, c), move(y, a), { id: 'execute', args: [] }], { all: true }).finally(off)
  expect(JSON.parse(reply.text)).toMatchObject([{}, { status: 'partial' }, { status: 'partial' }, { status: 'failed' }])
  expect(names()).not.toContain('临时草稿')
  const now = session.bus.document.edges
  expect([now[x]?.to.node, now[y]?.to.node, later && now[later]?.to.node]).toEqual([c, a, b])
  expect(session.execute({ command: 'edge.disconnect', args: { id: later } }, undefined).ok).toBe(true)
  expect(session.bus.undoByActor('external:a1', { actor: 'user' }).ok).toBe(true)
  expect(session.bus.document.edges).toEqual(original)
})

it('stops a preview at the first field the person changed without counting the preview as a read', async () => {
  const { call } = await setup()
  const made = await call([note('Original')])
  const [card] = JSON.parse(made.text) as [{ result: { id: string } }]
  const { id } = card.result
  session.execute({ command: 'node.setParams', args: { id, params: { text: 'Personal draft' } } }, undefined)
  const replace = { id: 'node.setParams', args: { id, params: { text: 'Replacement' } } }
  const lines = [rename(id, 'First'), rename(id, 'Second'), replace, note('Skipped')]
  const before = session.bus.document
  for (let i = 0; i < 2; i++) {
    const dry = await call(lines, { check: true })
    expect(JSON.parse(dry.text)).toMatchObject([
      { status: 'check' },
      { status: 'check' },
      { status: 'failed', reason: expect.stringContaining('read_app') },
      { status: 'skipped' },
    ])
    expect(dry.text).not.toContain('Personal draft')
    expect(session.bus.document).toBe(before)
  }
  const actual = await call(lines)
  expect((JSON.parse(actual.text) as ActionAnswer[]).map(({ status }) => status)).toEqual(['done', 'done', 'failed', 'skipped'])
  expect(session.bus.document.nodes[id]?.params).toMatchObject({ name: 'Second', text: 'Personal draft' })
})

it.each(['node.delete', 'edge.connectText'])('refuses to preview %s on a card changed since the last read', async (id) => {
  const { call } = await setup()
  const made = await call([
    { id: 'node.create', args: text },
    { id: 'node.create', args: picture() },
  ])
  const [from, to] = (JSON.parse(made.text) as { result: { id: string } }[]).map(({ result }) => result.id)
  session.execute({ command: 'node.setParams', args: { id: from, params: { text: 'Updated' } } }, undefined)
  const args = id === 'node.delete' ? { ids: [from] } : { from, to, mode: 'after' }
  const dry = await call([{ id, args }], { check: true })
  expect(JSON.parse(dry.text)).toMatchObject([{ status: 'failed', reason: expect.stringContaining('read_app') }])
})

it('counts a draft edit of the destination as seeing its restored edge only within that preview', async () => {
  const { call } = await setup()
  const made = await call([
    { id: 'node.create', args: text, as: 'prompt' },
    { id: 'node.create', args: picture(), as: 'picture' },
    { id: 'edge.connectText', args: { from: { $: 'prompt.id' }, to: { $: 'picture.id' }, mode: 'after' } },
  ])
  const [, to, id] = (JSON.parse(made.text) as { result: { id: string } }[]).map(({ result }) => result.id)
  const disconnect = { id: 'edge.disconnect', args: { id } }
  expect(session.execute({ command: disconnect.id, args: disconnect.args }, undefined).ok).toBe(true)
  expect(session.bus.undo({ actor: 'user' }).ok).toBe(true)
  const lines = [rename(to, 'Renamed'), disconnect]
  const dry = await call(lines, { check: true })
  const alone = await call([disconnect], { check: true })
  expect(JSON.parse(alone.text)).toMatchObject([{ status: 'failed', reason: expect.stringContaining('read_app') }])
  const actual = await call(lines)
  expect(JSON.parse(actual.text)).toMatchObject([{ status: 'done' }, { status: 'done' }])
  expect(JSON.parse(dry.text)).toMatchObject([{ status: 'check' }, { status: 'check' }])
})

it('rejects a new collection without a name at preview, but allows changing a cover alone', async () => {
  const { call } = await setup()
  const save = (change: object) => call([{ id: 'saveCollection', args: [change] }], { check: true })
  const missing = await save({})
  expect(JSON.parse(missing.text)).toMatchObject([{ status: 'failed', reason: expect.stringContaining('合集需要名称') }])
  const update = await save({ id: '00000000-0000-4000-8000-000000000001', cover: null })
  expect(JSON.parse(update.text)).toMatchObject([{ status: 'check' }])
})

it('previews changes, risks and decisions without writing or opening a question', async () => {
  const { call } = await setup()
  const rev = session.bus.rev
  const result = await call([note('新便签'), { id: 'savePreferences', args: [{ budget: null }] }], { check: true })
  expect(JSON.parse(result.text)).toMatchObject([
    { status: 'check', result: { asks: false, changes: expect.any(Array) } },
    { status: 'check', result: { asks: true, risks: ['rights'] } },
  ])
  expect([session.bus.rev, session.questions!.pending()]).toEqual([rev, []])
})

it.each([
  ['auto', [{ result: `project/card/${'a'.repeat(64)}.mp4` }], false],
  ['auto', [{ result: `project/card/${'a'.repeat(64)}.png` }], false],
  ['auto', [{ upload: '1b59fa03-8545-4734-9352-76ca67eac95d' }], true],
  ['review', [{ result: `project/card/${'a'.repeat(64)}.mp4` }], true],
] as const)('in %s, asks only where keeping %j can install code or needs review', async (mode, entries, asks) => {
  const { call } = await setup()
  const result = await call([{ id: 'addMaterials', args: [entries] }], { check: true }, mode)
  expect(JSON.parse(result.text)).toMatchObject([{ status: 'check', result: { asks } }])
})

it('does not carry raw studio media into the library through an uploaded file’s recipe, even in a preview', async () => {
  const { call } = await setup()
  const asset = `${'a'.repeat(64)}.png`
  const recipe = { creation: { studio: { media: [{ asset }] } } }
  const entries = [{ upload: '1b59fa03-8545-4734-9352-76ca67eac95d', recipe }]
  const reply = await call([{ id: 'addMaterials', args: [entries] }], { check: true })
  expect(reply.isError).toBe(true)
  expect(reply.text).toContain('edit_studio')
  expect(reply.text).not.toContain(asset)
})

it.each(['failed', 'partial'] as const)(
  'reports a %s material import in the reply and activity without losing any item',
  async (status) => {
    const asset = `${'a'.repeat(64)}.mp4`
    const missing = { reason: '这个结果已经不在项目里了' }
    const partial = status === 'partial'
    const items = partial ? [{ id: 'kept', was: 'new' }, { id: 'kept', was: 'there' }, missing] : [missing, missing]
    const { call } = await setup(undefined, async () => items)
    const entries = items.map((item) => ({ result: 'id' in item ? `project/card/${asset}` : asset }))
    const before = names()
    const reply = await call([note('草稿'), { id: 'addMaterials', args: [entries] }, note('跳过')], { all: true })
    expect(reply.isError).toBe(true)
    expect(JSON.parse(reply.text)).toMatchObject([
      { status: 'undone' },
      { status, result: items, reason: expect.stringContaining('tiles[].id') },
      { status: 'skipped' },
    ])
    expect(names()).toEqual(before)
    const records = session.activity!.newest(10)
    const addition = records.find((row) => row.title === '添加素材')
    expect(addition?.materialsKept).toBe(partial ? 1 : undefined)
    expect(addition).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining(`${partial ? 1 : 2} 项失败`),
    })
    const batch = records.find((row) => row.title === '执行操作')
    expect(batch?.outcome).toBe('failed')
    expect(addition?.of).toEqual([batch!.id])
  },
)

it('guides an empty results search without additional calls or changing a populated page', async () => {
  const calls: string[] = []
  const page = { tiles: [{ id: `project/card/${'a'.repeat(64)}.mp4` }], total: 1, facets: {} }
  const { dispatcher, stop } = await setup(undefined, async ({ id }) => {
    calls.push(id)
    return calls.length === 1 ? { tiles: [], total: 0, facets: {} } : page
  })
  const query = { id: 'queryMaterials', args: [{ in: 'results' }] }
  const reply = await dispatcher.call(
    'read_app',
    { reads: [query, query] },
    { actor: 'external:a1', signal: stop.signal, progress: unused },
    { audience: 'mcp', tier: 'read', principal: agent([...ROLES.owner]) },
  )
  const { reads } = JSON.parse(reply.text) as { reads: { value: unknown }[] }
  expect(reads[0]!.value).toMatchObject({ total: 0, hint: expect.stringMatching(/openMaterials.*looking/) })
  expect(reads[1]!.value).toEqual(page)
  expect(calls).toEqual(['queryMaterials', 'queryMaterials'])
})

it('previews a reference against the earlier draft without adding its temporary card to the project', async () => {
  const { call } = await setup()
  const before = session.bus.document
  const dry = await call([{ ...note('草稿'), as: 'one' }, rename({ $: 'one.id' }, '终稿')], { check: true }, 'review')
  expect(JSON.parse(dry.text)).toMatchObject([
    { status: 'check', result: { asks: true } },
    { status: 'check', result: { asks: true, changes: expect.any(Array) } },
  ])
  expect(dry.text).toContain('终稿')
  expect(session.bus.document).toBe(before)
  expect(session.questions!.pending()).toEqual([])
})

it('does not redirect a reference to a deleted draft onto its replacement in a preview', async () => {
  const { call } = await setup()
  const lines = [
    { ...note('初稿'), as: 'draft' },
    { id: 'node.delete', args: { ids: [{ $: 'draft.id' }] } },
    { ...note('定稿'), as: 'final' },
    rename({ $: 'draft.id' }, '涨潮'),
    note('旁白'),
  ]
  const before = session.bus.document
  const dry = await call(lines, { check: true })
  expect(JSON.parse(dry.text)).toMatchObject([
    { status: 'check', result: { title: expect.stringContaining('初稿') } },
    { status: 'check' },
    { status: 'check', result: { title: expect.stringContaining('定稿') } },
    { status: 'failed', reason: expect.stringContaining('no node') },
    { status: 'skipped' },
  ])
  expect(session.bus.document).toBe(before)
})

it('refuses to edit a different card with a temporary id copied from another preview', async () => {
  const { call } = await setup()
  const first = await call([note('初稿')], { check: true })
  const [preview] = JSON.parse(first.text) as { result: { changes: { node: string }[] } }[]
  const next = await call([note('定稿'), rename(preview!.result.changes[0]!.node, '错稿')], { check: true })
  expect(JSON.parse(next.text)).toMatchObject([{ status: 'check' }, { status: 'failed', reason: expect.stringContaining('no node') }])
})

const picture = () => {
  const recipe = defaultRecipe({ model: 'old', tier: 'high', width: 512, height: 512, count: 1 }, NOTHING_OFFERED)
  return { type: IMAGE, position: { x: 320, y: 0 }, params: { name: '灯塔', recipe, results: [], current: 0, size: 240 } }
}

it.each([
  { conflict: false, sameFile: false, added: false },
  { conflict: true, sameFile: false, added: false },
  { conflict: false, sameFile: true, added: false },
  { conflict: false, sameFile: true, added: true },
  { conflict: true, sameFile: true, added: true },
])('protects a person’s choice on a different result (%o)', async ({ conflict, sameFile, added }) => {
  const { call } = await setup()
  const card = picture()
  const results = ['a', sameFile ? 'a' : 'b'].map((key) => ({ asset: `${key.repeat(64)}.png`, width: 64, height: 64 }))
  const made = await call([{ id: 'node.create', args: added ? card : { ...card, params: { ...card.params, results } } }])
  const [created] = JSON.parse(made.text) as [{ result: { id: string } }]
  const { id } = created.result
  if (added) session.bus.execute({ command: 'node.setParams', args: { id, params: { results } }, actor: 'system' })
  const items = (index: number) => [{ id, index }]
  const like = (index: number, liked: boolean) => call([{ id: 'image.like', args: { items: items(index), liked } }])
  const chosen = conflict ? [...items(0), ...items(1)] : items(0)
  expect(session.execute({ command: 'image.like', args: { items: chosen, liked: true } }, undefined).ok).toBe(true)
  expect((await like(1, !conflict)).isError).toBe(conflict || undefined)
  const refused = await like(0, false)
  expect(refused.isError).toBe(true)
  expect(session.bus.document.nodes[id]?.params['results']).toMatchObject([{ liked: true }, { liked: true }])
  expect(refused.text).toContain('喜欢')
  expect((await like(0, false)).isError).toBeUndefined()
  expect(session.bus.document.nodes[id]?.params['results']).toMatchObject([{ liked: false }, { liked: true }])
})

it('protects a person’s like after removing an earlier run with the same preview', async () => {
  const { call } = await setup()
  const card = picture()
  const asset = `${'a'.repeat(64)}.png`
  const results = [1, 2].map((at) => ({
    asset,
    width: 64,
    height: 64,
    made: { recipe: card.params.recipe, inputs: [], at },
    liked: at === 1,
  }))
  const made = await call([{ id: 'node.create', args: { ...card, params: { ...card.params, results } } }])
  const [created] = JSON.parse(made.text) as [{ result: { id: string } }]
  const { id } = created.result
  expect(session.execute({ command: 'image.like', args: { items: [{ id, index: 1 }], liked: true } }, undefined).ok).toBe(true)
  const removed = await call([{ id: 'image.removeResults', args: { id, assets: [{ asset, at: 1 }] } }])
  expect(removed.isError, removed.text).toBeUndefined()
  const unlike = () => call([{ id: 'image.like', args: { items: [{ id, index: 0 }], liked: false } }])
  expect((await unlike()).text).toContain('喜欢')
  expect(session.bus.document.nodes[id]?.params['results']).toMatchObject([{ made: { at: 2 }, liked: true }])
  expect((await unlike()).isError).toBeUndefined()
  expect(session.bus.document.nodes[id]?.params['results']).toMatchObject([{ made: { at: 2 }, liked: false }])
})

it.each(['old', 'new'])('checks the %s workflow against the model selected earlier in the batch', async (model) => {
  const { call } = await setup()
  const added = await call([{ id: 'node.create', args: picture() }])
  const [card] = JSON.parse(added.text) as [{ result: { id: string } }]
  const { id } = card.result
  const source = { model, plugin: 'ocean', asset: await session.project.putSource('{}') }
  const lines = [
    { id: 'image.setRecipe', args: { id, recipe: { model: 'new' } } },
    { id: 'image.setRecipe', args: { id, recipe: { source } } },
  ]
  const dry = await call(lines, { check: true })
  const refused = { status: 'failed', reason: expect.stringContaining('另一个模型') }
  expect(JSON.parse(dry.text)).toMatchObject([{ status: 'check' }, model === 'new' ? { status: 'check' } : refused])
})

const text = { type: 'text', position: { x: 0, y: 0 }, params: { name: '蓝调', text: '深蓝色调' } }

it('names a prompt input by the name it was just given in the draft', async () => {
  const { call } = await setup()
  const lines = [
    { id: 'node.create', args: text, as: 'a' },
    { id: 'node.create', args: picture(), as: 'b' },
    rename({ $: 'a.id' }, '晨光'),
    { id: 'edge.connectText', args: { from: { $: 'a.id' }, to: { $: 'b.id' }, mode: 'after' } },
  ]
  const dry = await call(lines, { check: true })
  const replies = JSON.parse(dry.text) as ActionAnswer[]
  expect(replies.at(-1)?.result).toMatchObject({
    changes: expect.arrayContaining([expect.objectContaining({ field: 'input.prompt', after: { text: '晨光' } })]),
  })
})

it('shows the source of a pasted reference even when that source then takes a prompt in the same paste', async () => {
  const { call } = await setup()
  const target = picture()
  target.params.name = '海港'
  const nodes = [
    { key: 'a', ...picture() },
    { key: 'b', ...target },
    { key: 't', ...text },
  ]
  const edges = [
    { from: 'a', to: 'b', fromPort: 'image', port: 'reference' },
    { from: 't', to: 'a', fromPort: 'text', port: 'prompt', mode: 'after' },
  ]
  const dry = await call([{ id: 'canvas.paste', args: { nodes, edges } }], { check: true })
  expect(JSON.parse(dry.text)).toMatchObject([
    {
      result: {
        changes: expect.arrayContaining([
          expect.objectContaining({ field: 'input.reference', after: { text: '灯塔' } }),
          expect.objectContaining({ field: 'input.prompt', after: { text: '蓝调' } }),
        ]),
      },
    },
  ])
})

it('asks once for independent risky lines while applying what does not wait', async () => {
  const { call } = await setup()
  const result = await call([
    { id: 'savePreferences', args: [{ budget: null }] },
    note('继续'),
    { id: 'saveCredential', args: ['example.platform', 'token', 'dummy-value'] },
  ])
  expect((JSON.parse(result.text) as ActionAnswer[]).map(({ status }) => status)).toEqual(['waiting', 'done', 'waiting'])
  expect(names()).toContain('继续')
  expect(session.questions!.pending().map((q) => q.lines.map((l) => l.title))).toEqual([['更改偏好设置', '给 example.platform 存一个密钥']])
})

it('does not let an agent consent to sending a project picture for layout planning', async () => {
  const { call } = await setup()
  const request = {
    id: 'a'.repeat(32),
    provider: 'faux',
    model: 'vision',
    width: 1024,
    height: 768,
    prompt: '',
    asset: '1'.repeat(64) + '.png',
  }
  const result = await call([{ id: 'agentLayout', args: [request] }], {}, 'bypass')
  expect(result.isError).toBe(true)
  expect(result.text).toContain('Only the person')
})

it('executes only the lines the person approved and never lets the tool answer its own question', async () => {
  const { call } = await setup()
  const lines = [note('要'), note('不要')]
  await call(lines, {}, 'review')
  const [question] = session.questions!.pending()
  expect(question!.lines).toHaveLength(2)
  const yes = replying(question!.lines, true)
  expect((await call([{ id: 'answerQuestion', args: [question!.id, yes] }], {}, 'bypass')).isError).toBe(true)
  const selected = replying(question!.lines, ({ id }) => id === question!.lines[0]!.id)
  await session.questions!.answer(question!.id, selected, { account: 'owner', admin: true })
  await call(lines, {}, 'review')
  expect(names().slice(2)).toEqual(['要'])
})

it('does not expose an offered credential in the question, the tool result, activity or any persisted record', async () => {
  const { call } = await setup()
  const key = 'dummy-private-value-for-this-test'
  const lines = [{ id: 'saveCredential', args: ['example.platform', 'key', key] }]
  const result = await call(lines)
  const [question] = session.questions!.pending()
  expect(question!.lines[0]?.title).toContain('存一个密钥')
  expect(JSON.stringify({ result, question, preview: await call(lines, { check: true }) })).not.toContain(key)
  await session.activity!.saved()
  const files = await readdir(dir, { recursive: true, withFileTypes: true })
  for (const entry of files.filter((one) => one.isFile()))
    expect(await readFile(join(entry.parentPath, entry.name), 'utf8')).not.toContain(key)
})

it.each(['review', 'auto', 'bypass'] as const)('denies an out-of-reach action even in %s, before asking anyone', async (mode) => {
  const { call } = await setup(agent(['view', 'edit']))
  const result = await call([{ id: 'savePreferences', args: [{ wheel: 'pan' }] }], {}, mode)
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('全部 (own)') })
  expect(session.questions!.pending()).toEqual([])
})

it('uses the new global mode for later lines even when the token used to bypass review', async () => {
  const { live, dispatcher } = await setup()
  const caller = {
    actor: 'external:a1' as const,
    signal: new AbortController().signal,
    progress: unused,
    turn: 'task',
    standing: { is: 'bypass' as const },
  }
  const off = session.bus.subscribe(() => live.modeSet('external:a1', { is: 'review' }))
  const result = await dispatcher
    .call('do_actions', { lines: [note('先做'), note('再问')] }, caller, {
      audience: 'mcp',
      tier: 'run',
      admin: true,
      principal: agent([...ROLES.owner]),
      mode: 'bypass',
    })
    .finally(off)
  expect(JSON.parse(result.text)).toMatchObject([{ status: 'done' }, { status: 'waiting' }])
  expect(names().slice(2)).toEqual(['先做'])
})

it('keeps two identical lines separate in a question, including after a retry', async () => {
  const { call } = await setup()
  const lines = ['left', 'right'].map((as) => ({ ...note('副本'), as }))
  await call(lines, {}, 'review')
  await call(lines, {}, 'review')
  const [question] = session.questions!.pending()
  expect(question!.lines.map(({ nth }) => nth)).toEqual([1, 2])
  await session.questions!.answer(question!.id, replying(question!.lines, true), { account: 'owner', admin: true })
  await call(lines, {}, 'review')
  expect(names().slice(2)).toEqual(['副本', '副本'])
  expect(session.questions!.pending()).toEqual([])
})

it('asks an administrator before changing a machine preference and keeps notifications separate from JSON', async () => {
  const { call, dispatcher } = await setup()
  await call([{ id: 'savePreferences', args: [{ pluginsNoticed: true }] }])
  const [q] = session.questions!.pending()
  expect(q?.scope).toBe('admin')
  const reply = replying(q!.lines, false)
  await expect(session.questions!.answer(q!.id, reply, { account: 'owner', admin: false })).rejects.toMatchObject({ code: 'refused' })
  await session.questions!.answer(q!.id, reply, { account: 'owner', admin: true })
  const answer = await dispatcher.call(
    'find_action',
    { ids: ['savePreferences'] },
    {
      actor: 'external:a1',
      signal: new AbortController().signal,
      progress: unused,
    },
    { audience: 'mcp', tier: 'read' },
  )
  expect(JSON.parse(answer.text)).toMatchObject({ total: 1 })
  expect(answer.news).toContain('said no')
})

it.each([{ planned: [] }, { grant: 'page-grant' }])('does not accept page budget credentials in a run (%j)', async (options) => {
  const { call, a, started } = await setup()
  const result = await call([{ id: 'run', args: [[a], options], once: 'one' }], {}, 'bypass')
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Page grants') })
  expect(started).toEqual([])
})

it('does not count previews as settings that were applied', async () => {
  const { call } = await setup()
  await call([{ id: 'savePreferences', args: [{ wheel: 'pan' }] }], { check: true })
  const entries = session.activity!.list(10).entries.filter(({ tool }) => tool === 'do_actions')
  expect(entries.map(({ title, effect, outside }) => [title, effect, outside])).toEqual([['预览操作', 'read', undefined]])
})

it('records the actual project, collection and engine choices on the receipt without a project path', async () => {
  const { call } = await setup(undefined, async () => undefined)
  const rows = [
    { id: 'renameProject', args: ['灯塔日记', join(dir, 'not-for-the-receipt')] },
    { id: 'saveCollection', args: [{ name: '海边' }] },
    { id: 'runOn', args: ['ocean', 'local'], once: 'choose-engine' },
  ]
  const result = await call(rows, {}, 'bypass')
  expect(result.isError, result.text).toBeUndefined()
  const entries = session.activity!.newest(10).filter((entry) => entry.outside)
  expect(entries.map((entry) => entry.title)).toEqual(
    expect.arrayContaining(['重命名项目为「灯塔日记」', '保存合集「海边」', '将「ocean」的运行引擎设为「local」']),
  )
  expect(JSON.stringify(entries)).not.toContain('not-for-the-receipt')
})

it('does not report a duplicate request as a second engine change after the first failed', async () => {
  const { call } = await setup(undefined, async () => {
    throw new Error('Model not available')
  })
  const line = { id: 'runOn', args: ['ocean', 'metered'], once: 'place' }
  expect((await call([line], {}, 'bypass')).isError).toBe(true)
  const retry = await call([line], {}, 'bypass')
  expect(JSON.parse(retry.text)).toMatchObject([{ result: { alreadyStarted: true } }])
  const entries = session.activity!.newest(10)
  expect(entries.filter((entry) => entry.outside).map((entry) => entry.outcome)).toEqual(['failed'])
  const receipt = session.ledger.turn('task-one').entries
  const repeated = entries.find((entry) => entry.title.includes('未再次执行'))
  expect(receipt).toContainEqual(expect.objectContaining({ call: repeated!.id, title: repeated!.title }))
})

it('previews which plugin setting will change without showing a credential', async () => {
  const { call } = await setup()
  const lines = [
    ['theme', 'indigo'],
    ['apiKey', 'short-440'],
  ].map(([key, value]) => ({
    id: 'savePluginSetting',
    args: ['palette', key, value],
  }))
  const result = await call(lines, { check: true })
  expect(result.text).toContain('palette')
  expect(result.text).toContain('indigo')
  expect(result.text).not.toContain('short-440')
})

it('stops at a new price for a mask and takes back the earlier edit', async () => {
  const { call } = await setup(undefined, async () => ({ why: 'dearer', price: { amount: 3, currency: 'USD' } }))
  const before = names()
  const result = await call(
    [note('草稿'), { id: 'selectObject', args: ['picture', []], once: 'mask' }, note('下一张')],
    { all: true },
    'bypass',
  )
  expect(JSON.parse(result.text)).toMatchObject([
    { status: 'undone' },
    { status: 'failed', reason: expect.stringContaining('USD') },
    { status: 'skipped' },
  ])
  expect(names()).toEqual(before)
})

it('leaves a page hint to the person rather than claiming that a credential was saved', async () => {
  const { call } = await setup(undefined, async () => ({ status: 'hint', message: 'Finish this on your page.' }))
  const result = await call([{ id: 'saveCredential', args: ['demo', 'key', 'short-440'] }], {}, 'bypass')
  expect(JSON.parse(result.text)).toMatchObject([{ status: 'waiting', result: { status: 'hint' } }])
  expect(session.activity!.newest(10).find((e) => e.title.includes('存一个密钥'))?.outcome).toBe('unanswered')
})

it('does not interrupt the person before sending a local project to the trash', async () => {
  const { call } = await setup()
  const result = await call([{ id: 'trashProject', args: [dir] }], { check: true })
  expect(JSON.parse(result.text)).toMatchObject([{ status: 'check', result: { asks: false } }])
})

it('never starts a paid line twice when the first answer was lost or two retries arrive together', async () => {
  const { call, a, started } = await setup()
  const lines = [{ id: 'run', args: [[a]], once: 'generate-1' }]
  await call(lines)
  const [question] = session.questions!.pending()
  expect(started).toEqual([])
  await session.questions!.answer(question!.id, replying(question!.lines, true), { account: 'owner', admin: true })
  await Promise.all([call(lines), call(lines)])
  await call(lines)
  expect(started.map(({ nodes }) => nodes)).toEqual([[a]])
  expect(session.questions!.pending()).toEqual([])
})
