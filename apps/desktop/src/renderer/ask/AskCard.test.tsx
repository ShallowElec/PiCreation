import type { Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { holdModal } from '../modal'
import { Store } from '../store'
import { toast } from '../toast'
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
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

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

const AUTH_URL = 'https://EXAMPLE.org:443/login?redirect_uri=https%3A%2F%2Fexample.org%2Freturn&state=a%2Bb#step'

function authorization() {
  const login: PendingAsk = {
    ...ASK,
    title: '登录 Kimi',
    origin: { kind: 'login', label: '登录 Kimi', provider: 'kimi-coding' },
    details: [{ type: 'link', action: 'copy', label: '复制 OAuth 链接', url: AUTH_URL }],
    accept: '取消登录',
    decline: '取消登录',
  }
  const store = new Store({ runs: [], asks: [login], questions: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const page = mount(<AskCard store={store} only={() => true} />)
  const press = (key: string) =>
    page.settle(() => {
      for (const listener of [...onWindow]) listener({ key, target: null, preventDefault() {}, stopImmediatePropagation() {} })
    })
  return { page, store, login, press }
}

it.each([
  ['copies the original URL without normalizing it', true, '已复制链接'],
  ['reports a clipboard failure without exposing the URL or the error', false, '无法复制链接，请检查剪贴板权限'],
] as const)('%s without navigating or answering the login prompt', async (_, allowed, message) => {
  const writeText = vi.fn(async (text: string) => {
    if (!allowed) throw new Error(`Denied: ${text}`)
  })
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const { page } = authorization()
  expect(page.links()).toEqual([])
  expect(page.text()).not.toContain(AUTH_URL)
  await page.click('复制 OAuth 链接')
  expect(writeText).toHaveBeenCalledExactlyOnceWith(AUTH_URL)
  expect(toast).toHaveBeenCalledExactlyOnceWith(message)
  expect(sendAnswer).not.toHaveBeenCalled()
})

it('focuses the waiting card, not its copy or cancel button, so Enter cannot end a login', async () => {
  const { page, login, press } = authorization()
  expect(page.focused()).toBe(login.title)
  await press('Enter')
  expect(sendAnswer).not.toHaveBeenCalled()
  await press('Escape')
  expect(sendAnswer).toHaveBeenCalledExactlyOnceWith(login, { action: 'decline' })
})

it('submits a manual callback when the provider replaces its waiting notice with a prompt', async () => {
  const { page, store, login, press } = authorization()
  const prompt: PendingAsk = {
    ...login,
    id: 'callback',
    accept: '继续',
    decline: '取消',
    fields: { value: { type: 'text', title: '跳转后的网址或授权码' } },
  }
  await page.settle(() => store.set({ asks: [prompt] }))
  await page.type('跳转后的网址或授权码', '已授权')
  await press('Enter')
  expect(sendAnswer).toHaveBeenCalledExactlyOnceWith(prompt, { action: 'accept', values: { value: '已授权' } })
})

it('keeps a question whose answer the person cancelled in the system’s dialog', async () => {
  vi.mocked(sendAnswer).mockReset().mockResolvedValueOnce(false).mockResolvedValue(undefined)
  const store = new Store({ runs: [], asks: [ASK], questions: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const page = mount(<AskCard store={store} />)
  await page.click('删除↵')
  await page.click('删除↵')
  expect(sendAnswer).toHaveBeenCalledTimes(2)
})
