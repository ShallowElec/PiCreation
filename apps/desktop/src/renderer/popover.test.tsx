import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from './fakeDom'
import { covered } from './modal'
import { anchorOf, moveInMenu, place, Popover, Tips, type Placement, type Side } from './popover'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. The tips
// hear Escape on the window, and tell a focused control by its class.
const { onWindow } = vi.hoisted(() => {
  const onWindow: Record<string, ((event: object) => void)[]> = {}
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void) => (onWindow[type] ??= []).push(listener),
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('Element', class {})
  // An element says its tips go beside it where it is marked `beside`, as the rail and all in it do, and below it where
  // it is marked `under`.
  vi.stubGlobal('getComputedStyle', (element: { beside?: boolean; under?: boolean }) => ({
    getPropertyValue: () => (element.beside ? 'right' : element.under ? 'below' : ''),
  }))
  return { onWindow }
})

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })
const SCREEN = { width: 1600, height: 900 }
const MENU = { width: 200, height: 300 }

it.each<[string, ReturnType<typeof box>, Side, 'start' | 'center', Placement]>([
  ['below its chip, from its left edge, where there is room', box(500, 100, 560, 124), 'below', 'start', { x: 500, top: 130, height: 762 }],
  ['above its chip at the window’s foot', box(500, 800, 560, 824), 'below', 'start', { x: 500, bottom: 794, height: 786 }],
  ['below its button at the window’s top, though asked above', box(500, 20, 560, 44), 'above', 'center', { x: 430, top: 50, height: 842 }],
  ['moved left from the window’s right edge', box(1500, 100, 1560, 124), 'below', 'start', { x: 1392, top: 130, height: 762 }],
  [
    'moved right from the window’s left edge, centred on a button there',
    box(0, 400, 40, 424),
    'above',
    'center',
    { x: 8, bottom: 394, height: 386 },
  ],
  ['beside a rail’s button, level with its middle', box(12, 400, 52, 440), 'right', 'center', { x: 58, top: 270, height: 622 }],
  [
    'left of a button at the window’s right edge, though asked beside it on the right',
    box(1550, 400, 1590, 440),
    'right',
    'center',
    { x: 1344, top: 270, height: 622 },
  ],
  ['beside a button at the window’s foot, moved up into it', box(12, 860, 52, 890), 'right', 'center', { x: 58, top: 592, height: 300 }],
])('a menu or a tip goes %s', (_, anchor, side, align, at) => {
  expect(place(anchor, MENU, SCREEN, side, align, 6)).toEqual(at)
})

it.each([
  ['clears the whole rail when its buttons stand in two columns', 12, 46, 86],
  ['clears its own right edge where that reaches past the rail, as the search field’s × does', 130, 160, 160],
])('a tip beside a rail’s button %s', (_, left, right, clear) => {
  const rect = (l: number, r: number) => () => ({ left: l, top: 400, right: r, bottom: 434 })
  const rail = { beside: true, getBoundingClientRect: rect(8, 86), parentElement: { getBoundingClientRect: rect(0, 1600) } }
  const button = {
    beside: true,
    getBoundingClientRect: rect(left, right),
    parentElement: { beside: true, getBoundingClientRect: rect(left, right), parentElement: rail },
  }
  expect(anchorOf(button as unknown as Element, 'right')).toEqual({ left, top: 400, right: clear, bottom: 434 })
})

/** A control on the page with tip `tip`, focused by the keyboard (`visible`) or by a click. */
const control = (tip: string, visible: boolean) =>
  Object.assign(Object.create(Element.prototype) as Element, {
    isConnected: true,
    matches: (selector: string) => selector === ':focus-visible' && visible,
    closest: () => control(tip, visible),
    getAttribute: (name: string) => (name === 'data-tip' ? tip : null),
    getBoundingClientRect: () => ({ left: 100, top: 400, right: 140, bottom: 424 }),
  })

it.each([
  ['the keyboard shows the tip of the control it focuses, which says why it cannot be used', true, true],
  ['a click that focuses a control leaves its tip to the pointer resting on it', false, false],
])('%s', async (_, visible, shown) => {
  const page = mount(<Tips />)
  await page.tell('focusin', { target: control('需桌面版：在桌面应用里打开', visible) })
  expect(page.text().includes('需桌面版：在桌面应用里打开')).toBe(shown)
})

it.each([
  ['above it', false, 'auto'],
  ['below it where its styles say so, as on a card’s last row of controls', true, '432px'],
])('a control’s tip goes %s', async (_, under, top) => {
  const page = mount(<Tips />)
  const count = Object.assign(control('数量', true), { under })
  Object.assign(count, { closest: () => count })
  await page.tell('focusin', { target: count })
  expect(page.styleOf('tip')?.top).toBe(top)
})

it('Escape takes away the tip the keyboard brought up', async () => {
  const page = mount(<Tips />)
  await page.tell('focusin', { target: control('需桌面版：在桌面应用里打开', true) })
  const shown = page.text()
  await page.settle(() => onWindow.keydown?.forEach((listener) => listener({ key: 'Escape' })))
  expect([shown, page.text()]).toEqual(['需桌面版：在桌面应用里打开', ''])
})

it.each([
  ['leaves the page', { isConnected: false }],
  ['moves', { getBoundingClientRect: () => ({ left: 100, top: 460, right: 140, bottom: 484 }) }],
])('a tip goes once its control %s, as when its view lays itself out again', async (_, change) => {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (next: FrameRequestCallback) => frames.push(next))
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  const page = mount(<Tips />)
  const anchor = control('重新生成 2 张 Ctrl+Enter', true)
  Object.assign(anchor, { closest: () => anchor })
  await page.tell('focusin', { target: anchor })
  const shown = page.text()
  await page.settle(() => frames.shift()?.(0))
  const still = page.text()
  Object.assign(anchor, change)
  await page.settle(() => frames.shift()?.(0))
  expect([shown, still, page.text()]).toEqual(['重新生成 2 张 Ctrl+Enter', '重新生成 2 张 Ctrl+Enter', ''])
})

it('a tip shows the pictures its control names over its words', async () => {
  const warned = vi.spyOn(console, 'error')
  const page = mount(<Tips />)
  const chip = control('小派会看到 2 张图', true)
  const attrs: Record<string, string> = { 'data-tip': '小派会看到 2 张图', 'data-tip-pictures': 'a.png b.png b.png' }
  Object.assign(chip, { closest: () => chip, getAttribute: (name: string) => attrs[name] ?? null })
  await page.tell('focusin', { target: chip })
  expect(page.tagged('img').map(({ src }) => src)).toEqual(['a.png', 'b.png', 'b.png'].map((file) => expect.stringContaining(file)))
  // Two cards can show the same file, each of which React is to tell apart.
  expect(warned).not.toHaveBeenCalled()
})

it.each([
  ['with the tip its control has come to have', '撤销「小派：重画了 1 张图」 Ctrl+Z'],
  ['away with its control’s', null],
])('a tip goes %s while the pointer stays', async (_, now) => {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (next: FrameRequestCallback) => frames.push(next))
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  const page = mount(<Tips />)
  const button = control('撤销「修改参数」 Ctrl+Z', true)
  Object.assign(button, { closest: () => button })
  await page.tell('focusin', { target: button })
  Object.assign(button, { getAttribute: (name: string) => (name === 'data-tip' ? now : null) })
  await page.settle(() => frames.shift()?.(0))
  expect(page.text()).toBe(now ?? '')
})

/** A menu of `rows`, the `at`th of them focused (-1: none, as before the menu has the focus), and the row focused after. */
function menu(rows: number, at: number) {
  const focused: { row?: number } = {}
  const items = Array.from({ length: rows }, (_, i) => ({ focus: () => (focused.row = i), matches: () => false }))
  vi.stubGlobal('document', { activeElement: at < 0 ? null : items[at] })
  const element = { querySelectorAll: () => items, contains: (e: unknown) => items.includes(e as never) } as unknown as Element
  return { element, focused }
}

it.each([
  ['↓ to the next row', 'ArrowDown', 1, 2],
  ['↓ from the last row round to the first', 'ArrowDown', 3, 0],
  ['↑ to the row before', 'ArrowUp', 1, 0],
  ['Home to the first row', 'Home', 2, 0],
  ['End to the last row', 'End', 0, 3],
  ['↓, from the page behind the menu, to its first row', 'ArrowDown', -1, 0],
])('a key in an open menu moves the focus: %s', (_, key, at, to) => {
  const { element, focused } = menu(4, at)
  expect([moveInMenu(element, key), focused.row]).toEqual([true, to])
})

/** A menu open at a button, the focus in its field 名称, typed in, which Enter leaves; `told` hears what happens to each. */
async function typing() {
  const told: string[] = []
  const field = createRef<HTMLInputElement>()
  const button = {
    querySelector: () => ({ focus: () => told.push('button focused') }),
    contains: () => false,
    getBoundingClientRect: () => box(0, 0, 0, 0),
  }
  const page = mount(
    <Popover
      anchor={{ current: button as unknown as HTMLElement }}
      where={() => ({ x: 0, top: 0, height: 100 })}
      className="menu"
      close={() => told.push('closed')}
    >
      <input ref={field} aria-label="名称" onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
    </Popover>,
  )
  const blur = () => {
    told.push('field left')
    Object.assign(document, { activeElement: document.body })
  }
  Object.assign(field.current!, { blur, matches: () => false })
  Object.assign(field.current!.parentNode!, {
    contains: (node: unknown) => node === field.current,
    querySelectorAll: () => [field.current],
  })
  Object.assign(document, { activeElement: field.current })
  await page.settle(() => onWindow.keydown?.forEach((listener) => listener({ key: 'a' })))
  return { page, told }
}

it.each<[string, (page: ReturnType<typeof mount>) => Promise<void>, string[]]>([
  ['a press outside, which leaves the focus to the page', (page) => page.tell('pointerdown', { target: document.body }), []],
  ['Tab, which goes on from its button', (page) => page.fire('keydown', '名称', { key: 'Tab' }), ['button focused']],
])('a menu closed by %s, has its field left first, which keeps what was typed', async (_, close, after) => {
  const { page, told } = await typing()
  await close(page)
  page.show(null)
  expect(told).toEqual(['field left', 'closed', ...after])
})

it('a menu that closes as its field lets go of the focus on Enter gives that back to its button, which the key does not press', async () => {
  const { page, told } = await typing()
  await page.fire('keydown', '名称', { key: 'Enter', preventDefault: () => told.push('key ended') })
  page.show(null)
  expect(told).toEqual(['field left', 'key ended', 'button focused'])
})

// The canvas still waits under an open menu to compare the pictures made with several models (canvas/awaiting.ts),
// which a covered canvas gives up.
it('an open menu leaves the canvas uncovered', () => {
  mount(
    <Popover anchor={{ current: null }} where={() => ({ x: 0, top: 0, height: 100 })} className="menu" close={() => undefined}>
      <button>平铺</button>
    </Popover>,
  )
  expect(covered()).toBe(false)
})
