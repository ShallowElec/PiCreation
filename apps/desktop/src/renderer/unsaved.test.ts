import type { Session } from '@picreation/kernel/shared/api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noteSending, Store } from './store'
import { register, saveBeforeLeaving, saveToLeave } from './unsaved'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
const unloads = vi.hoisted(() => {
  const listeners: ((event: { preventDefault(): void }) => void)[] = []
  vi.stubGlobal('window', { addEventListener: (_: string, listener: (typeof listeners)[number]) => listeners.push(listener) })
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

/** Something of the page that holds `words`, which `save` takes `ms` to save, or cannot. */
function holding(words: string, ms?: number) {
  const held = { words }
  const save = async () => {
    await new Promise((resolve) => ms !== undefined && setTimeout(resolve, ms))
    held.words = ''
    return true
  }
  forget.push(register({ left: () => held.words || undefined, save }))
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
  void noteSending(new Promise<void>((resolve) => setTimeout(resolve, 1500)))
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

it.each([
  ['asks to stay, and saves at once, while something waits', '剧本：正在保存', 1],
  ['goes when nothing does', '', 0],
])('a page a browser is leaving %s', async (_, words, asks) => {
  const held = holding(words, 10)
  saveBeforeLeaving(store)
  const preventDefault = vi.fn()
  unloads.at(-1)!({ preventDefault })
  await vi.advanceTimersByTimeAsync(10)
  expect([preventDefault.mock.calls.length, held.words]).toEqual([asks, ''])
})
