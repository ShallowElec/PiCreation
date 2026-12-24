import { CommandError, defineCommand, type NodeRecord, type Transaction } from '@picreation/core'
import { IMAGE, readImage } from '@picreation/kernel/shared/image'
import { placeAfter, withDrafts, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { anyArgs, openProject } from '../fakeProject'
import { changeStep, endVisit, setSince, useFilm, type FilmEditor } from '../film/project'
import { toast } from '../toast'
import { runSteps } from './image'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock('../toast', () => ({ toast: vi.fn() }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(toast).mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const write = (tx: Transaction, id: string, change: (steps: Step[]) => Step[]) => {
  const node = tx.document.nodes[id]!
  tx.put('nodes', { ...node, params: { ...node.params, steps: change(readImage(node)!.steps) } })
}
const commands = [
  defineCommand({
    id: 'image.putStep',
    title: '添加步骤',
    effect: 'edit',
    args: anyArgs<{ id: string; after: string | null; step: Step }>(),
    run: (tx, { id, after, step }) =>
      write(tx, id, (had) => {
        const steps = had.filter((s) => s.draft === undefined)
        const at = placeAfter(steps, after)
        if (at < 0) throw new CommandError(`this picture has no step ${after}`)
        return steps.toSpliced(at, 0, step.on ? step : { ...step, draft: 'owner' })
      }),
  }),
  defineCommand({
    id: 'image.setSteps',
    title: '修改编辑步骤',
    effect: 'edit',
    args: anyArgs<{ id: string; steps: Step[] }>(),
    run: (tx, { id, steps }) =>
      write(tx, id, (had) => withDrafts(steps, steps.some((s) => s.draft) ? had.filter((s) => s.draft === undefined) : had)),
  }),
  defineCommand({ id: 'node.delete', title: '删除', effect: 'edit', args: anyArgs<string>(), run: (tx, id) => tx.remove('nodes', id) }),
]

const step = (id: string, settings: Step['settings'], more: Partial<Step> = {}): Step => ({
  ...{ id, kind: 'test.steps:paint', version: 1, on: true, settings },
  ...more,
})
/** Picture `p` with `steps`, or with no list of them, open on a page that a second window of the same person's works beside. */
function open(...steps: Step[]) {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 256, outputs: {}, ...(steps.length && { steps }) }
  const p: NodeRecord = { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }
  const session = {
    principal: { id: 'me', scopes: ['view', 'edit', 'run'] },
    project: { dir: '/projects/tide', name: '潮汐' },
    contributions: { entries: [] },
  }
  const page = openProject(commands, { nodes: { p }, edges: {} }, session)
  let editor!: FilmEditor
  function Page() {
    editor = useFilm(page.store)
    return null
  }
  mount(<Page />)
  return {
    ...page,
    editor: () => editor,
    /** Sets `settings` of step `id`, or of a tool in hand that was taken in place of the draft `over`. */
    set: (id: string, settings: Step['settings'], how: Partial<Parameters<typeof changeStep>[4]> = {}) =>
      act(() => changeStep(page.store, 'p', id, settings, { version: 1, ...how })),
    /** What the other window sets its tool `id` to, or has it run. */
    otherTool: (id: string, settings: Step['settings'], on = false) =>
      page.others('image.putStep', { id: 'p', after: null, step: step(id, settings, { on }) }),
    kept: () => readImage(page.nodes()['p'])!.steps,
  }
}
const taken = (over?: string) => ({ taken: { kind: 'test.steps:paint', version: 1, settings: { text: '' }, after: null, over } })
/** Steps by their ids, a draft with a mark, and their words. */
const said = (steps: readonly Step[]) => steps.map((s) => `${s.id}${s.draft ? '?' : ''} ${String(s.settings['text'])}`)

it('sends what is typed in a visit of a field after a pause or as it is left, each time as of that visit', async () => {
  const page = open(step('s', { text: '' }))
  const sent = () => page.saves.mock.calls.map(([{ visit }]) => visit)
  page.set('s', { text: '一' }, { visit: 'v' })
  await page.pass(200)
  page.set('s', { text: '一束' }, { visit: 'v' })
  await page.pass(300)
  expect(sent()).toEqual([])
  await page.pass(50)
  expect([sent(), said(page.kept())]).toEqual([['v'], ['s 一束']])
  for (const [text, visit] of [
    ['一束光', 'v'],
    ['月光', 'w'],
  ] as const) {
    page.set('s', { text }, { visit })
    act(() => endVisit(page.store, visit))
    await page.pass()
  }
  expect([sent(), said(page.kept())]).toEqual([['v', 'v', 'w'], ['s 月光']])
})

it('sends what one tool after another is set to in a row, each once the one before is answered', async () => {
  const page = open(step('s', { text: '' }))
  const release = page.hold()
  page.set('s', { text: '日' })
  page.set('d', { text: '月' }, taken())
  await page.pass()
  expect(page.saves).toHaveBeenCalledTimes(1)
  await release()
  expect([page.saves.mock.calls.length, said(page.kept())]).toEqual([2, ['d? 月', 's 日']])
})

it('sets a tool on a picture that a plugin made without a list of steps', async () => {
  const page = open()
  page.set('d', { text: '月' }, taken())
  await page.pass()
  expect([said(page.kept()), vi.mocked(toast).mock.calls]).toEqual([['d? 月'], []])
})

it('runs a step only once this page has the project with what was set of it, though the project has it before', async () => {
  const page = open(step('s', { text: '' }))
  const ran = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  page.troubles.push('no news')
  page.set('s', { text: '日' })
  void runSteps(page.store, 'p')
  await page.pass(5000)
  expect([said(page.kept()), ran.mock.calls.length]).toEqual([['s 日'], 0])
  expect(vi.mocked(toast).mock.lastCall?.[0]).toBe('「灯塔」：未连接，未运行')
  page.connect()
  void runSteps(page.store, 'p')
  await page.pass()
  expect(ran).toHaveBeenCalledTimes(1)
})

const NEW = { version: 2 }
const whole = (id: string): StepCheck[] => [{ id, costs: [], settings: { text: '旧', strength: 1 } }]
it.each<[string, (page: ReturnType<typeof open>) => unknown, string, object | undefined]>([
  ['a step', (page) => page.set('s', { text: '新' }, NEW), 's', undefined],
  [
    'the tool in hand',
    (page) => page.set('d', { text: '新' }, { ...NEW, ...taken() }),
    'd',
    { tool: { after: null, step: step('d', { text: '' }, { on: false, draft: 'owner' }) } },
  ],
])('sends what is set of %s of an older plugin version with the rest as the plugin has it now', async (_, set, id, tool) => {
  const page = open(step('s', { text: '旧' }))
  const answer = Promise.withResolvers<StepCheck[]>()
  const check = vi.spyOn(api, 'checkSteps').mockReturnValue(answer.promise)
  set(page)
  await page.pass(1000)
  expect([check.mock.calls, page.saves.mock.calls, setSince(page.store, 'p', id)]).toEqual([[['p', tool]], [], { text: '新' }])
  answer.resolve(whole(id))
  await page.pass()
  expect(page.kept().find((s) => s.id === id)).toMatchObject({ version: 2, settings: { text: '新', strength: 1 } })
  expect(page.editor().status).toBe('saved')
})

it.each<[string, () => Promise<StepCheck[]>]>([
  ['is starting', () => Promise.resolve([{ id: 's', costs: [], blocker: '插件正在启动', cause: 'starting' }])],
  ['cannot be asked', () => Promise.reject(new Error('network error'))],
])('keeps what is set of a step while its plugin %s, and asks again', async (_, first) => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const page = open(step('s', { text: '旧' }))
  vi.spyOn(api, 'checkSteps').mockImplementationOnce(first).mockResolvedValue(whole('s'))
  page.set('s', { text: '新' }, NEW)
  await page.pass()
  expect([page.saves.mock.calls.length, setSince(page.store, 'p', 's')]).toEqual([0, { text: '新' }])
  await page.pass(2000)
  expect([said(page.kept()), page.editor().status]).toEqual([['s 新'], 'saved'])
})

it('hands over the words set of a step whose plugin is gone meanwhile, which nothing can bring up to date', async () => {
  const page = open(step('s', { text: '旧' }))
  const detail = 'ENOENT: no such file or directory'
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's', costs: [], blocker: '插件已移除', cause: 'missing', detail }])
  page.set('s', { text: '新' }, NEW)
  await page.pass()
  expect([said(page.kept()), page.editor().status, page.saves.mock.calls.length]).toEqual([['s 旧'], 'saved', 0])
  expect(vi.mocked(toast).mock.calls).toEqual([['插件已移除', 10_000, undefined, `「灯塔」的编辑步骤\n新\n\n${detail}`]])
})

it.each<[string, (page: ReturnType<typeof open>) => void]>([
  [
    'while what this one set waited',
    (page) => {
      page.disconnect()
      page.set('d', { text: '月' }, taken())
      page.otherTool('e', { text: '日' })
      page.connect()
    },
  ],
  [
    'after this one took its tool, whose mask was still being stored',
    (page) => {
      page.otherTool('e', { text: '日' })
      page.set('d', { text: '月' }, taken())
    },
  ],
])('asks which tool stays where the person’s other window set another %s', async (_, meet) => {
  for (const [whose, left] of [
    ['mine', ['d? 月']],
    ['theirs', ['e? 日']],
  ] as const) {
    const page = open()
    meet(page)
    await page.pass()
    expect([said(page.kept()), page.editor().asked.length]).toEqual([['e? 日'], 1])
    page.editor().answer(whose, page.editor().asked)
    await page.pass()
    expect([said(page.kept()), page.editor().status]).toEqual([left, 'saved'])
  }
})

it.each<[string, (page: ReturnType<typeof open>) => void, string[]]>([
  ['the draft it was taken in place of', () => undefined, ['e? 月']],
  ['that draft, which the other window ran meanwhile', (page) => page.otherTool('d', { text: '日' }, true), ['d 日', 'e? 月']],
  [
    'a step someone else added meanwhile',
    (page) => page.others('image.setSteps', { id: 'p', steps: [step('s', { text: '星' })] }),
    ['e? 月', 's 星'],
  ],
])('asks nothing as a tool is set over %s', async (_, meanwhile, left) => {
  const page = open(step('d', { text: '日' }, { on: false, draft: 'owner' }))
  page.disconnect()
  page.set('e', { text: '月' }, taken('d'))
  meanwhile(page)
  page.connect()
  await page.pass()
  expect([said(page.kept()), page.editor().asked]).toEqual([left, []])
})

it('keeps the words of a tool as someone deletes the step it stands after while they are on their way', async () => {
  const page = open(step('s', { text: '日' }))
  const release = page.hold()
  page.set('d', { text: '月' }, { taken: { ...taken().taken, after: 's' } })
  await page.pass()
  page.others('image.setSteps', { id: 'p', steps: [] })
  await release()
  expect([said(page.kept()), page.editor().status, vi.mocked(toast).mock.calls]).toEqual([['d? 月'], 'saved', []])
})

it('sets what was written in a tool while the press that ran it was on its way of the step it became, and asks nothing', async () => {
  const page = open()
  page.disconnect()
  page.set('d', { text: '月' }, taken())
  page.otherTool('d', { text: '' }, true)
  page.connect()
  await page.pass()
  expect([said(page.kept()), page.editor().asked]).toEqual([['d 月'], []])
})

it('asks about words written in a tool while the other window undid what it was set to, and brings it back whole', async () => {
  const page = open()
  page.others('image.putStep', { id: 'p', after: null, step: step('d', { text: '日', mask: 'm' }, { on: false }) })
  page.disconnect()
  page.set('d', { text: '日落' }, taken())
  page.undoTheirs()
  page.connect()
  await page.pass()
  expect([page.kept(), page.editor().asked.length]).toEqual([[], 1])
  page.editor().answer('mine', page.editor().asked)
  await page.pass()
  expect(page.kept()).toEqual([step('d', { text: '日落', mask: 'm' }, { on: false, draft: 'owner' })])
})

it.each([
  [
    'a step someone else removed',
    '步骤已删除，未保存的文字可在详情中复制',
    '「灯塔」的编辑步骤',
    ['image.setSteps', { id: 'p', steps: [] }],
  ],
  ['a step of a card someone else deleted', '卡片已删除，未保存的文字可在详情中复制', '「灯塔」的编辑步骤', ['node.delete', 'p']],
] as const)('hands over the words written in %s', (_, says, place, [command, args]) => {
  const page = open(step('s', { text: '日' }))
  page.others(command, args)
  page.set('s', { text: '日落' })
  expect(vi.mocked(toast).mock.calls).toEqual([[says, 10_000, undefined, `${place}\n日落`]])
})
