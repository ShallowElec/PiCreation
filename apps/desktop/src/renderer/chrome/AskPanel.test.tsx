import type { Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { expect, it, onTestFinished, vi } from 'vitest'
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

function panel(at: Partial<State>) {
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
  return { store, page, hasLine: () => page.tagged('textarea').some((field) => field['aria-label'] === '让 Agent 做') }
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
  await page.type('让 Agent 做', '把雨声改小')
  await page.settle(() => store.set({ workspace: 'canvas' }))
  const turned = page.valueOf('让 Agent 做')
  await page.settle(() => store.set({ agentLine: false }))
  const closed = hasLine()
  await page.settle(() => store.set({ openAgent: true }))
  expect([turned, closed, page.valueOf('让 Agent 做')]).toEqual(['把雨声改小', false, '把雨声改小'])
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
  expect([page.focused(), page.caret()]).toEqual(['让 Agent 做', '把雨声改小'.length])
})

it.each([
  ['a place slides over the page', { place: { place: 'models' } }],
  ['the project page, which has a field of its own, opens', { home: true }],
] as const)('closes once %s', async (_, at) => {
  const { store, page, hasLine } = panel({ agentLine: true })
  const before = hasLine()
  await page.settle(() => store.set(at))
  expect([before, hasLine(), store.state.agentLine]).toEqual([true, false, false])
})
