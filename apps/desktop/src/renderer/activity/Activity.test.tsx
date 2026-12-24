import type { ActivityNews, ActivityPage, ActivityView } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Activity } from './Activity'

// The page's modules read the window at import, and React checks it for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const entry = (id: string, more: Partial<ActivityView> = {}): ActivityView => ({
  id,
  at: Date.now() - 1000,
  kind: 'tool',
  actor: 'external:codex',
  name: 'Codex',
  title: '修改参数',
  outcome: 'done',
  ...more,
})
const page = (entries: ActivityView[], more: Partial<ActivityPage> = {}): ActivityPage => ({
  entries,
  more: false,
  turns: {},
  unsaved: false,
  ...more,
})
const setting = (id: string) =>
  entry(id, { kind: 'setting', title: '修改设置', changes: [{ field: 'new.count', before: { value: 1 }, after: { value: 4 } }] })

let hear: (news: ActivityNews) => void
beforeEach(() => {
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: typeof hear) => {
    if (channel === 'activity') hear = listener
    return () => undefined
  }) as unknown as typeof api.on)
})

async function shown(project: ActivityPage, own = page([]), count = 4, broken?: Error) {
  vi.spyOn(api, 'activity').mockImplementation(({ before }) =>
    Promise.resolve(before === undefined ? project : page([entry('older', { title: '更早的一步', at: 1 })])),
  )
  if (broken) vi.mocked(api.activity).mockRejectedValueOnce(broken)
  vi.spyOn(api, 'ownActivity').mockResolvedValue(own)
  const store = new Store(
    {
      runs: [],
      document: { nodes: { p1: { id: 'p1', type: 'image', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }, edges: {} },
      backend: { models: [], backends: [] },
      models: { models: [], folders: [], found: [] },
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0' },
      preferences: defaultPreferences('1.0.0'),
      settings: { ...defaultSettings([]), count },
      history: {},
      principal: { scopes: ['view', 'edit', 'own', 'admin'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'activity' } })
  const view = mount(<Activity store={store} />)
  await view.settle()
  return { ...view, store }
}

it('says who did what, what changed, and why a step came to nothing', async () => {
  const change = {
    targets: [{ id: 'p1', name: '灯塔' }],
    changes: [{ node: 'p1', field: 'recipe.steps', before: { value: 4 }, after: { value: 8 } }],
  }
  const refused = entry('b', { title: '删除图片', outcome: 'refused', reason: '没有权限' })
  const view = await shown(page([refused, entry('a', change)]))
  for (const words of ['Codex', '修改参数「灯塔」', '步数：4 → 8', '删除图片', '被拒', '没有权限']) expect(view.text()).toContain(words)
})

it('says what became of the work of an agent the person stopped', async () => {
  const stopped = { cancelled: 2, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 3 }
  const { text } = await shown(page([entry('s', { kind: 'agent', actor: 'user', name: undefined, title: '停止「Codex」', stopped })]))
  expect(text()).toMatch(/停止「Codex」.*取消 2 个，保留 3 张/)
})

it('goes to the card a step was of, and offers none for one deleted since', async () => {
  const gone = entry('b', { title: '移动', targets: [{ id: 'p2', name: '渡轮' }] })
  const view = await shown(page([gone, entry('a', { targets: [{ id: 'p1', name: '灯塔' }] })]))
  expect(view.text()).toContain('已删除')
  expect(view.said()).not.toContain('移动「渡轮」')
  // The list's row is of the task; the step's own button has the title alone.
  await view.click('修改参数「灯塔」')
  expect(view.store.state).toMatchObject({ place: { place: 'canvas' }, showNode: 'p1' })
})

it('puts a setting back at once while it is as that change left it', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue(undefined as never)
  const view = await shown(page([]), page([setting('a')]))
  await view.click('撤销')
  expect(save).toHaveBeenCalledWith({ count: 1 })
})

it('says what a setting is now and asks before it puts back one changed again since', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue(undefined as never)
  const view = await shown(page([]), page([setting('a')]), 9)
  await view.click('撤销')
  expect(save).not.toHaveBeenCalled()
  expect(view.text()).toContain('现在是「9」')
  await view.click('仍然撤销')
  expect(save).toHaveBeenCalledWith({ count: 1 })
})

it('offers no way back for a setting that a project’s record tells of', async () => {
  const view = await shown(page([setting('a')]))
  expect(view.text()).toContain('修改设置')
  expect(view.said()).not.toContain('撤销')
})

it('shows what could be read when a record could not, says so, and reads it again when asked', async () => {
  const view = await shown(page([entry('a')]), page([setting('b')]), 4, new Error('offline'))
  expect(view.text()).toContain('有些活动没有读到')
  expect(view.text()).toContain('修改设置')
  await view.click('重试')
  expect(view.text()).not.toContain('有些活动没有读到')
  expect(view.text()).toContain('修改参数')
})

it('undoes the step it shows by its revision, and offers that only while undo would take back that step', async () => {
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'nothing_to_undo', rev: 7, message: '' })
  const change = { changes: [{ node: 'p1', field: 'position' }], steps: [{ id: 1, rev: 7 }] }
  const view = await shown(page([entry('a', change)]))
  await view.settle(() => view.store.set({ rev: 7, history: { undo: '移动', undoRev: 5 } }))
  expect(view.said()).not.toContain('撤销')
  await view.settle(() => view.store.set({ history: { undo: '移动', undoRev: 7 } }))
  await view.click('撤销')
  expect(undo).toHaveBeenCalledWith(7, { step: 7 })
})

it('shows a step as it is made and as it ends', async () => {
  const view = await shown(page([]))
  expect(view.text()).toContain('接入 Agent')
  await view.settle(() => hear({ entry: entry('a', { outcome: 'running' }) }))
  expect(view.text()).toContain('进行中')
  await view.settle(() => hear({ entry: entry('a'), unsaved: true }))
  expect(view.text()).not.toContain('进行中')
  expect(view.text()).toContain('有些记录没有保存')
})

it('reads older steps when asked', async () => {
  const view = await shown(page([entry('a')], { more: true }))
  expect(view.text()).not.toContain('更早的一步')
  await view.click('更早的活动')
  expect(view.text()).toContain('更早的一步')
})

it('goes from task to task with the arrow keys, showing each', async () => {
  const later = entry('b', { title: '移动', actor: 'external:claude', name: 'Claude Code' })
  const view = await shown(page([later, entry('a', { at: 1000 })]))
  expect(view.headings()).toContain('移动')
  await view.fire('keydown', 'activity-task', { key: 'ArrowDown', preventDefault: () => undefined })
  expect(view.headings()).toContain('修改参数')
  expect(view.focused()).toContain('修改参数')
})
