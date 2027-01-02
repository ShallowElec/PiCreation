import type { Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { askedQuestions } from '@picreation/kernel/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { api, client } from '../bridge'
import { mount } from '../fakeDom'
import { useStay } from '../modal'
import { placeAt } from '../places/places'
import { Store, type State } from '../store'
import { AskPanel } from './AskPanel'

// The page's modules read the window and location at import; React checks the window for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const usd = { amount: 0, currency: 'USD' }

function panel(at: Partial<State>) {
  vi.spyOn(api, 'agentLearning').mockResolvedValue({ enabled: false, revision: 0, entries: [] })
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const session = {
    documentId: 'd',
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    backend: { models: [], backends: [], runsOn: {} },
    contributions: {
      entries: [
        ...APP_COMMANDS.map((data) => ({ ...app, kind: 'commands', id: data.id, data })),
        ...APP_KEYBINDINGS.map((data) => ({ ...app, kind: 'keybindings', id: data.command, data })),
      ],
    },
    downloads: { downloads: [] },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    llmSpent: [],
    spent: [],
    principal: { scopes: ['view', 'edit', 'run', 'own'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ home: false, ...at })
  const page = mount(<AskPanel store={store} />)
  return { store, page, hasLine: () => page.tagged('textarea').some((field) => field['aria-label'] === '对小派说') }
}

it.each(['script', 'board', 'edit'] as const)('opens by its key on %s, but for an IME and one who may only look', async (workspace) => {
  const { store, page, hasLine } = panel({ workspace })
  const slash = (isComposing: boolean, keyCode = 191) =>
    page.settle(() => void window.dispatchEvent(Object.assign(new Event('keydown'), { key: '/', altKey: false, isComposing, keyCode })))
  const seen: boolean[] = []
  for (const [composing, code] of [[true], [false, 229], [false]] as const) {
    await slash(composing, code)
    seen.push(hasLine())
  }
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view'] } }))
  await slash(false)
  expect([seen, hasLine(), store.state.workspace]).toEqual([[false, false, true], false, workspace])
})

it('keeps what is not sent yet when it is closed, and stays open from one page to the next', async () => {
  const { store, page, hasLine } = panel({ workspace: 'script', agentLine: true })
  await page.type('对小派说', '把雨声改小')
  await page.settle(() => store.set({ workspace: 'canvas' }))
  const turned = page.valueOf('对小派说')
  await page.settle(() => store.set({ agentLine: false }))
  const closed = hasLine()
  await page.settle(() => store.set({ openAgent: true }))
  expect([turned, closed, page.valueOf('对小派说')]).toEqual(['把雨声改小', false, '把雨声改小'])
})

it.each([
  ['its button on a page by Escape', { workspace: 'script' }, true, 1],
  ['its button over a place by Escape', { place: { place: 'models' } }, true, 1],
  ['nothing on the canvas, where Space moves the picture', { workspace: 'canvas' }, true, 0],
  ['nothing as anything else closes it', { workspace: 'script' }, false, 0],
] as const)('leaves the keys to %s', async (_, at, byKey, times) => {
  const { store, page, hasLine } = panel(at)
  await page.settle(() => store.set({ openAgent: true }))
  const focus = vi.fn()
  vi.spyOn(document, 'querySelector').mockImplementation((query) => (query === '.ask-agent' ? ({ focus } as never) : null))
  onTestFinished(() => void vi.restoreAllMocks())
  if (byKey) await page.fire('keydown', 'agent-line', { key: 'Escape' })
  else await page.settle(() => store.set({ agentLine: false }))
  expect([hasLine(), focus.mock.calls.length]).toEqual([false, times])
})

it('stays by 去设置 on a page that keeps the window, such as a token shown once', async () => {
  const at = placeAt('external-agents')
  const { store, page } = panel({ place: at, agent: { providers: [], running: [], receipts: [] } as never })
  await page.settle(() => store.set({ openAgent: true }))
  const refused = vi.fn()
  function Keeps() {
    useStay(refused)
    return null
  }
  page.show(
    <>
      <AskPanel store={store} />
      <Keeps />
    </>,
  )
  await page.click('去设置')
  expect([store.state.place, store.state.agentLine, refused.mock.calls.length]).toEqual([at, true, 1])
})

it('has the caret after the words left unsent as it opens again', async () => {
  const { store, page } = panel({ agentDraft: '把雨声改小' })
  await page.settle(() => store.set({ openAgent: true }))
  expect([page.focused(), page.caret()]).toEqual(['对小派说', '把雨声改小'.length])
})

it('stays open as a place slides over the page, and closes once the project page opens, which has a field of its own', async () => {
  const { store, page, hasLine } = panel({ agentLine: true })
  await page.settle(() => store.set({ place: { place: 'models' } }))
  const overPlace = hasLine()
  await page.settle(() => store.set({ home: true }))
  expect([overPlace, hasLine(), store.state.agentLine]).toEqual([true, false, false])
})

/** The edit page following `t1`, whose monitor ends at `monitor`, in a window 1440 wide with the conversation 420 wide at its right edge. */
function following(monitor: number) {
  const running = { turn: 't1', client, status: '正在剪辑', spent: [], model: { spent: usd, cap: usd } }
  const agent = { providers: [{ loggedIn: 'api_key' }], running: [running], receipts: [] } as never
  const box = (left: number, right: number, top: number, bottom: number) => ({
    left,
    right,
    top,
    bottom,
    width: right - left,
    height: bottom - top,
  })
  vi.stubGlobal('requestAnimationFrame', (next: () => void) => (queueMicrotask(next), 1))
  const { store, page, hasLine } = panel({ workspace: 'edit', agent })
  // What the page lays out: this DOM has no layout.
  vi.spyOn(document, 'querySelector').mockImplementation((query) =>
    query.endsWith('.film-monitor') ? ({ getBoundingClientRect: () => box(300, monitor, 100, 500) } as never) : null,
  )
  onTestFinished(() => void vi.restoreAllMocks())
  const edits = async () => {
    await page.fire('laid out', 'ask-panel', {}, { getBoundingClientRect: () => box(1008, 1428, 54, 600) })
    await page.settle(() => store.set({ agentEdit: { workspace: 'edit', piece: 'dock' } }))
  }
  return { store, page, hasLine, edits }
}

it.each<[string, Partial<State>]>([
  ['the turn ends', { agent: { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [] } as never }],
  ['the person turns to another page', { workspace: 'script', agentManual: 't1' }],
])('folds off the monitor while 小派 edits there, and stays folded as %s', async (_, then) => {
  const { store, page, hasLine, edits } = following(1100)
  await page.settle(() => store.set({ agentLine: true }))
  const before = hasLine()
  await edits()
  const during = hasLine()
  await page.settle(() => store.set(then))
  expect([before, during, hasLine()]).toEqual([true, false, false])
})

it('folds off an edit drawn once the turn is over, and its button says that there is something new', async () => {
  const { store, page, hasLine, edits } = following(1100)
  const said = { turn: 't1', parts: [{ is: 'said', text: '突出了灯塔。' }], ended: { outcome: 'done' } }
  const agent = { ...store.state.agent!, running: [] }
  await page.settle(() =>
    store.set({ agentLine: true, agent, followPrompt: { turn: 't1' }, talk: { documentId: 'd', turns: [said] } as never }),
  )
  await edits()
  expect([hasLine(), store.state.unread]).toEqual([false, true])
})

it.each([
  ['folds as it grows over the edit while the turn goes on', true, false],
  ['stays as its answer grows over the edit once the turn is over', false, true],
])('%s', async (_, runs, stays) => {
  let grown = () => {}
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(next: () => void) {
        grown = next
      }
      observe() {}
      disconnect() {}
    },
  )
  // Clear of the conversation until that grows.
  const { store, page, hasLine, edits } = following(1000)
  await page.settle(() => store.set({ agentLine: true, followPrompt: { turn: 't1' } as never }))
  await edits()
  const before = hasLine()
  if (!runs) await page.settle(() => store.set({ agent: { ...store.state.agent!, running: [] } }))
  await page.fire('laid out', 'ask-panel', {}, { getBoundingClientRect: () => ({ left: 900, right: 1428, top: 54, bottom: 800 }) })
  await page.settle(() => grown())
  expect([before, hasLine()]).toEqual([true, stays])
})

it('folds at 跟随小派, though that is pressed in it', async () => {
  const { store, page, hasLine, edits } = following(1100)
  await page.settle(() => store.set({ agentLine: true, agentManual: 't1' }))
  await edits()
  await page.fire('pointerdown', 'ask-panel')
  const before = hasLine()
  await page.click('跟随小派')
  expect([before, hasLine()]).toEqual([true, false])
})

it('comes back for a question, though the turn goes on', async () => {
  const { store, page, hasLine, edits } = following(1100)
  await page.settle(() => store.set({ agentLine: true }))
  await edits()
  const during = hasLine()
  const asked = await askedQuestions((message) => expect.fail(message))
  onTestFinished(asked.close)
  const price = { cost: [], unpriced: [], hourly: [] }
  const more = { gives: [], facts: [], terms: [], cards: {}, irreversible: false, call: '', digest: '删除' }
  const line = { title: '删除', effect: 'edit' as const, modes: ['review' as const], price, ...more }
  const from = { who: 'agent:builtin\nwindow', turn: 't1', agent: '小派', account: 'owner', joins: false }
  await asked.questions.rule({ ...from, line, as: () => '删除' })
  await page.settle(() => store.set({ questions: asked.questions.pending() }))
  expect([during, hasLine(), page.text().includes('小派想删除'), page.focused()]).toEqual([false, true, true, undefined])
})

it.each<[string, number, Partial<State>]>([
  ['the monitor ends before it', 780, {}],
  ['the person is writing', 1100, { agentDraft: '再慢一点' }],
  ['the person edits what another agent wrote', 1100, { agentDrafts: [{ name: 'Codex', text: '第二镜放慢' }] }],
])('stays open when %s', async (_, monitor, at) => {
  const { store, page, hasLine, edits } = following(monitor)
  await page.settle(() => store.set({ agentLine: true, ...at }))
  await edits()
  expect(hasLine()).toBe(true)
})

type Followed = ReturnType<typeof following>
const opens = ({ page, store }: Followed) => page.settle(() => store.set({ openAgent: true }))
it.each<[string, (on: Followed) => Promise<unknown>]>([
  ['opens it, before the first edit', opens],
  [
    'opens it again',
    async (on) => {
      await on.page.settle(() => on.store.set({ agentLine: true }))
      await on.edits()
      await opens(on)
    },
  ],
  [
    'presses inside it',
    async ({ page, store }) => {
      await page.settle(() => store.set({ agentLine: true }))
      await page.fire('pointerdown', 'ask-panel')
    },
  ],
  [
    'goes through it by key',
    async ({ page, store }) => {
      await page.settle(() => store.set({ agentLine: true }))
      await page.fire('keydown', 'ask-panel')
    },
  ],
])('stays for the rest of the turn once the person %s', async (_, uses) => {
  const on = following(1100)
  await uses(on)
  await on.edits()
  expect(on.hasLine()).toBe(true)
})
