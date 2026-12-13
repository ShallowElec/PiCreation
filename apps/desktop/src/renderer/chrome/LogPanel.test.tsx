import type { LogEntry, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { LogPanel } from './LogPanel'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

const ENTRIES: LogEntry[] = [
  { seq: 1, time: 0, level: 'info', source: 'acme.a', message: '甲 started' },
  { seq: 2, time: 0, level: 'error', source: 'acme.a', message: '甲 failed' },
  { seq: 3, time: 0, level: 'warn', source: 'acme.b', message: '乙 is slow' },
  { seq: 4, time: 0, level: 'error', source: 'acme.b', message: '乙 failed' },
]

/** The log of `entries`, mounted, and what its copy hands the clipboard. */
async function log(entries = ENTRIES) {
  vi.spyOn(api, 'logs').mockResolvedValue({ entries, unseen: 0 })
  vi.spyOn(api, 'markLogsSeen').mockResolvedValue(undefined)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    preferences: {},
    principal: { scopes: ['view', 'admin'] },
  }
  const shown = mount(<LogPanel store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await shown.settle()
  const copied = () => (writeText.mock.calls.at(-1)?.[0] as string).split('\n')
  return { shown, copied }
}

it.each<[string, (shown: Awaited<ReturnType<typeof log>>['shown']) => Promise<void>, string[]]>([
  ['errors only', (shown) => shown.click('仅错误'), ['甲 failed', '乙 failed']],
  [
    'one source',
    async (shown) => {
      await shown.click('全部来源')
      await shown.click('acme.b')
    },
    ['乙 is slow', '乙 failed'],
  ],
])('the log copies what it shows: filtered to %s, only those lines', async (_, filter, lines) => {
  const { shown, copied } = await log()
  await filter(shown)
  await shown.click(`复制 ${lines.length} 条`)
  expect(copied().map((line) => line.replace(/^.*\] /, ''))).toEqual(lines)
})

it('leaves out what any source logs at debug, which is for the log’s file', async () => {
  const { shown, copied } = await log([...ENTRIES, { seq: 5, time: 0, level: 'debug', source: 'acme.b', message: '乙 could not look' }])
  await shown.click(`复制 ${ENTRIES.length} 条`)
  expect(copied().some((line) => line.includes('乙 could not look'))).toBe(false)
})

it('scrolled up, the log offers 回到底部, which takes it to the newest line', async () => {
  const { shown } = await log()
  await shown.fire('scroll', 'log-list', {}, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 })
  expect(shown.said()).toContain('回到底部')
  await shown.click('回到底部')
  // Where the list now is, as its next scroll event reads it: at its end, so the way back is gone.
  await shown.fire('scroll', 'log-list')
  expect(shown.said()).not.toContain('回到底部')
})
