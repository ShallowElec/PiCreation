import type { Session } from '@picreation/kernel/shared/api'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { register } from '../unsaved'
import { PromptLine } from './PromptLine'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const FIELD = '让 Agent 做'

/** The open line of a page with a provider logged in. */
function line() {
  const session = { document: { nodes: {}, edges: {} }, runs: [], plugins: { plugins: [] }, principal: { scopes: ['view', 'edit'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ agent: { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [] } as never })
  const shown = mount(<PromptLine store={store} open close={() => undefined} field={createRef()} />)
  return { store, shown }
}

it('sends a prompt once when Enter is pressed again before the agent has taken it', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise(() => undefined))
  const { shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('雾中灯塔')
})

it('asks nothing of the agent, and keeps the words, while an edit it would not see cannot be saved', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't2' })
  const forget = register({ left: () => '剧本：未连接', save: () => Promise.resolve(false) })
  const { shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  await shown.press(FIELD, 'Enter')
  forget()
  expect([prompt.mock.calls, shown.valueOf(FIELD)]).toEqual([[], '雾中灯塔'])
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('雾中灯塔')
})

it('keeps what is typed while a prompt is on its way to the agent', async () => {
  let taken!: (answer: { turn: string }) => void
  vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise((resolve) => (taken = resolve)))
  const { shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.type(FIELD, '再画一张夜景')
  await shown.settle(() => taken({ turn: 't2' }))
  expect(shown.valueOf(FIELD)).toBe('再画一张夜景')
})

it('brings what its turn made into sight once, when the turn is over and the cards are there', async () => {
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  const { store, shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  await shown.press(FIELD, 'Enter')
  const receipt = { turn: 't1', outcome: 'done', entries: [], counts: { created: 1, changed: 0, generated: 0 } }
  await shown.settle(() => store.set({ agent: { ...store.state.agent, receipts: [receipt] } as never }))
  expect(store.state.bringIntoSight).toBeNull()
  const node = (id: string) => ({ [id]: { id, type: 'image', position: { x: 0, y: 0 }, params: {} } })
  await shown.settle(() => store.set({ doc: { nodes: node('n1'), edges: {} } }))
  expect(store.state.bringIntoSight?.ids).toEqual(['n1'])
  store.set({ bringIntoSight: null })
  await shown.settle(() => store.set({ doc: { nodes: { ...node('n1'), ...node('n2') }, edges: {} } }))
  expect(store.state.bringIntoSight).toBeNull()
})
