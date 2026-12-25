import type { Receipt } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { CANVAS, placeAt } from '../places/places'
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

/**
 * The open line of a page with a provider logged in, whose one prompt went to a turn that ended with `receipt`, on a
 * canvas of `nodes`.
 */
function line(receipt?: Partial<Receipt>, nodes: object = {}) {
  const session = { document: { nodes, edges: {} }, runs: [], plugins: { plugins: [] }, principal: { scopes: ['view', 'edit'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const ended: Receipt = {
    turn: 't1',
    label: 'Agent：雾中灯塔',
    at: 0,
    outcome: 'done',
    reply: '',
    entries: [],
    total: [],
    counts: { created: 0, changed: 0, generated: 0 },
    wrote: false,
    ...receipt,
  }
  store.set({
    agent: { providers: [{ loggedIn: 'api_key' }], running: [], receipts: receipt ? [ended] : [] } as never,
    agentPrompts: receipt ? [{ turn: 't1', text: '雾中灯塔' }] : [],
  })
  const shown = mount(<PromptLine store={store} open close={() => undefined} field={createRef()} covered={false} />)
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

it.each<[string, Partial<Receipt>, string[]]>([
  ['a turn that changed nothing offers no undo', {}, []],
  ['a turn that made a picture can be undone', { counts: { created: 1, changed: 0, generated: 0 }, wrote: true }, ['撤销这一轮']],
  ['a turn that only deleted a picture can be undone', { wrote: true }, ['撤销这一轮']],
  ['a turn that reached its cap leads to the cap', { outcome: 'capped' }, ['调整上限']],
  ['a turn that failed can be asked again', { outcome: 'error' }, ['重试']],
  ['a turn its provider refused the key of leads only to the settings', { outcome: 'error', failure: 'key' }, []],
])('the receipt: %s', (_, receipt, offered) => {
  const { shown } = line(receipt)
  expect(shown.said().filter((name) => ['撤销这一轮', '调整上限', '重试'].includes(name))).toEqual(offered)
})

it('the receipt’s 明细 lists what the turn changed, each card leading to it on the canvas, and not what only looked', async () => {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const { store, shown } = line(
    {
      entries: [
        { kind: 'tool', title: '看画布', cost: [], estimated: false },
        { kind: 'tool', title: '添加图片', targets: ['n1'], cost: [], estimated: false },
      ],
    },
    { n1: { id: 'n1', type: IMAGE, position: { x: 0, y: 0 }, params } },
  )
  await shown.click('明细')
  await shown.click('灯塔')
  expect([shown.text().includes('看画布'), shown.text().includes('添加图片'), store.state.showNode]).toEqual([false, true, 'n1'])
})

it('调整上限 opens the Agent settings at the turn cap', async () => {
  const { store, shown } = line({ outcome: 'capped' })
  await shown.click('调整上限')
  expect(store.state.place).toEqual({ ...placeAt('agent'), setting: 'turnCap', from: CANVAS })
})

it('重试 asks the agent again in the failed turn’s words', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise(() => undefined))
  const { shown } = line({ outcome: 'error' })
  await shown.click('重试')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('雾中灯塔')
})
