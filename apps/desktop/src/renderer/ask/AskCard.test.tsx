import type { Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import type { AgentQuestion, QuestionLine } from '@picreation/kernel/shared/question'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { holdModal } from '../modal'
import { Store } from '../store'
import { AskCard } from './AskCard'
import { sendAnswer } from './asks'

// The card hears its keys on the window. React checks the window for a focused iframe on each commit, and `act` warns
// unless told it runs in a test; the card asks whether the focus is in a field as it opens.
const { onWindow } = vi.hoisted(() => {
  const onWindow: ((event: object) => void)[] = []
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void) => type === 'keydown' && onWindow.push(listener),
    removeEventListener: (_: string, listener: (event: object) => void) =>
      onWindow.includes(listener) && onWindow.splice(onWindow.indexOf(listener), 1),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return { onWindow }
})

vi.mock(import('./asks'), async (original) => ({ ...(await original()), sendAnswer: vi.fn(() => new Promise<never>(() => undefined)) }))

const ASK: PendingAsk = {
  id: 'a1',
  title: '删除 3 张图片？',
  accept: '删除',
  origin: { kind: 'agent', label: 'Agent' },
  at: 0,
  expiresAt: Number.MAX_SAFE_INTEGER,
}

it.each([
  ['says no to the question', false, [[ASK, { action: 'decline' }]]],
  ['leaves the question waiting while a menu is open over it, which Escape closes instead', true, []],
])('Escape %s', async (_, menu, answers) => {
  const store = new Store({ runs: [], asks: [ASK], questions: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const page = mount(<AskCard store={store} />)
  // A menu opens as the question waits, as the window's top layer holds one.
  const release = menu ? holdModal('menu', { above: true, covers: false }) : () => undefined
  await page.settle(() => {
    for (const listener of [...onWindow]) listener({ key: 'Escape', target: null, preventDefault() {}, stopImmediatePropagation() {} })
  })
  release()
  expect(vi.mocked(sendAnswer).mock.calls).toEqual(answers)
})

const LINE: QuestionLine = {
  id: 'l1',
  as: 'as1',
  title: '修改文本',
  effect: 'edit',
  objects: [{ name: '片段' }],
  gives: [],
  facts: [],
  irreversible: false,
}
const QUESTION: AgentQuestion = { id: 'question:1', at: 1, agent: 'Codex', account: 'local', lines: [LINE] }
const asking = (question: AgentQuestion) => {
  vi.mocked(sendAnswer).mockReset().mockResolvedValue(undefined)
  const store = new Store({ runs: [], asks: [], questions: [question], preferences: {} } as unknown as Session, { state: 'idle' })
  const page = mount(<AskCard store={store} />)
  const now = (...lines: QuestionLine[]) => page.settle(() => store.set({ questions: [{ ...question, lines }] }))
  const answered = () => vi.mocked(sendAnswer).mock.calls.map(([ask]) => (ask as { rows?: QuestionLine[] }).rows?.map((row) => row.id))
  return { page, now, answered }
}

it('says all of a line: what is done to what, its new value, its price, that it is for good, and whose word its reason is', () => {
  const line = { ...LINE, title: '删除图片', gives: [{ title: '名称', value: '夜景' }], cost: [{ amount: 0.25, currency: 'CNY' }] }
  const { page } = asking({ ...QUESTION, task: '清理', lines: [{ ...line, irreversible: true, why: '不要了' }] })
  for (const said of ['Codex想删除图片', '「片段」', '名称夜景', '花费¥0.25', '不能撤销', 'Codex 说：不要了', 'Codex 说：清理'])
    expect(page.text()).toContain(said)
})

it('answers only the lines it opened with, says how many came since, and then asks about those', async () => {
  const { page, now, answered } = asking(QUESTION)
  const later = { ...LINE, id: 'l2', title: '移动' }
  await now(LINE, later)
  expect(page.headings()).toEqual(['Codex想修改文本'])
  expect(page.text()).toContain('又多了 1 项')
  await page.click('允许')
  expect(answered()).toEqual([['l1']])
  expect([page.headings(), page.text().includes('又多了')]).toEqual([['Codex想移动'], false])
  await now(later, { ...LINE, id: 'l3', title: '改名' })
  await page.click('不允许Esc')
  expect(answered()).toEqual([['l1'], ['l2']])
})

it('takes the second press of a double click for none, as it would answer what the first brought up', async () => {
  const { page, answered } = asking(QUESTION)
  await page.fire('click', '允许', { detail: 2 })
  expect(answered()).toEqual([])
})

it('drops a line answered elsewhere, and can still answer one that came while its answer was on the way', async () => {
  const { page, now, answered } = asking({ ...QUESTION, lines: [LINE, { ...LINE, id: 'l2' }] })
  await now({ ...LINE, id: 'l2' })
  let arrive = () => undefined as void
  vi.mocked(sendAnswer).mockImplementationOnce(() => new Promise((resolve) => (arrive = () => resolve(undefined))))
  await page.click('允许')
  await now({ ...LINE, id: 'l2' }, { ...LINE, id: 'l3' })
  await page.settle(arrive)
  await page.click('允许')
  expect(answered()).toEqual([['l2'], ['l3']])
})

it('keeps a question whose answer the person cancelled in the system’s dialog', async () => {
  const { page, answered } = asking(QUESTION)
  vi.mocked(sendAnswer).mockResolvedValueOnce(false)
  await page.click('允许')
  await page.click('允许')
  expect(answered()).toEqual([['l1'], ['l1']])
})
