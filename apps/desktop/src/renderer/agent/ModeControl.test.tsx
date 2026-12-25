import { BUILTIN, inPlaceOf, modeShown, type ModeSet } from '@picreation/kernel/shared/agentMode'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { leftText, ModeBadge, ModeControl, termMs, type ModeAgent } from './ModeControl'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
const desk = vi.hoisted(() => ({ shell: undefined as object | undefined, marked: false }))
vi.mock('./marked', () => ({ useMarked: () => desk.marked }))
vi.mock(import('../shell'), async (original) => ({
  ...(await original()),
  get shell() {
    return desk.shell as never
  },
}))

const NOW = new Date(2026, 11, 25, 22, 30).getTime()
const HOUR = 60 * 60 * 1000
beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  vi.spyOn(api, 'setAgentMode').mockResolvedValue(undefined)
  desk.shell = undefined
  desk.marked = false
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const agent = (own?: ModeSet, more: Partial<ModeAgent> = {}, here?: ModeSet): ModeAgent => ({
  id: 'codex',
  name: 'Codex',
  mode: modeShown(here, own, NOW),
  ...more,
})
const sent = () => vi.mocked(api.setAgentMode).mock.calls.map(([request]) => request)
/** The terms the step offers, of what the buttons say. */
const offered = (said: string[]) => ['一直', '1 小时', '今天', '7 天', '30 天'].filter((term) => said.includes(term))

it('lets an agent loose only through the step that says for how long and where', async () => {
  const shown = mount(<ModeControl agent={agent()} />)
  await shown.click('全部放行')
  expect([sent(), shown.text()]).toEqual([[], expect.stringContaining('Codex 可以不问你就花钱、删除、改权限和输入密钥')])
  await shown.click('只在这个项目')
  await shown.click('让「Codex」全部放行')
  expect(sent()).toEqual([{ agent: 'codex', mode: 'bypass', here: true, forMs: HOUR }])
})

it('goes back to the mode it had at 取消, with nothing sent', async () => {
  const shown = mount(<ModeControl agent={agent({ is: 'review' })} />)
  await shown.click('全部放行')
  await shown.click('取消')
  expect([sent(), shown.text()]).toEqual([[], expect.stringContaining('改动先列成计划给你看')])
})

it.each<[string, boolean, Partial<ModeAgent>, string[]]>([
  ['where no dialog of the system’s counts, for a time only', false, {}, ['1 小时', '今天', '7 天', '30 天']],
  ['in the desktop app, for good too', true, {}, ['一直', '1 小时', '今天']],
  ['an agent whose token a page made, for a time only', true, { onPage: true }, ['1 小时', '今天', '7 天', '30 天']],
])('lets loose %s', async (_, marked, more, terms) => {
  desk.marked = marked
  const shown = mount(<ModeControl agent={agent(undefined, more)} />)
  await shown.click('全部放行')
  expect(offered(shown.said())).toEqual(terms)
})

it.each([
  ['stays open where the person cancels there', false, true],
  ['is over once they confirmed', true, false],
])('has the system’s dialog of the desktop app ask last, after which the step %s', async (_, confirmed, open) => {
  const letLoose = vi.fn(async () => confirmed)
  desk.shell = { security: { letLoose } }
  const shown = mount(<ModeControl agent={agent()} />)
  await shown.click('全部放行')
  await shown.click('让「Codex」全部放行')
  expect([letLoose.mock.calls, sent()]).toEqual([[[{ agent: 'codex', here: false, forMs: HOUR }]], []])
  expect(shown.said().includes('取消')).toBe(open)
})

it('sets 全部审核 at one press, for the open project where its mode there is another than its own', async () => {
  await mount(<ModeControl agent={agent()} />).click('全部审核')
  await mount(<ModeControl agent={agent({ is: 'auto' }, { id: BUILTIN }, { is: 'auto' })} />).click('全部审核')
  expect(sent()).toEqual([
    { agent: 'codex', mode: 'review', here: false },
    { agent: BUILTIN, mode: 'review', here: true },
  ])
})

it('says in a badge how long it is let loose, and goes back at a press to the mode before', async () => {
  const loose = inPlaceOf({ is: 'bypass', until: NOW + HOUR / 2 }, { is: 'review' })
  const shown = mount(<ModeBadge agent={agent(loose)} />)
  expect(shown.text()).toBe('全部放行还剩 30 分钟')
  await shown.click('Codex：全部放行，还剩 30 分钟，改回「全部审核」')
  expect(sent()).toEqual([{ agent: 'codex', mode: 'review', here: false }])
})

it('has the badge go, and the mode before chosen, as the time runs out while it shows', async () => {
  const loose = inPlaceOf({ is: 'bypass', until: NOW + 3000 }, { is: 'review' })
  const shown = mount(
    <>
      <ModeBadge agent={agent(loose)} />
      <ModeControl agent={agent(loose)} />
    </>,
  )
  expect(shown.text()).toContain('还剩')
  act(() => void vi.advanceTimersByTime(4000))
  expect(shown.text()).not.toContain('还剩')
  expect(shown.text()).toContain('改动先列成计划给你看')
})

it.each([
  ['一直', 'always', undefined],
  ['1 小时', 'hour', HOUR],
  ['今天, until midnight', 'today', 1.5 * HOUR],
] as const)('lasts %s', (_, term, ms) => {
  expect(termMs(term, NOW)).toBe(ms)
})

it.each([
  [20_000, '还剩 1 分钟'],
  [HOUR - 1, '还剩 1 小时'],
  [2 * HOUR, '还剩 2 小时'],
])('says %i ms left as %s', (ms, text) => {
  expect(leftText(NOW + ms, NOW)).toBe(text)
})
