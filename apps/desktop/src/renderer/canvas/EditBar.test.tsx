import type { Contribution, OpenRequest, RunState, Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { EditBar } from './EditLayer'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

/** The edit view of picture `p`, whose step 指令编辑 is to run, its last run ended on a request as `request` says. */
async function editing(request: Partial<OpenRequest>) {
  const kind = 'test.steps:instruct'
  const data = { name: '指令编辑', version: 1, media: ['image'], needs: [], defaults: {}, settings: {} }
  const contribution = {
    kind: 'editSteps',
    plugin: 'test.steps',
    id: 'instruct',
    enabled: true,
    data,
  } as unknown as Contribution<'editSteps'>
  const params = {
    name: '灯塔',
    recipe: null,
    results: [{ asset: `${'a'.repeat(64)}.png`, width: 400, height: 300 }],
    current: 0,
    size: 260,
    steps: [{ id: 's', on: true, kind, version: 1, settings: {} }],
    outputs: {},
  }
  const run: RunState = { node: 'p', state: 'failed', kind: 'steps', message: '连接中断', interrupted: true, request: 'r1' }
  const store = new Store(
    {
      document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
      rev: 0,
      runs: [run],
      openRequests: [{ id: 'r1', title: '指令编辑', node: 'p', kind: 'steps', platform: '云平台', at: 1, status: 'lost', ...request }],
      backend: { models: [], backends: [], runsOn: {} },
      plugins: { plugins: [] },
      contributions: { entries: [contribution] },
      preferences: { keys: {} },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const calls: string[] = []
  vi.spyOn(api, 'reconnect').mockImplementation(async (id) => void calls.push(`reconnect ${id}`))
  vi.spyOn(api, 'runSteps').mockImplementation(async (id) => void calls.push(`run ${id}`))
  const none = () => undefined
  const page = mount(
    <EditBar store={store} id="p" step={null} held={false} settings={false} back="画布" onStep={none} onHold={none} onExit={none} />,
  )
  await page.settle()
  return { page, calls }
}

it.each<[string, Partial<OpenRequest>, string, RegExp, string[]]>([
  [
    'waits for the job a step lost, at no cost, and runs nothing',
    { reconnects: true },
    '重新连接',
    /继续等待已提交的任务，不会再次计费/,
    ['reconnect r1'],
  ],
  ['fetches the result that is paid for already', { reconnects: true, unfetched: true }, '取回结果', /不会再次计费/, ['reconnect r1']],
  ['orders anew what may have been charged for, as it says', { status: 'unknown' }, '运行', /会再次计费/, ['run p']],
  ['runs again what the platform made nothing of', { status: 'failed' }, '运行', /^(?!.*计费)/, ['run p']],
])('the run button of the edit view %s', async (_, request, word, says, called) => {
  const { page, calls } = await editing(request)
  const ways = page.said().filter((name) => /^(重新连接|取回结果|运行)/.test(name))
  expect(ways).toEqual([expect.stringMatching(new RegExp(`^${word}`))])
  expect(ways[0]).toMatch(says)
  await page.click(ways[0]!)
  await page.settle()
  expect(calls).toEqual(called)
})

it('the run button of the edit view does nothing while the plugin of the platform that has the job is off, and says so', async () => {
  const { page, calls } = await editing({ reconnects: true, away: true })
  expect(page.tagged('button').some((b) => String(b['data-tip'] ?? b['aria-description']).includes('「云平台」插件没有在运行'))).toBe(true)
  expect(calls).toEqual([])
})
