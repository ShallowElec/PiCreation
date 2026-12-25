import type { Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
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

it('keeps a question whose answer the person cancelled in the system’s dialog', async () => {
  vi.mocked(sendAnswer).mockReset().mockResolvedValueOnce(false).mockResolvedValue(undefined)
  const store = new Store({ runs: [], asks: [ASK], questions: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const page = mount(<AskCard store={store} />)
  await page.click('删除↵')
  await page.click('删除↵')
  expect(sendAnswer).toHaveBeenCalledTimes(2)
})
