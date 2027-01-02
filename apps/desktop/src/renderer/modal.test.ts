import { createElement, useState, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from './fakeDom'
import { covered, held, holdModal, ownsKeys, useDismiss, useEscapeBack } from './modal'
import { Popover } from './popover'

/** What listens for keys on the window. */
const heard = vi.hoisted(() => {
  const heard = new Set<(event: object) => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void) => type === 'keydown' && heard.add(listener),
    removeEventListener: (_: string, listener: (event: object) => void) => heard.delete(listener),
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return heard
})

const releases: (() => void)[] = []
const hold = (name: string, above?: boolean) => {
  const release = holdModal(name, { above })
  releases.push(release)
  return release
}
afterEach(() => releases.splice(0).forEach((release) => release()))

it('releasing one holder keeps the canvas covered while another holds it', () => {
  const settings = hold('settings')
  const ask = hold('ask', true)
  settings()
  settings()
  expect(covered()).toBe(true)
  ask()
  expect(covered()).toBe(false)
})

it.each([
  ['the last opened card has Escape', [['settings'], ['files']], [], 'files'],
  ['a question above keeps Escape from a card opened after it', [['ask', true], ['settings']], [], 'ask'],
  ['a card has Escape back once the question above it is answered', [['settings'], ['ask', true]], ['ask'], 'settings'],
] as const)('%s', (_, opened, closed, owner) => {
  const release = new Map(opened.map(([name, above]) => [name, hold(name, above)]))
  for (const name of closed) release.get(name)?.()
  expect(['settings', 'files', 'ask'].filter(ownsKeys)).toEqual([owner])
})

it('an Escape on the body closes one step even when its hold is released before the next window listener runs', async () => {
  function Shot() {
    const [expanded, setExpanded] = useState(true)
    useEscapeBack('video', () => setExpanded(false), expanded)
    return expanded ? '视频参数' : '单镜'
  }
  const page = mount(createElement(Shot))
  const press = async (key: string, flags: { isComposing?: boolean; defaultPrevented?: boolean } = {}) => {
    let reachedPage = true
    const event = { key, target: document.body, ...flags, stopImmediatePropagation: () => void (reachedPage = false) }
    // A browser can run React's cleanup between native listeners. The page takes Escape only with no hold left.
    for (const listener of [...heard]) {
      await page.settle(() => listener(event))
      if (!reachedPage) break
    }
    const back = reachedPage && !held() && key === 'Escape'
    return [back ? '总览' : page.text(), reachedPage]
  }
  const menu = hold('model', true)
  expect(await press('Escape')).toEqual(['视频参数', true])
  menu()
  expect(await press('Enter')).toEqual(['视频参数', true])
  expect(await press('Escape', { isComposing: true })).toEqual(['视频参数', true])
  expect(await press('Escape', { defaultPrevented: true })).toEqual(['视频参数', true])
  expect(await press('Escape')).toEqual(['单镜', false])
  expect(await press('Escape')).toEqual(['总览', true])
})

it.each<[string, (close: () => void) => ReactNode]>([
  ['a step into a place', (close) => (useEscapeBack('step', close), null)],
  ['a panel over the page', (close) => (useDismiss(() => false, close), null)],
  [
    'a menu',
    (close) =>
      createElement(Popover, {
        anchor: { current: null },
        where: () => ({ x: 0, top: 0, height: 100 }),
        className: '',
        close,
        children: null,
      }),
  ],
])('%s closes at Escape, but not at the one that only lets go of a word being composed', async (_, draw) => {
  const close = vi.fn()
  const page = mount(createElement(() => draw(close)))
  const press = async (isComposing: boolean) => {
    const event = { key: 'Escape', isComposing, stopPropagation: () => undefined, stopImmediatePropagation: () => undefined }
    await page.tell('keydown', event)
    await page.settle(() => heard.forEach((listener) => listener(event)))
    return close.mock.calls.length
  }
  expect([await press(true), await press(false)]).toEqual([0, 1])
})
