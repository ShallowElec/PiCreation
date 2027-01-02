import { CommandError, defineCommand, type NodeRecord, type Outcome } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import {
  defaultRecipe,
  IMAGE,
  nameFromPrompt,
  readImage,
  replacedLine,
  type ImageParams,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { intersects } from '@picreation/kernel/shared/layout'
import { TEXT, textBox } from '@picreation/kernel/shared/text'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { anyArgs, openProject } from '../fakeProject'
import { PromptField } from '../canvas/CardControls'
import { TextCard } from '../canvas/NodeCard'
import { mount } from '../fakeDom'
import { LeaveQuestion } from '../chrome/LeaveQuestion'
import { changeFilm, resumeEdits, useFilm, type FilmEditor } from '../film/project'
import { loadPage } from '../reload'
import { Store } from '../store'
import { toast } from '../toast'
import { endsInEdit, reopen } from '../unsaved'
import { setRecipe, undo } from './commands'
import {
  applyFix,
  continueRuns,
  createSweep,
  createVariant,
  run,
  runAnew,
  runDraft,
  runSteps,
  runsWith,
  runWithModels,
  watchChanges,
} from './image'
import { setText, textFor, writeAdded } from './text'

/** What the page listens for on the window. */
const heard = vi.hoisted(() => {
  const heard = new Map<string, (event: object) => void>()
  const addEventListener = (type: string, listener: (event: object) => void) => void heard.set(type, listener)
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return heard
})
vi.mock('../toast', () => ({ toast: vi.fn() }))
vi.mock('../reload', () => ({ isReloading: () => false, loadPage: vi.fn() }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
beforeEach(async () => {
  vi.useFakeTimers()
  // The newest revision a test's commands brought lasts as long as a real page; the session taken anew forgets it.
  const principal = { id: 'me', scopes: [] }
  const session = { principal, project: {}, document: { nodes: {}, edges: {} }, rev: 0, runs: [], history: {} } as unknown as Session
  vi.spyOn(api, 'session').mockResolvedValueOnce(session)
  await new Store(session, { state: 'idle' }).reload()
  vi.mocked(toast).mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const commands = [
  defineCommand({
    id: 'image.setRecipe',
    title: '编辑参数',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<{ id: string; recipe: Partial<Recipe>; name?: string }>(),
    run(tx, { id, recipe, name }) {
      const node = tx.document.nodes[id]!
      const params = node.params as ImageParams
      tx.put('nodes', { ...node, params: { ...params, recipe: { ...params.recipe!, ...recipe }, ...(name && { name }) } })
    },
  }),
  defineCommand({
    id: 'node.setParams',
    title: '编辑',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<{ id: string; params: NodeRecord['params'] }>(),
    run(tx, { id, params }) {
      const node = tx.document.nodes[id]!
      tx.put('nodes', { ...node, params: { ...node.params, ...params } })
    },
  }),
  defineCommand({
    id: 'node.delete',
    title: '删除',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<string>(),
    run(tx, id) {
      for (const line of Object.values(tx.document.edges)) if ([line.from.node, line.to.node].includes(id)) tx.remove('edges', line.id)
      tx.remove('nodes', id)
    },
  }),
  defineCommand({
    id: 'edge.delete',
    title: '断开',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<string>(),
    run: (tx, id) => tx.remove('edges', id),
  }),
  defineCommand({
    id: 'node.create',
    title: '添加',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<Omit<NodeRecord, 'id'>>(),
    run(tx, node) {
      tx.add('nodes', { ...node, id: 't2' })
      return { id: 't2' }
    },
  }),
  defineCommand({
    id: 'canvas.paste',
    title: '粘贴',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<{ nodes: [Omit<NodeRecord, 'id'>]; edges: [Record<'to' | 'port' | 'fromPort', string> & { replace?: string }] }>(),
    run(tx, { nodes: [{ type, position, params }], edges: [line] }) {
      if (!tx.document.nodes[line.to] || (line.replace && !tx.document.edges[line.replace])) throw new CommandError('gone')
      if (!line.replace && replacedLine(tx.document, line.to, 'prompt')) throw new CommandError('taken')
      const id = `t${Object.keys(tx.document.nodes).length}`
      if (line.replace) tx.remove('edges', line.replace)
      tx.add('nodes', { id, type, position, params })
      tx.add('edges', { id: `e${id}`, from: { node: id, port: line.fromPort }, to: { node: line.to, port: line.port } })
      return { ids: [id] }
    },
  }),
]

const PROMPT = '灯塔亮了，船来了'
const backend = { models: [], backends: [], runsOn: {}, capabilities: [], samplers: [], schedulers: [], controls: [] }

/** A page on a project with picture `p`, made with `PROMPT`, which text `t` feeds; `editor` says how its edits are. */
function open() {
  const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 64, height: 64, count: 1 }, backend, PROMPT)
  const params: ImageParams = { name: nameFromPrompt(PROMPT), recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const p: NodeRecord = { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }
  const t: NodeRecord = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '片段', text: '水彩' } }
  const e = { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } }
  const session = {
    principal: { id: 'me', kind: 'owner', scopes: ['view', 'edit', 'run'] },
    project: { dir: '/projects/tide', name: '潮汐' },
    backend,
    contributions: { entries: [] },
    history: {},
  }
  const page = openProject(commands, { nodes: { p, t }, edges: { e } }, session)
  let editor!: FilmEditor
  function Page() {
    editor = useFilm(page.store)
    return null
  }
  mount(<Page />)
  const read = ({ name, recipe }: ImageParams) => ({ name, prompt: recipe!.prompt, count: recipe!.count })
  return {
    ...page,
    editor: () => editor,
    /** Writes `prompt` in the picture's field, begun when it said `was`. */
    write: (prompt: string, was = PROMPT) => act(() => setRecipe(page.store, 'p', { prompt }, { prompt: was })),
    writeText: (text: string) => act(() => void setText(page.store, 't', text, '水彩')),
    /** What someone else sets in the picture's recipe. */
    theirs: (recipe: Partial<Recipe>) =>
      page.others('image.setRecipe', { id: 'p', recipe, ...(recipe.prompt && { name: nameFromPrompt(recipe.prompt) }) }),
    shown: () => read(page.store.state.doc.nodes['p']!.params as ImageParams),
    kept: () => read(page.nodes()['p']!.params as ImageParams),
  }
}
/** What this window keeps for the page that loads next. */
function keepsSession() {
  const session = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => void session.set(key, value),
    removeItem: (key: string) => void session.delete(key),
  })
  return session
}
/** Has `id` signed in on the page from now on, which takes the project anew. */
const signIn = ({ store, nodes }: ReturnType<typeof open>, id: string) =>
  act(() => store.set({ principal: { ...store.state.principal, id }, doc: { ...store.state.doc, nodes: nodes() }, online: true }))
const told = () => vi.mocked(toast).mock.calls.map(([text]) => text)

it.each<[string, (page: ReturnType<typeof open>) => unknown, (page: ReturnType<typeof open>) => unknown, string]>([
  ['its prompt', (page) => page.write('灯塔灭了'), (page) => page.kept().prompt, '灯塔灭了'],
  ['the text that feeds it', (page) => page.writeText('油画'), ({ nodes }) => nodes()['t']!.params['text'], '油画'],
])('runs a picture on %s as changed without a connection only once the project has it', async (_, change, kept, words) => {
  const page = open()
  const ran: unknown[] = []
  vi.spyOn(api, 'run').mockImplementation(async () => (ran.push(kept(page)), {}))
  page.disconnect()
  change(page)
  void run(page.store, ['p'])
  await page.pass(5000)
  expect([ran, told()]).toEqual([[], ['未连接，未生成']])
  page.connect()
  void run(page.store, ['p'])
  await page.pass()
  expect([ran, page.saves.mock.calls.length]).toEqual([[words], 1])
})

it('starts a new picture only once the project has the text it was made with, though the page has not heard of its line', async () => {
  const page = open()
  const ran: unknown[] = []
  vi.spyOn(api, 'run').mockImplementation(async () => (ran.push(page.nodes()['t']!.params['text']), {}))
  const release = page.hold()
  page.writeText('油画')
  const recipe = readImage(page.nodes()['p'])!.recipe!
  void runDraft(page.store, 'new', { at: { x: 0, y: 0 }, recipe, inputs: [{ from: 't', role: 'prompt' }] }, {})
  await page.pass()
  const before = [...ran]
  await release()
  expect([before, ran]).toEqual([[], ['油画']])
})

it('makes a change on what others changed of the same card since, and asks nothing', async () => {
  const page = open()
  page.disconnect()
  page.write('夜里，灯塔亮了，船来了')
  page.theirs({ count: 4, prompt: `${PROMPT}，雾起了` })
  page.others('node.setParams', { id: 'p', params: { name: '封面' } })
  page.connect()
  await page.pass()
  const both = { name: '封面', prompt: '夜里，灯塔亮了，船来了，雾起了', count: 4 }
  expect([page.shown(), page.kept(), page.editor().status]).toEqual([both, both, 'saved'])
})

it.each([
  ['before it is sent', (page: ReturnType<typeof open>) => page.disconnect()],
  ['while it is being written', () => undefined],
])('asks about a prompt others changed at the same place %s, and runs nothing until it is said', async (_, lose) => {
  const page = open()
  const ran = vi.spyOn(api, 'run').mockResolvedValue({})
  lose(page)
  if (!page.store.state.online) page.write('灯塔灭了，船来了')
  page.theirs({ prompt: '灯塔闪着，船来了' })
  if (page.store.state.online) page.write('灯塔灭了，船来了')
  page.connect()
  await page.pass()
  expect([page.shown().prompt, page.kept().prompt, page.editor().asked.length]).toEqual(['灯塔灭了，船来了', '灯塔闪着，船来了', 1])
  await run(page.store, ['p'])
  expect([ran.mock.calls, told()]).toEqual([[], ['「灯塔灭了」：两边都改了，未生成']])
  act(() => page.editor().answer('mine', page.editor().asked))
  await page.pass()
  expect([page.kept().prompt, page.editor().status]).toEqual(['灯塔灭了，船来了', 'saved'])
})

it('asks nothing of a prompt written after another changed it, though words were typed and put back before', async () => {
  const page = open()
  const prompt = () => {
    const { recipe } = page.store.state.doc.nodes['p']!.params as ImageParams
    return <PromptField store={page.store} id="p" recipe={recipe!} />
  }
  const field = mount(prompt())
  await field.type('描述你想要的画面，回车生成', `${PROMPT}！`)
  await field.type('描述你想要的画面，回车生成', PROMPT)
  await field.fire('focusout', 'card2d-field')
  page.theirs({ prompt: '海' })
  field.show(prompt())
  await field.type('描述你想要的画面，回车生成', '海风')
  await field.fire('focusout', 'card2d-field')
  await page.pass()
  expect([page.kept().prompt, page.editor().status]).toEqual(['海风', 'saved'])
})

it('says why the kernel would not take a change, with its words and what the system said behind 详情', async () => {
  const page = open()
  page.saves.mockRejectedValueOnce(new KernelError('invalid', '无法使用这个文件', { detail: 'moov atom not found' }))
  page.write('灯塔灭了')
  await Promise.all([page.editor().flush(), page.pass()])
  expect(toast).toHaveBeenLastCalledWith('无法使用这个文件', 10_000, undefined, '「灯塔灭了」的提示词\n灯塔灭了\n\nmoov atom not found')
})

it('shows what the project has again once that refuses a change, whose words stay to be copied', async () => {
  const page = open()
  page.troubles.push('refused')
  page.write('灯塔灭了')
  expect(page.shown().prompt).toBe('灯塔灭了')
  const [isSaved] = await Promise.all([page.editor().flush(), page.pass()])
  expect(isSaved).toBe(false)
  expect([page.shown().prompt, page.editor().status]).toEqual([PROMPT, 'saved'])
  expect(vi.mocked(toast).mock.lastCall).toMatchObject(['操作未生效，请重试', 10_000, undefined, '「灯塔灭了」的提示词\n灯塔灭了'])
})

it.each([
  ['生成', 'run', ({ store }: ReturnType<typeof open>) => run(store, ['p'])],
  ['运行', 'runSteps', ({ store }: ReturnType<typeof open>) => runSteps(store, 'p')],
  ['撤销', 'undo', ({ store }: ReturnType<typeof open>) => undo(store)],
] as const)('does nothing at %s pressed right after a change the project refuses, which is no longer there', async (_, call, press) => {
  const page = open()
  const called = vi.spyOn(api, call).mockResolvedValue(undefined as never)
  page.troubles.push('refused')
  page.write('灯塔灭了')
  await Promise.all([press(page), page.pass()])
  expect([page.kept().prompt, called.mock.calls, told()]).toEqual([PROMPT, [], ['操作未生效，请重试']])
  await press(page)
  expect(called).toHaveBeenCalledOnce()
})

it.each<[string, (page: ReturnType<typeof open>) => unknown, number, string[]]>([
  ['someone else sets its model', (page) => page.theirs({ model: 'dear' }), 0, ['参数刚有变化，未生成']],
  ['someone else sets how many it makes', (page) => page.theirs({ count: 4 }), 0, ['参数刚有变化，未生成']],
  [
    'someone else writes the text that feeds it',
    (page) => page.others('node.setParams', { id: 't', params: { text: '油画' } }),
    0,
    ['参数刚有变化，未生成'],
  ],
  ['someone else names it', (page) => page.others('node.setParams', { id: 'p', params: { name: '封面' } }), 1, []],
  ['the person sets how many it makes', ({ store }) => act(() => setRecipe(store, 'p', { count: 4 })), 1, []],
])('where %s while a run waits for what was written, it starts as often as said', async (_, change, runs, says) => {
  const page = open()
  const ran = vi.spyOn(api, 'run').mockResolvedValue({})
  const release = page.hold()
  page.write('灯塔灭了')
  const running = run(page.store, ['p'])
  await page.pass()
  change(page)
  await release()
  await running
  expect([page.kept().prompt, ran.mock.calls.length, told()]).toEqual(['灯塔灭了', runs, says])
})

it('starts nothing where someone else writes in the text the person is writing in, though one’s own words still show', async () => {
  const page = open()
  const ran = vi.spyOn(api, 'run').mockResolvedValue({})
  const release = page.hold()
  page.writeText('水彩雾中')
  const running = run(page.store, ['p'])
  await page.pass()
  page.others('node.setParams', { id: 't', params: { text: '水彩雪地' } })
  expect(page.store.state.doc.nodes['t']!.params['text']).toBe('水彩雾中')
  await release()
  await running
  expect([ran.mock.calls, told()]).toEqual([[], ['参数刚有变化，未生成']])
})

it('takes one’s own words, saved though a cut lost the answer, for no change of someone else’s', async () => {
  const page = open()
  const { isChanged } = watchChanges(page.store, (doc) => runsWith(doc, 'p'))
  page.troubles.push('no answer')
  page.writeText('油画')
  await page.pass()
  page.connect()
  await page.pass()
  expect([page.nodes()['t']!.params['text'], isChanged()]).toEqual(['油画', false])
})

it.each([
  ['another field', ['雾中', 'leave', 'compose', 'answer', 'composed'], '雾中'],
  ['its own field again', ['雾中', 'leave', 'compose', '雾中de', 'answer', '雾中的灯塔', 'composed', 'leave'], '雾中的灯塔'],
  ['its own field for the first time, which is left at once', ['compose', 'wuzhong', 'answer', '雾中', 'composed', 'leave'], '雾中'],
  ['another field as a cut that lost the answer ends', ['cut', '雾中', 'leave', 'answer', 'compose', 'connect', 'composed'], '雾中'],
])('a text made while an input method composes in %s keeps its words, and the next 生成 has them', async (_, steps, words) => {
  const page = open()
  const ran: unknown[] = []
  vi.spyOn(api, 'run').mockImplementation(async () => (ran.push(page.nodes()['t2']!.params['text']), {}))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const answer = page.hold()
  const key = textFor(page.store, 'p')!
  const card = () => {
    const id = page.store.state.added[0]!.id ?? key
    return <TextCard store={page.store} id={id} rect={{ x: 0, y: 0, ...textBox('') }} tier="full" selected feeds dimmed={false} />
  }
  const field = mount(card())
  /** What a step does, but for typing it. */
  const does: Record<string, () => unknown> = {
    leave: () => field.fire('focusout', 'card2d-field'),
    compose: () => heard.get('compositionstart')!({ target: { isConnected: true } }),
    composed: () => heard.get('compositionend')!({}),
    answer,
    cut: () => page.troubles.push('no answer'),
    connect: () => page.connect(),
  }
  for (const step of steps) {
    if (step in does) await does[step]!()
    else await field.type('写下可复用的提示词', step)
    field.show(card())
  }
  void run(page.store, ['p'])
  await page.pass(1000)
  expect([ran, page.nodes()['t2']!.params['text'], told()]).toEqual([[words], words, []])
})

/** The words of the texts that feed picture `p` in the project. */
const feeding = ({ store, nodes }: ReturnType<typeof open>) =>
  Object.values(store.state.doc.edges).flatMap(({ from, to }) => (to.node === 'p' ? [nodes()[from.node]!.params['text']] : []))

it.each<[string, (page: ReturnType<typeof open>) => Promise<unknown>]>([
  ['run', ({ store }) => run(store, ['p'])],
  [
    'run of a picture just made',
    ({ store, nodes }) => {
      const recipe = readImage(nodes()['p'])!.recipe!
      return runDraft(store, 'p', { at: { x: 0, y: 0 }, recipe, inputs: [{ from: 't', role: 'prompt' }] }, {})
    },
  ],
])('a %s that waits for words to be saved waits for those of a text added meanwhile too', async (_, press) => {
  const page = open()
  const ran: unknown[] = []
  vi.spyOn(api, 'run').mockImplementation(async () => (ran.push(feeding(page)), {}))
  const save = page.hold()
  page.writeText('油画')
  void press(page)
  await page.pass()
  const make = page.hold()
  writeAdded(page.store, textFor(page.store, 'p')!, '雪地', '')
  await save()
  const why = page.store.state.starting.get('p')
  const saveWords = page.hold()
  await make()
  const early = ran.length
  await saveWords()
  await page.pass()
  expect([why, early, ran, page.store.state.starting.size, told()]).toEqual(['提示词片段 2 正在保存', 0, [['雪地']], 0, []])
})

it('a run does not follow whoever goes on adding texts for ever, and says which it was not to go without', async () => {
  const page = open()
  const ran = vi.spyOn(api, 'run').mockResolvedValue({})
  const take = page.saves.getMockImplementation()!
  page.saves.mockImplementation(async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    return take(request)
  })
  page.writeText('油画')
  void run(page.store, ['p'])
  for (let i = 0; i < 8; i++) {
    writeAdded(page.store, textFor(page.store, 'p')!, `雪 ${i}`, '')
    await page.pass(900)
  }
  await page.pass(2000)
  expect([ran.mock.calls, told()]).toEqual([[], [expect.stringMatching(/^提示词片段 \d+ 正在保存，未生成$/)]])
})

it.each([
  ['the line it was to replace', 'edge.delete', 'e', ['雪地']],
  ['the picture', 'node.delete', 'p', []],
])('a text the kernel refused can be asked for again once %s is gone', async (_, command, id, feeds) => {
  const page = open()
  page.troubles.push('refused')
  writeAdded(page.store, textFor(page.store, 'p')!, '雪地', '')
  await page.pass()
  page.others(command, id)
  page.store.state.added[0]!.notMade!.retry()
  await page.pass()
  expect([page.nodes()['t2']?.params['text'], feeding(page), page.store.state.added[0]!.notMade]).toEqual(['雪地', feeds, undefined])
})

it.each([
  ['the line it was to replace', 'edge.delete', 'e', ['雪地']],
  ['the picture', 'node.delete', 'p', []],
])('a text asked for in vain is made at the first 重试, though %s is gone since', async (_, command, id, feeds) => {
  const page = open()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  page.disconnect()
  writeAdded(page.store, textFor(page.store, 'p')!, '雪地', '')
  await page.pass()
  page.others(command, id)
  page.connect()
  page.store.state.added[0]!.notMade!.retry()
  await page.pass()
  expect([page.nodes()['t2']?.params['text'], feeding(page), page.store.state.added[0]!.notMade]).toEqual(['雪地', feeds, undefined])
})

it('a text made by a kernel started again since, which refuses it now, is not made twice', async () => {
  const page = open()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  page.troubles.push('no answer')
  writeAdded(page.store, textFor(page.store, 'p')!, '雪地', '')
  await page.pass()
  page.restart()
  const release = page.hold()
  page.store.state.added[0]!.notMade!.retry()
  page.connect()
  await release()
  await page.pass()
  expect([Object.keys(page.nodes()), feeding(page)]).toEqual([['p', 't', 't2'], ['雪地']])
})

it('a text whose request is never answered holds up none added at another picture', async () => {
  const page = open()
  const ran = vi.spyOn(api, 'run').mockResolvedValue({})
  const { type, position, params } = page.nodes()['p']!
  page.others('node.create', { type, position: { ...position, y: 4000 }, params })
  const answer = Promise.withResolvers<Outcome>()
  onTestFinished(() => answer.resolve({ ok: false, code: 'failed', rev: 0, message: '' }))
  page.saves.mockImplementationOnce(() => answer.promise)
  writeAdded(page.store, textFor(page.store, 't2')!, '海', '')
  writeAdded(page.store, textFor(page.store, 'p')!, '雾中', '')
  void run(page.store, ['p'])
  await page.pass(5000)
  expect([feeding(page), ran.mock.calls.length, told()]).toEqual([['雾中'], 1, []])
})

it('a text added at a picture as someone else adds one there takes the place of its line, not one beside it', async () => {
  const page = open()
  page.others('edge.delete', 'e')
  const release = page.hold()
  writeAdded(page.store, textFor(page.store, 'p')!, '雪地', '')
  const theirs = { key: 'text', type: TEXT, position: { x: -600, y: 0 }, params: { name: '提示词片段 1', text: '雾中' } }
  page.others('canvas.paste', { nodes: [theirs], edges: [{ from: 'text', to: 'p', port: 'prompt', fromPort: 'text' }] })
  await release()
  await page.pass()
  const texts = Object.values(page.nodes()).flatMap((n) => (n.type === TEXT ? [n.params['text']] : []))
  expect([feeding(page), texts, told()]).toEqual([['雪地'], ['水彩', '雾中', '雪地'], []])
})

it('of two texts added at a picture before the first is made, both stand clear of each other, and the later one feeds it', async () => {
  const page = open()
  const release = page.hold()
  for (const words of ['雪地', '雾中']) writeAdded(page.store, textFor(page.store, 'p')!, words, '')
  await release()
  await page.pass()
  const [one, two] = ['t2', 't3'].map((id) => page.nodes()[id]!)
  const places = [one!, two!].map(({ position, params }) => ({ ...position, ...textBox(params['text'] as string) }))
  expect([one!.params['text'], feeding(page), intersects(places[0]!, places[1]!)]).toEqual(['雪地', ['雾中'], false])
})

it.each<[string, (store: Store) => Promise<unknown>, string]>([
  ['生成', (store) => run(store, ['p']), '未连接，未生成'],
  ['重新生成', (store) => runAnew(store, 'p', undefined), '未连接，未生成'],
  ['继续', (store) => continueRuns(store, ['p']), '未连接，未生成'],
  ['a fix', (store) => applyFix(store, 'p', 0), '未连接，未生成'],
  ['a variant', (store) => createVariant(store, 'p'), '未连接，未生成'],
  ['对比', (store) => runWithModels(store, 'p', [{ model: 'm2', tier: 'high' }]), '未连接，未生成'],
  ['参数网格', (store) => createSweep(store, 'p', [], '网格', () => true), '未连接，未生成'],
  ['运行', (store) => runSteps(store, 'p'), '未连接，未运行'],
])('starts nothing at %s pressed without a connection, nor once others’ dearer settings come with it', async (_, press, says) => {
  const page = open()
  const ran = (['run', 'continueRuns', 'applyFix', 'runSteps'] as const).map((call) =>
    vi.spyOn(api, call).mockResolvedValue(undefined as never),
  )
  page.disconnect()
  page.theirs({ model: 'dear', count: 4 })
  await press(page.store)
  page.connect()
  await page.pass(5000)
  expect([ran.flatMap((call) => call.mock.calls), page.saves.mock.calls, told()]).toEqual([[], [], [says]])
})

it('says no price of a paid variant of a shot while an edit of its film cannot be saved, and why', async () => {
  const page = open()
  const { store } = page
  const { nodes, edges } = store.state.doc
  const p = { ...nodes['p']!, params: { ...nodes['p']!.params, shotId: 's1' } }
  const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
  const cloud = {
    models: [{ id: 'm', name: 'M', backend: 'b', tiers: ['high'], capabilities: ['text-to-image'] }],
    backends: [{ id: 'b', name: '云', plugin: 'p', cloud: true, ready: true, offers }],
    runsOn: { m: 'b' },
  }
  act(() => store.set({ doc: { nodes: { ...nodes, p }, edges }, backend: cloud as never }))
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: { amount: 1, currency: 'USD' } })
  page.disconnect()
  act(() => void changeFilm(store, (film) => ({ ...film, episodes: film.episodes.map((one) => ({ ...one, name: '夜航' })) })))
  await createVariant(store, 'p')
  expect([check.mock.calls, told()]).toEqual([[], ['剧集「夜航」：未连接，未生成']])
})

it('hands over the words not saved yet of a card someone else deletes', async () => {
  const page = open()
  page.disconnect()
  page.write('灯塔灭了')
  page.others('node.delete', 'p')
  page.connect()
  await page.pass()
  expect(page.editor().status).toBe('saved')
  expect(vi.mocked(toast).mock.lastCall?.[3]).toContain('灯塔灭了')
})

it.each([
  ['waits to be saved', true],
  ['comes from its field as that goes', false],
])('names the text someone else deletes with the words on it, where what was written %s', async (_, waits) => {
  const page = open()
  if (waits) {
    page.hold()
    page.writeText('油画')
  }
  page.others('node.delete', 't')
  if (!waits) page.writeText('油画')
  await page.pass()
  expect(vi.mocked(toast).mock.lastCall?.[3]).toBe('「片段」的文字\n油画')
})

it('says that a number not saved yet of a card someone else deletes is dropped', async () => {
  const page = open()
  page.disconnect()
  act(() => setRecipe(page.store, 'p', { count: 4 }))
  page.others('node.delete', 'p')
  page.connect()
  await page.pass()
  expect([page.editor().status, told()]).toEqual(['saved', ['卡片已删除，未保存的改动已丢弃']])
})

it('hands over the words left in a field once the right to edit is taken away', () => {
  const page = open()
  act(() => page.store.set({ principal: { ...page.store.state.principal, scopes: ['view'] } }))
  page.write('灯塔灭了')
  expect(page.shown().prompt).toBe(PROMPT)
  expect(vi.mocked(toast).mock.lastCall).toMatchObject(['仅查看，未保存的改动已丢弃', 10_000, undefined, '「灯塔亮了」的提示词\n灯塔灭了'])
})

it('goes on with what waits after 重新打开 loads the page anew', async () => {
  const page = open()
  const session = keepsSession()
  page.disconnect()
  page.write('灯塔灭了')
  void reopen()
  expect(loadPage).toHaveBeenCalled()
  const { doc, ...state } = page.store.state
  const next = new Store({ ...state, runs: [], document: { ...doc, nodes: page.nodes() } } as never, { state: 'idle' })
  page.saves.mockClear()
  resumeEdits(next)
  await page.pass()
  expect(next.state.doc.nodes['p']!.params).toMatchObject({ name: '灯塔灭了', recipe: { prompt: '灯塔灭了' } })
  expect(page.saves.mock.calls.map(([{ command, args }]) => [command, args])).toEqual([
    ['image.setRecipe', { id: 'p', recipe: { prompt: '灯塔灭了' }, name: '灯塔灭了' }],
  ])
  expect(session.size).toBe(0)
})

it('asks before 重新打开 loses a mask that could not be stored, and stays on 取消', async () => {
  vi.mocked(loadPage).mockClear()
  void endsInEdit({ name: '「灯塔」的局部重绘', card: 'p', place: 'p/s/mask', store: () => Promise.reject(new Error('磁盘已满')) })
  const question = mount(<LeaveQuestion />)
  for (const [answer, loads] of [
    ['取消', 0],
    ['重新打开', 1],
  ] as const) {
    await question.settle(() => void reopen())
    expect(question.text()).toBe('选区没有保存，重新打开后会丢失重新打开取消')
    await question.click(answer)
    await question.settle()
    expect([vi.mocked(loadPage).mock.calls.length, question.said()]).toEqual([loads, []])
  }
})

it('keeps what waits for who made it while someone else is signed in, who neither sees nor saves it', async () => {
  const page = open()
  const session = keepsSession()
  page.disconnect()
  page.write('灯塔灭了')
  signIn(page, 'you')
  act(() => setRecipe(page.store, 'p', { count: 2 }))
  await page.pass()
  expect([page.shown(), page.kept().prompt, page.saves.mock.calls.length]).toEqual([{ ...page.kept(), count: 2 }, PROMPT, 1])
  signIn(page, 'me')
  await page.pass()
  expect([page.kept(), session.size]).toEqual([{ name: '灯塔灭了', prompt: '灯塔灭了', count: 2 }, 0])
})

it('drops nothing of who is signed in when the project refuses what someone else sent before', async () => {
  const page = open()
  keepsSession()
  page.troubles.push('refused')
  const release = page.hold()
  page.write('灯塔灭了')
  await page.pass()
  signIn(page, 'you')
  act(() => setRecipe(page.store, 'p', { count: 2 }))
  await release()
  expect([page.kept().count, told()]).toEqual([2, []])
})
