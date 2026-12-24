import { defineCommand, type NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE, nameFromPrompt, readImage, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { TEXT } from '@picreation/kernel/shared/text'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { anyArgs, openProject } from '../fakeProject'
import { PromptField } from '../canvas/CardControls'
import { mount } from '../fakeDom'
import { LeaveQuestion } from '../chrome/LeaveQuestion'
import { resumeEdits, useFilm, type FilmEditor } from '../film/project'
import { loadPage } from '../reload'
import { Store } from '../store'
import { toast } from '../toast'
import { endsInEdit, reopen } from '../unsaved'
import { setRecipe, undo } from './commands'
import { applyFix, continueRuns, createSweep, createVariant, run, runAnew, runDraft, runSteps, runWithModels } from './image'
import { setText } from './text'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock('../toast', () => ({ toast: vi.fn() }))
vi.mock('../reload', () => ({ isReloading: () => false, loadPage: vi.fn() }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
beforeEach(() => {
  vi.useFakeTimers()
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
    args: anyArgs<{ id: string; params: NodeRecord['params'] }>(),
    run(tx, { id, params }) {
      const node = tx.document.nodes[id]!
      tx.put('nodes', { ...node, params: { ...node.params, ...params } })
    },
  }),
  defineCommand({ id: 'node.delete', title: '删除', effect: 'edit', args: anyArgs<string>(), run: (tx, id) => tx.remove('nodes', id) }),
]

const PROMPT = '灯塔亮了，船来了'
const backend = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }

/** A page on a project with picture `p`, made with `PROMPT`, which text `t` feeds; `editor` says how its edits are. */
function open() {
  const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 64, height: 64, count: 1 }, backend, PROMPT)
  const params: ImageParams = { name: nameFromPrompt(PROMPT), recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const p: NodeRecord = { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }
  const t: NodeRecord = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '片段', text: '水彩' } }
  const e = { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } }
  const session = {
    principal: { id: 'me', scopes: ['view', 'edit', 'run'] },
    project: { dir: '/projects/tide', name: '潮汐' },
    backend,
    contributions: { entries: [] },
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
    write: (prompt: string, was = PROMPT) => setRecipe(page.store, 'p', { prompt }, { prompt: was }),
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
  ['the text that feeds it', ({ store }) => setText(store, 't', '油画', '水彩'), ({ nodes }) => nodes()['t']!.params['text'], '油画'],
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
  setText(page.store, 't', '油画', '水彩')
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
  page.editor().answer('mine', page.editor().asked)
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

it('says that a number not saved yet of a card someone else deletes is dropped', async () => {
  const page = open()
  page.disconnect()
  setRecipe(page.store, 'p', { count: 4 })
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
    void reopen()
    await question.settle()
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
  setRecipe(page.store, 'p', { count: 2 })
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
  setRecipe(page.store, 'p', { count: 2 })
  await release()
  expect([page.kept().count, told()]).toEqual([2, []])
})
