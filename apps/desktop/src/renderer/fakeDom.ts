/**
 * For the page's tests: just enough of a DOM for React to mount, update and click what a test renders, which keeps its
 * state and runs its effects between renders as on the page. The tests run in Node, without a browser's DOM.
 *
 * A test file that mounts stubs, before its modules load, `window` as `{ HTMLIFrameElement: class {} }` or more (React
 * checks the window for a focused iframe on each commit) and `IS_REACT_ACT_ENVIRONMENT` as true (`act` warns otherwise).
 */
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, vi, type Mock } from 'vitest'
import type { api } from './bridge'

/**
 * The roots the running test mounted, unmounted as it ends. One left mounted keeps rendering as its timers fire, and
 * what it opens in the window's top layer then lands in `document.body`, which by then is a later test's.
 */
const mounted = new Set<Root>()
afterEach(() => {
  act(() => {
    for (const root of mounted) root.unmount()
  })
  mounted.clear()
})

// Nor does a frame come, unless the test brings its own: what follows its anchor from frame to frame, as an open menu
// does, stays where it was first put. Stubbed as the module loads, so a test may move the camera, which cancels the
// frame it waits for, before it mounts anything. A mount restores only a stub `unstubAllGlobals` removed, never one a
// test supplied.
function stubFrames(): void {
  if (!('requestAnimationFrame' in globalThis)) vi.stubGlobal('requestAnimationFrame', () => 0)
  if (!('cancelAnimationFrame' in globalThis)) vi.stubGlobal('cancelAnimationFrame', () => undefined)
  // Nor does a size ever change.
  if (!('ResizeObserver' in globalThis))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = () => undefined
        disconnect = () => undefined
      },
    )
}

stubFrames()

/** The element `focus` was last called on, until it is left with `blur`. */
const keyboard: { focused: FakeNode | null } = { focused: null }

/** Has React hear, at the root it listens on, that `node` was left. */
function tellLeft(node: FakeNode): void {
  let at = node
  while (at.parentNode) at = at.parentNode
  for (const listener of at.listeners['focusout'] ?? []) listener({ type: 'focusout', target: node, timeStamp: 0 })
}

class FakeNode {
  childNodes: FakeNode[] = []
  parentNode: FakeNode | null = null
  attrs: Record<string, string> = {}
  listeners: Record<string, ((event: object) => void)[]> = {}
  // React sets a custom property, such as a panel's `--hue`, through `setProperty`.
  style: Record<string, unknown> = {
    setProperty(this: Record<string, unknown>, name: string, value: string) {
      this[name] = value
    },
  }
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
  get parentElement() {
    return this.parentNode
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
  removeAttribute(name: string) {
    delete this.attrs[name]
  }
  addEventListener(type: string, listener: (event: object) => void) {
    ;(this.listeners[type] ??= []).push(listener)
  }
  removeEventListener(type: string, listener: (event: object) => void) {
    this.listeners[type] = this.listeners[type]?.filter((l) => l !== listener) ?? []
  }
  contains(node: FakeNode | null): boolean {
    return !!node && (node === this || this.contains(node.parentNode))
  }
  get children(): FakeNode[] {
    return this.childNodes.filter((n) => n.nodeType === 1)
  }
  // React marks a select's options selected as it sets the select's value.
  get options(): FakeNode[] {
    return this.children.filter((n) => n.nodeName.toLowerCase() === 'option')
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((n) => n.textContent).join('')
  }
  set textContent(text: string) {
    this.childNodes = []
    if (text) this.appendChild(new FakeNode('#text', text))
  }
  // Nothing is laid out or drawn: an element is an empty box at the page's corner that takes the pointer, and a canvas
  // ignores what it is told to draw and saves as an empty PNG.
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0, height: 0 }
  }
  declare offsetHeight: number
  declare offsetParent: object | null
  setPointerCapture = () => undefined
  hasPointerCapture = () => false
  releasePointerCapture = () => undefined
  // Nor do elements sit inside the classes a page's styles give them: nothing is found above one, or in one, and a class
  // a page adds by hand, as where a port's name slides out, changes nothing.
  closest = () => null
  // Nor below one: a menu, which focuses a control of its own as it opens, finds none.
  querySelector = () => null
  // But what it holds is found by tag, as a page finds the players it stops.
  querySelectorAll = (tags: string): FakeNode[] =>
    this.children.flatMap((n) => [...(tags.split(',').includes(n.nodeName.toLowerCase()) ? [n] : []), ...n.querySelectorAll(tags)])
  classList = { add: () => undefined, remove: () => undefined, toggle: () => false, contains: () => false }
  // Nor is anything scrolled: a part brought into view, as a card opened for its plugin is, stays where it is, and only
  // counts how often it was asked to. It answers a promise, as Chromium's does.
  scrolledIntoView = 0
  scrollIntoView = () => {
    this.scrolledIntoView++
    return Promise.resolve()
  }
  scrollTo = () => undefined
  // Nor does anything move: an animation is over as it starts, and a video neither plays nor stops.
  animate = () => ({ finished: Promise.resolve(), cancel: () => undefined, reverse: () => undefined })
  getAnimations = () => []
  play = () => Promise.resolve()
  pause = () => undefined
  // The keyboard's focus goes where React or the page puts it, as on a field with `autoFocus` or a list a page focuses
  // itself, and only there: a click moves no focus. A key a test presses (`key`) goes to it.
  focus = () => {
    keyboard.focused = this
  }
  // A field left on Enter, which keeps what it holds as it hears it was left.
  blur = () => {
    if (keyboard.focused !== this) return
    keyboard.focused = null
    tellLeft(this)
  }
  showModal = () => {
    this.setAttribute('open', '')
    this.focus()
  }
  close = () => this.removeAttribute('open')
  // Nor is any text selected: a field that selects what it holds as it gets the keys, as a slider's value does, does not.
  // Where the page puts a field's caret is kept.
  select = () => undefined
  value?: string
  defaultValue?: string
  caret?: number
  get textLength() {
    return (this.value ?? this.defaultValue ?? '').length
  }
  setSelectionRange = (at: number) => {
    this.caret = at
  }
  // A canvas draws nothing, and what it shows is blank.
  getContext = () => new Proxy({}, { get: (_, name) => (name === 'getImageData' ? blank : () => undefined) })
}
// Of every element at once, as a browser's are, so that a test can give all of them a size.
Object.assign(FakeNode.prototype, { offsetHeight: 0, offsetParent: null })

const blank = (_x: number, _y: number, width: number, height: number) => ({
  data: new Uint8ClampedArray(width * height * 4),
  width,
  height,
})

/** The commands the page sent, without what tells the kernel which of them is which. */
export const commandsOf = (execute: Mock<typeof api.execute>) => execute.mock.calls.map(([{ command, args }]) => ({ command, args }))

/** `first` mounted on the fake DOM: rendered again with `show`, its text, and its buttons by the names they are read out by. */
export function mount(first: ReactNode) {
  stubFrames()
  // The body holds what opens in the window's top layer, such as a chip's menu, beside the page.
  const body = new FakeNode('BODY')
  keyboard.focused = null
  // What listens on the document, as the window's top layer does for the focus moving.
  const heard: Record<string, ((event: object) => void)[]> = {}
  vi.stubGlobal('document', {
    body,
    // The root takes the custom properties a page sets on it, such as how tall the corner is; a query finds nothing.
    documentElement: new FakeNode('HTML'),
    querySelector: () => null,
    querySelectorAll: () => [],
    // No cookie, as in a page the gateway marked with none.
    cookie: '',
    createElement: (tag: string) => new FakeNode(tag.toUpperCase()),
    createElementNS: (_: string, tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => new FakeNode('#text', text),
    addEventListener: (type: string, listener: (event: object) => void) => (heard[type] ??= []).push(listener),
    removeEventListener: (type: string, listener: (event: object) => void) => {
      heard[type] = heard[type]?.filter((l) => l !== listener) ?? []
    },
  })
  // The page is a desktop's: wide and tall, motion not reduced, so no media query the page asks about matches.
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }))
  // There is no layout, so nothing is ever told of a change.
  const Observer = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  for (const observer of ['ResizeObserver', 'MutationObserver']) if (!(observer in globalThis)) vi.stubGlobal(observer, Observer)
  if (!('innerWidth' in globalThis)) vi.stubGlobal('innerWidth', 1600)
  if (!('innerHeight' in globalThis)) vi.stubGlobal('innerHeight', 900)
  const page = new FakeNode('DIV')
  const root = createRoot(page as unknown as HTMLElement)
  mounted.add(root)
  const show = (node: ReactNode) => act(() => root.render(node))
  const under = (node: FakeNode): FakeNode[] => [node, ...node.childNodes.flatMap(under)]
  const elements = () => [...under(page), ...under(body)]
  // An event goes to the listeners of the element and of all it is in: React hears most at the page or the body, in what
  // is drawn into an element of another part (a portal) at that element, and one that does not bubble, as a video's, on
  // its own.
  const send = (event: { type: string; target: FakeNode | undefined; [more: string]: unknown }) => {
    for (let at: FakeNode | null = event.target ?? page; at; at = at.parentNode)
      for (const listener of at.listeners[event.type] ?? []) listener(event)
  }
  const buttons = () => elements().filter((n) => n.nodeName === 'BUTTON')
  // As a browser names it: by its label, else by what it shows, else, showing only an icon, by its tip.
  const name = (button: FakeNode) => button.attrs['aria-label'] ?? (button.textContent || button.attrs.title) ?? ''
  const said = () => buttons().map(name)
  /** The buttons in the element of class `at`. */
  const saidIn = (at: string) =>
    elements()
      .filter((n) => n.attrs.class?.split(' ').includes(at))
      .flatMap(under)
      .filter((n) => n.nodeName === 'BUTTON')
      .map(name)
  /** The attributes of each element of tag `tag` (`a`, `img`, `svg`…), to tell what is drawn and where it points. */
  const tagged = (tag: string) => elements().flatMap((n) => (n.nodeName.toLowerCase() === tag ? [n.attrs] : []))
  /** What each heading, of any level, reads, in the page's order: to tell what a part or a card is titled. */
  const headings = () => elements().flatMap((n) => (/^H[1-6]$/.test(n.nodeName) ? [n.textContent] : []))
  /** The inline style of the element of class `name`, to tell where it is drawn. */
  const styleOf = (name: string) => elements().find((n) => n.attrs.class?.split(' ').includes(name))?.style
  /** Each link, by what it is read out as, with its address. */
  const links = () =>
    elements()
      .filter((n) => n.nodeName === 'A')
      .map((a) => ({ name: name(a), href: a.attrs.href }))
  const text = () => page.textContent + body.textContent
  // A browser sends no click to a control a disabled fieldset holds, as a page that may not edit greys its controls.
  const locked = (node: FakeNode): boolean =>
    !!node.parentNode && ((node.parentNode.nodeName === 'FIELDSET' && 'disabled' in node.parentNode.attrs) || locked(node.parentNode))
  const click = (label: string) =>
    act(async () => {
      const target = buttons().find((b) => name(b) === label)
      if (!target || !locked(target)) send({ type: 'click', target, timeStamp: 0 })
    })
  /**
   * Sends event `type`, a pointer's for instance, with `init` to the element of class `at`, or else the one labelled
   * `at` or the button that shows it, as the page would; `own` is what the element has by then, as a video its length once its metadata loads.
   */
  const fire = (type: string, at: string, init: object = {}, own: object = {}) =>
    act(async () => {
      const target =
        elements().find((n) => n.attrs.class?.split(' ').includes(at)) ??
        elements().find((n) => n.attrs['aria-label'] === at) ??
        buttons().find((b) => name(b) === at)
      if (target) Object.assign(target, own)
      send({ type, target, timeStamp: 0, ...init })
    })
  /** The field read out by `name`, or else the one with `name` as its hint, and the handlers React gave it. */
  const field = (name: string) => {
    const found = elements().find(
      (n) => (n.nodeName === 'INPUT' || n.nodeName === 'TEXTAREA') && (n.attrs['aria-label'] ?? n.attrs.placeholder) === name,
    )
    const props = Object.entries(found ?? {}).find(([key]) => key.startsWith('__reactProps$'))?.[1] as
      { onChange?(event: object): void; onKeyDown?(event: object): void } | undefined
    if (!found || !props) throw new Error(`No field is read out as ${name}`)
    return { found, props }
  }
  /**
   * Types `text` into the field read out by `name`, or else the one with `name` as its hint. React hears typing through
   * a browser's input events, which this DOM does not have, so the field's own change handler gets the text, as React
   * would hand it over.
   */
  const type = (name: string, text: string) =>
    act(async () => {
      const { found, props } = field(name)
      if (!props.onChange) throw new Error(`No field to type in is read out as ${name}`)
      Object.assign(found, { value: text })
      props.onChange({ type: 'change', target: found, currentTarget: found, nativeEvent: {} })
    })
  /**
   * Clicks into the field read out by `name` and types `text` letter by letter, through React itself, which `type` goes
   * past: the event's `currentTarget` is gone once its handler returns, and `onSelect` hears where the caret went. Here React finds
   * no `input` event as it loads, and so looks at the field as each key is let go, once it could attach itself to it.
   */
  const enter = async (name: string, text: string) => {
    const { found } = field(name)
    Object.assign(document, { activeElement: found })
    Object.assign(found, { attachEvent: () => undefined, detachEvent: () => undefined })
    const tells = (type: string) => act(async () => send({ type, target: found, timeStamp: 0 }))
    Object.assign(found, { selectionStart: 0, selectionEnd: 0 })
    for (const type of ['mousedown', 'focusin', 'mouseup']) await tells(type)
    for (const letter of text) {
      const value = valueOf(name) + letter
      Object.assign(found, { value, selectionStart: value.length, selectionEnd: value.length })
      await tells('keyup')
    }
    Object.assign(document, { activeElement: undefined })
  }
  /** What the field read out by `name`, or else the one with `name` as its hint, shows, as the page last set it. */
  const valueOf = (name: string) => {
    // A textarea React just made has its words as its default, which in a browser is its value until that is set.
    const { value, defaultValue } = field(name).found as { value?: unknown; defaultValue?: unknown }
    return String(value ?? defaultValue ?? '')
  }
  /**
   * Presses `key` in the field read out by `name`, or else the one with `name` as its hint, as `type` types: to its
   * handler. Resolves to whether the handler kept the key from its browser default, such as typing a new line.
   */
  const press = async (name: string, key: string) => {
    let prevented = false
    await act(async () => {
      const { found, props } = field(name)
      props.onKeyDown?.({
        type: 'keydown',
        key,
        target: found,
        currentTarget: found,
        nativeEvent: {},
        preventDefault: () => {
          prevented = true
        },
        stopPropagation: () => undefined,
      })
    })
    return prevented
  }
  /**
   * Presses `key` on the element that has the keyboard's focus, as the page would hear it. Throws when none has, or the
   * one that had it is gone from the page, as nothing would hear the key.
   */
  const key = (key: string) =>
    act(async () => {
      const { focused } = keyboard
      const target = focused && elements().includes(focused) ? focused : undefined
      if (!target) throw new Error(`Nothing has the focus to hear ${key}`)
      send({ type: 'keydown', target, key, timeStamp: 0, preventDefault: () => undefined })
    })
  /** What has the keyboard's focus, by the name it is read out by; undefined while nothing on the page has it. */
  const focused = () => {
    const { focused } = keyboard
    return focused && elements().includes(focused) ? name(focused) : undefined
  }
  /** Where the page last put the caret in the field that has the keyboard's focus. */
  const caret = () => keyboard.focused?.caret
  /** Sends `event` of `type` to what listens on the document, as a browser sends where the focus goes. */
  const tell = (type: string, event: object) =>
    act(async () => {
      for (const listener of heard[type] ?? []) listener({ type, ...event })
    })
  /** Makes `change`, such as to the page's store, lets the promises the mounted parts wait on settle, and draws the result. */
  const settle = (change?: () => void) => act(async () => change?.())
  /** The attributes of each element brought into view so far, and how often it was. */
  const scrolled = () => elements().flatMap((n) => (n.scrolledIntoView ? [{ attrs: n.attrs, times: n.scrolledIntoView }] : []))
  show(first)
  return {
    show,
    said,
    saidIn,
    links,
    tagged,
    headings,
    styleOf,
    text,
    click,
    fire,
    type,
    enter,
    valueOf,
    press,
    key,
    focused,
    caret,
    tell,
    settle,
    scrolled,
  }
}
