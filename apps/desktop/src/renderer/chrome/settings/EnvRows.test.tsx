import type { EnvInfo } from '@picreation/kernel/shared/api'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { EnvRows } from './EnvRows'

/**
 * Just enough of a DOM for React to mount, update and click a row, which keeps its state between renders as on the
 * page. The tests run in Node, without a browser's DOM.
 */
class FakeNode {
  childNodes: FakeNode[] = []
  parentNode: FakeNode | null = null
  attrs: Record<string, string> = {}
  listeners: Record<string, ((event: object) => void)[]> = {}
  readonly nodeName: string
  readonly nodeType: number
  nodeValue: string
  constructor(nodeName: string, nodeValue = '') {
    this.nodeName = nodeName
    this.nodeType = nodeName === '#text' ? 3 : 1
    this.nodeValue = nodeValue
  }
  get ownerDocument() {
    return document
  }
  get tagName() {
    return this.nodeName
  }
  appendChild(node: FakeNode) {
    return this.insertBefore(node, null)
  }
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.parentNode?.removeChild(node)
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node)
    node.parentNode = this
    return node
  }
  removeChild(node: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1)
    node.parentNode = null
    return node
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value
  }
  addEventListener(type: string, listener: (event: object) => void) {
    ;(this.listeners[type] ??= []).push(listener)
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((n) => n.textContent).join('')
  }
  set textContent(text: string) {
    this.childNodes = []
    if (text) this.appendChild(new FakeNode('#text', text))
  }
}

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

const env = (state: EnvInfo['state'], previous: boolean): EnvInfo => ({
  plugin: 'backend-diffusers',
  id: 'diffusers',
  name: 'Diffusers 运行环境',
  state,
  previous,
  ...(state === 'installing' ? { progress: { fraction: 0.42, phase: '创建环境' } } : {}),
  ...(state === 'failed' ? { problem: '下载中断' } : {}),
})

/** The actions the row offers, by the names its buttons are read out by. */
const actions = (e: EnvInfo) =>
  [...renderToStaticMarkup(<EnvRows envs={[e]} plugins={[]} />).matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1])

it.each([
  ['absent', false, ['安装']],
  ['installing', true, ['取消']],
  ['ready', false, ['修复', '删除']],
  ['ready', true, ['修复', '回滚到上一个版本', '删除']],
  ['outdated', false, ['更新', '删除']],
  ['outdated', true, ['更新', '回滚到上一个版本', '删除']],
  ['failed', false, ['修复']],
  ['failed', true, ['修复', '回滚到上一个版本', '删除']],
] as const)('an environment %s (previous kept: %s) offers only what it can do then', (state, previous, offered) => {
  expect(actions(env(state, previous))).toEqual(offered)
})

/** The rows mounted on the fake DOM: rendered again with new environments, and their buttons by what they say. */
function mounted(first: EnvInfo) {
  vi.stubGlobal('document', {
    createElement: (tag: string) => new FakeNode(tag.toUpperCase()),
    createElementNS: (_: string, tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => new FakeNode('#text', text),
    addEventListener: () => undefined,
  })
  const page = new FakeNode('DIV')
  const root = createRoot(page as unknown as HTMLElement)
  const show = (e: EnvInfo) => act(() => root.render(<EnvRows envs={[e]} plugins={[]} />))
  const buttons = (node = page): FakeNode[] => [
    ...(node.nodeName === 'BUTTON' ? [node] : []),
    ...node.childNodes.flatMap((n) => buttons(n)),
  ]
  const said = () => buttons().map((b) => b.attrs['aria-label'] ?? b.textContent)
  const click = (name: string) =>
    act(async () => {
      const target = buttons().find((b) => (b.attrs['aria-label'] ?? b.textContent) === name)
      for (const listener of page.listeners.click ?? []) listener({ type: 'click', target, timeStamp: 0 })
    })
  show(first)
  return { show, said, click }
}

// Removed elsewhere (another window, the agent) while armed here: the row stays, absent, and is installed again.
it('a delete waiting to be confirmed is let go when the environment changes state', async () => {
  const rows = mounted(env('ready', false))
  await rows.click('删除')
  rows.show(env('absent', false))
  rows.show(env('ready', false))
  expect(rows.said()).toEqual(['修复', '删除'])
})

it('a delete that fails is asked to be confirmed again', async () => {
  vi.spyOn(api, 'envRemove').mockRejectedValue(new Error('环境正在使用'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const rows = mounted(env('ready', false))
  await rows.click('删除')
  await rows.click('确认删除')
  expect(rows.said()).toEqual(['修复', '删除'])
})
