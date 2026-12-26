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

it('reopening the same draft on the canvas cannot submit it twice while waiting for the first turn', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise(() => undefined))
  const { store, shown } = line()
  await shown.type(FIELD, '灯塔')
  await shown.press(FIELD, 'Enter')
  shown.show(null)
  shown.show(<PromptLine store={store} open close={() => undefined} field={createRef()} />)
  expect(shown.valueOf(FIELD)).toBe('灯塔')
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('灯塔')
})

it('a late reply after a handover neither enters the new history nor releases the new person’s pending prompt', async () => {
  let taken!: (answer: { turn: string }) => void
  const prompt = vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise((resolve) => (taken = resolve)))
  const { store, shown } = line()
  await shown.type(FIELD, '灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => store.set({ principal: { ...store.state.principal, account: 'bob' }, agentSending: null, agentDraft: '' }))
  prompt.mockReturnValue(new Promise(() => undefined))
  await shown.type(FIELD, '海岸')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => taken({ turn: 't1' }))
  await shown.press(FIELD, 'Enter')
  expect(store.state.agentPrompts).toEqual([])
  expect(prompt.mock.calls).toEqual([['灯塔'], ['海岸']])
})

it('does not attach an old turn to a reopened document in the same window', async () => {
  const pending = Promise.withResolvers<{ turn: string }>()
  vi.spyOn(api, 'agentPrompt').mockReturnValueOnce(pending.promise)
  const { store, shown } = line()
  await shown.type(FIELD, '灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => store.set({ documentId: 'reopened' }))
  await shown.settle(() => pending.resolve({ turn: 'old' }))
  expect(store.state.agentPrompts).toEqual([])
  expect(shown.valueOf(FIELD)).toBe('灯塔')
})

it('sending a reviewed proposal leaves even an identical studio draft alone', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  const { store, shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  await shown.settle(() => store.set({ agentDrafts: [{ name: 'Codex', text: '雾中灯塔' }] }))
  await shown.click('发送草稿')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('雾中灯塔')
  expect(shown.valueOf(FIELD)).toBe('雾中灯塔')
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
