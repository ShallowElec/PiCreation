import type { Session } from '@picreation/kernel/shared/api'
import { act, createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LeaveQuestion } from './chrome/LeaveQuestion'
import { mount } from './fakeDom'
import { saveBeforeLeaving, saveToLeave } from './leave'
import { Store } from './store'
import { changed, register, saveAll, saveToOpen, useFailedSave } from './unsaved'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
const unloads = vi.hoisted(() => {
  const listeners: ((event: { preventDefault(): void }) => void)[] = []
  const addEventListener = (_: string, listener: (typeof listeners)[number]) => listeners.push(listener)
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('document', { activeElement: null })
  return listeners
})

const store = new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
const forget: (() => void)[] = []

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.stubGlobal('document', { activeElement: null })
  for (const entry of forget.splice(0)) entry()
})

/** Something of the page that holds `words`, which `save` takes `ms` to save, or cannot; `entry` says more of it. */
function holding(words: string, ms?: number, entry: object = {}) {
  const held = { words }
  const save = async () => {
    await new Promise((resolve) => ms !== undefined && setTimeout(resolve, ms))
    held.words = ''
    return true
  }
  forget.push(register({ left: () => held.words || undefined, save, ...entry }))
  return held
}

const leave = async (ms: number) => {
  const left = saveToLeave(store)
  await vi.advanceTimersByTimeAsync(ms)
  return left
}

it('says what could not be saved, and saves the rest', async () => {
  holding('剧本：未连接')
  forget.push(register({ left: () => undefined, save: () => Promise.reject(new Error('asked to save nothing')) }))
  expect(await leave(4000)).toEqual(['剧本：未连接'])
  for (const entry of forget.splice(0)) entry()
  holding('剧本：正在保存', 1000)
  expect(await leave(1000)).toEqual([])
})

it('waits for the commands on their way, though nothing else is left', async () => {
  void store.noteSending(new Promise<void>((resolve) => setTimeout(resolve, 1500)))
  let isDone = false
  void saveToLeave(store).then(() => (isDone = true))
  await vi.advanceTimersByTimeAsync(1400)
  expect(isDone).toBe(false)
  await vi.advanceTimersByTimeAsync(100)
  expect(isDone).toBe(true)
})

it('saves what a field gives only as it is left, and puts the person back in it', async () => {
  const held = holding('', 10)
  const did: string[] = []
  const activeElement = { blur: () => did.push((held.words = '灯塔')), focus: () => did.push('back') }
  vi.stubGlobal('document', { activeElement })
  expect(await leave(10)).toEqual([])
  expect([did, held.words]).toEqual([['灯塔', 'back'], ''])
})

it('asks about a new edit made while saving the previous one before a project switch', async () => {
  const question = mount(createElement(LeaveQuestion))
  holding('剧本：正在保存', 100)
  const leaving = saveToOpen()
  holding('文字：未保存')
  await act(() => vi.advanceTimersByTimeAsync(100))
  expect(question.text()).toBe('有修改没有保存文字：未保存放弃并打开取消')
  await question.click('取消')
  expect(await leaving).toBe(false)
})

it('counts what goes with the window alone only as the window goes', async () => {
  holding('仍有机器在计费', undefined, { isOfWindow: true })
  expect(await saveAll()).toEqual([])
  expect(await leave(4000)).toEqual(['仍有机器在计费'])
})

it('says what is not saved once a save did not do, and nothing while one is on its way', () => {
  let status = 'saving'
  forget.push(register({ left: () => `剧本：${status}`, save: () => Promise.resolve(false), hasFailed: () => status !== 'saving' }))
  const Header = () => createElement('p', null, useFailedSave() ?? '')
  const page = mount(createElement(Header))
  const before = page.text()
  status = '未连接'
  act(changed)
  expect([before, page.text()]).toEqual(['', '剧本：未连接'])
})

it.each<[string, string, object, number]>([
  ['asks to stay, and saves at once, while something waits', '剧本：正在保存', {}, 1],
  ['asks to stay while something would go with it', '仍有机器在计费', { isOfWindow: true, save: () => Promise.resolve(true) }, 1],
  ['goes when nothing does', '', {}, 0],
])('a page a browser is leaving %s', async (_, words, entry, asks) => {
  const held = holding(words, 10, entry)
  saveBeforeLeaving(store)
  const preventDefault = vi.fn()
  unloads.at(-1)!({ preventDefault })
  await vi.advanceTimersByTimeAsync(10)
  expect([preventDefault.mock.calls.length, held.words]).toEqual([asks, 'save' in entry ? words : ''])
})
