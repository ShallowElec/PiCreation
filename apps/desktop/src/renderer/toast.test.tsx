import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from './fakeDom'
import { dismiss, hold, toast, useToasts, type Toast } from './toast'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The toasts showing, as the page draws them. */
function showing() {
  const seen: { toasts: Toast[] } = { toasts: [] }
  function Seen() {
    seen.toasts = useToasts()
    return null
  }
  const page = mount(<Seen />)
  return { page, texts: () => seen.toasts.map((t) => t.text), seen }
}

beforeEach(() => vi.useFakeTimers())
// Each test starts with no toast showing: the last one's go once their time is up.
afterEach(async () => {
  await act(async () => vi.runAllTimers())
  vi.useRealTimers()
})

it('three messages after a toast with 撤销 leave the toast with 撤销 showing', async () => {
  const { page, texts } = showing()
  await page.settle(() => {
    toast('已删除 2 张图片', 3600, { label: '撤销', run: () => undefined })
    for (const text of ['已复制', '已保存', '已导出']) toast(text)
  })
  expect(texts()).toEqual(['已删除 2 张图片', '已保存', '已导出'])
})

it('the same message twice shows once, for its full time again from the second', async () => {
  const { page, texts } = showing()
  await page.settle(() => toast('无法连接', 3600))
  await page.settle(() => vi.advanceTimersByTime(3000))
  await page.settle(() => toast('无法连接', 3600))
  const again = texts()
  await page.settle(() => vi.advanceTimersByTime(3000))
  expect([again, texts()]).toEqual([['无法连接'], ['无法连接']])
})

it('two toasts of the same text, each with its own 撤销, both show and each undoes its own', async () => {
  const { page, seen } = showing()
  const undone: string[] = []
  await page.settle(() => {
    toast('已删除「海」', 8000, { label: '撤销', run: () => undone.push('first') })
    toast('已删除「海」', 8000, { label: '撤销', run: () => undone.push('second') })
  })
  const actions = seen.toasts.map((t) => t.action)
  await page.settle(() => actions.forEach((a) => a?.run()))
  expect([actions.map((a) => a?.label), undone]).toEqual([
    ['撤销', '撤销'],
    ['first', 'second'],
  ])
})

it('a plain message with the text of a toast with 撤销 leaves the 撤销 showing', async () => {
  const { page, seen } = showing()
  await page.settle(() => {
    toast('已删除「海」', 8000, { label: '撤销', run: () => undefined })
    toast('已删除「海」')
  })
  expect(seen.toasts.map((t) => t.action?.label)).toEqual(['撤销', undefined])
})

it('a toast the pointer rests on stays past its time, and goes the rest of its time after the pointer leaves', async () => {
  const { page, texts, seen } = showing()
  await page.settle(() => toast('已复制', 3600))
  const id = seen.toasts[0]?.id ?? 0
  await page.settle(() => vi.advanceTimersByTime(1000))
  hold(id, true)
  await page.settle(() => vi.advanceTimersByTime(10_000))
  const held = texts()
  hold(id, false)
  await page.settle(() => vi.advanceTimersByTime(2600))
  expect([held, texts()]).toEqual([['已复制'], []])
})

it.each([
  ['a long toast, such as a plugin update’s, can be closed', 60_000, true],
  ['a short toast goes by itself', 3600, false],
])('%s', async (_, ms, closable) => {
  const { page, seen } = showing()
  await page.settle(() => toast('管理员更新了插件，重新进入后生效', ms))
  expect(!!seen.toasts[0]?.closable).toBe(closable)
})

it.each<[string, (id: number, undo: () => void) => void, string[]]>([
  ['its time runs out', () => vi.advanceTimersByTime(8000), ['lapse']],
  ['it is closed', (id) => dismiss(id), ['lapse']],
  ['its action is taken, and not after', (_, undo) => (undo(), vi.advanceTimersByTime(8000)), ['run']],
])('what a toast’s action holds back is done once when %s', async (_, then, done) => {
  const { page, seen } = showing()
  const heard: string[] = []
  await page.settle(() => toast('已取消下载', 8000, { label: '撤销', run: () => heard.push('run'), lapse: () => heard.push('lapse') }))
  const [shown] = seen.toasts
  await page.settle(() => then(shown!.id, () => shown!.action!.run()))
  expect(heard).toEqual(done)
})
