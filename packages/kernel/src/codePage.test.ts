import type { ServerResponse } from 'node:http'
import { expect, it } from 'vitest'
import { codePage, sendPage } from './codePage'

type Listener = (event: { inputType?: string; data?: string; key?: string; preventDefault(): void }) => void

/** One of the code's boxes, as much of an input as the page's script uses. */
class Box {
  value = ''
  readonly listeners: Record<string, Listener[]> = {}
  readonly page: { focused: Box | null }
  constructor(page: { focused: Box | null }) {
    this.page = page
  }
  addEventListener(type: string, listener: Listener) {
    ;(this.listeners[type] ??= []).push(listener)
  }
  fire(type: string, event: { inputType?: string; data?: string; key?: string } = {}) {
    for (const listener of this.listeners[type] ?? []) listener({ ...event, preventDefault: () => undefined })
  }
  focus() {
    this.page.focused = this
    this.fire('focus')
  }
  select() {}
}

/** A code page's six boxes, with its script running on them, and which box has the focus. */
function codeBoxes() {
  let html = ''
  const res = { writeHead: () => res, end: (sent: string) => (html = sent) } as unknown as ServerResponse
  codePage(res, { title: '连接', heading: '输入配对码', text: '', device: '平板', button: '连接' })
  const page = { focused: null as Box | null }
  const boxes = Array.from({ length: 6 }, () => new Box(page))
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? ''
  new Function('document', script)({ querySelectorAll: () => boxes })
  return { boxes, page }
}

it('a digit typed into a box that holds one takes its place and leaves the next box as it was', () => {
  const { boxes } = codeBoxes()
  boxes[0]!.value = '3'
  boxes[1]!.value = '5'
  // The caret after the 3, as a click into the box puts it: the browser makes the box's value both digits.
  boxes[0]!.value = '37'
  boxes[0]!.fire('input', { inputType: 'insertText', data: '7' })
  expect(boxes.map((b) => b.value)).toEqual(['7', '5', '', '', '', ''])
})

it.each([
  ['ArrowRight', 2, 3],
  ['ArrowLeft', 2, 1],
  ['ArrowLeft', 0, 0],
])('%s in box %i moves the focus to box %i', (key, from, to) => {
  const { boxes, page } = codeBoxes()
  boxes[from]!.focus()
  boxes[from]!.fire('keydown', { key })
  expect(boxes.indexOf(page.focused!)).toBe(to)
})

it("a code page's own form is sent with its origin, while other sites get no referrer", () => {
  let sent: Record<string, string> = {}
  const res = {
    writeHead: (_: number, headers: Record<string, string>) => ((sent = headers), res),
    end: () => res,
  } as unknown as ServerResponse
  sendPage(res, 200, '加入', '')
  expect(sent['referrer-policy']).toBe('same-origin')
})
