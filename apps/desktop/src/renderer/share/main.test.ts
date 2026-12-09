import type { ShareView } from '@picreation/kernel/shared/delivery'
import { beforeEach, expect, it, vi } from 'vitest'

vi.mock(import('@picreation/starry'), () => ({ StarField: class {}, fx: { condense: () => undefined } }) as never)

/**
 * Just enough of a DOM for the share page, which builds its elements by hand: elements found by the selectors the page
 * uses (a tag, classes, `data-` attributes, descendants and lists of these), clicked, and focused. Nothing is laid out,
 * and an animation is over as it starts.
 */
class El {
  readonly tagName: string
  children: El[] = []
  parentNode: El | null = null
  classes = new Set<string>()
  dataset: Record<string, string> = {}
  style: Record<string, unknown> = { setProperty: () => undefined }
  hidden = false
  innerHTML = ''
  #text = ''
  #attributes = new Map<string, string>()
  #listeners = new Map<string, ((event: object) => void)[]>()
  classList = { add: (name: string) => this.classes.add(name), remove: (name: string) => this.classes.delete(name) }
  constructor(tag: string) {
    this.tagName = tag.toLowerCase()
  }
  set className(names: string) {
    this.classes = new Set(names.split(' ').filter(Boolean))
  }
  get textContent(): string {
    return this.#text + this.children.map((c) => c.textContent).join('')
  }
  set textContent(text: string) {
    this.#text = text
    this.children = []
  }
  append(...nodes: El[]) {
    for (const node of nodes) {
      node.remove()
      node.parentNode = this
      this.children.push(node)
    }
  }
  replaceChildren(...nodes: El[]) {
    for (const child of this.children) child.parentNode = null
    this.children = []
    this.append(...nodes)
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
    this.parentNode = null
  }
  setAttribute(name: string, value: string) {
    this.#attributes.set(name, value)
  }
  getAttribute(name: string) {
    return this.#attributes.get(name) ?? null
  }
  removeAttribute(name: string) {
    this.#attributes.delete(name)
  }
  addEventListener(type: string, listener: (event: object) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
  }
  click() {
    for (const listener of this.#listeners.get('click') ?? []) listener({ target: this, stopPropagation: () => undefined })
  }
  focus() {
    dom.focused = this
  }
  animate() {
    return {
      set onfinish(done: () => void) {
        done()
      },
    }
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  #below(): El[] {
    return this.children.flatMap((c) => [c, ...c.#below()])
  }
  #is(compound: string): boolean {
    const tag = /^[a-z]+/.exec(compound)?.[0]
    const classes = [...compound.matchAll(/\.([\w-]+)/g)].map((m) => m[1]!)
    const data = [...compound.matchAll(/\[data-([\w-]+)="([^"]*)"\]/g)]
    return (
      (!tag || this.tagName === tag) &&
      classes.every((c) => this.classes.has(c)) &&
      data.every(([, key, value]) => this.dataset[key!] === value)
    )
  }
  #matches(selector: string): boolean {
    return selector.split(',').some((group) => {
      const [last, ...above] = group.trim().split(/\s+/).reverse()
      if (!this.#is(last!)) return false
      let at = this.parentNode
      for (const compound of above) {
        while (at && !at.#is(compound)) at = at.parentNode
        if (!at) return false
        at = at.parentNode
      }
      return true
    })
  }
  querySelectorAll(selector: string): El[] {
    return this.#below().filter((el) => el.#matches(selector))
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

const dom = { focused: null as El | null }

const VIEW: ShareView = { title: '海边', created: 0, pictures: [{ name: '日落', width: 4, height: 3, likes: 2, liked: false }] }
const answer = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
const unreachable = () => Promise.reject(new TypeError('Failed to fetch'))

/** The window's key listeners, which the large view listens on. */
let keys: ((event: object) => void)[] = []
let body: El

/** The share page as it opens for `fetch`, with its first load done. */
async function open(fetch: (url: string) => Promise<unknown>) {
  vi.resetModules()
  body = new El('body')
  const sky = new El('canvas')
  sky.className = 'sky'
  body.append(sky, new El('main'))
  dom.focused = body
  keys = []
  vi.stubGlobal('document', {
    body,
    title: '',
    get activeElement() {
      return dom.focused
    },
    createElement: (tag: string) => new El(tag),
    createTextNode: (text: string) => Object.assign(new El('#text'), { textContent: text }),
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  })
  vi.stubGlobal('window', {
    addEventListener: (_: string, listener: (event: object) => void) => keys.push(listener),
    removeEventListener: (_: string, listener: (event: object) => void) => (keys = keys.filter((k) => k !== listener)),
  })
  vi.stubGlobal('location', { pathname: '/s/abc', search: '?k=key' })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('Image', class {})
  vi.stubGlobal('fetch', vi.fn(fetch))
  await import('./main')
}

/** Lets the requests the page waits on answer. */
const settle = () => new Promise((done) => setTimeout(done, 0))

beforeEach(() => vi.unstubAllGlobals())

it('takes a like back when it cannot reach the share, and says so', async () => {
  await open((url) => (url.includes('/like') ? unreachable() : answer(VIEW)))
  const like = body.querySelector('[data-like="0"]')!
  like.click()
  await settle()
  expect([like.getAttribute('aria-pressed'), like.querySelector('span')?.textContent, body.querySelector('.notice')?.textContent]).toEqual([
    'false',
    '2',
    '没能标记喜欢，请检查网络后重试。',
  ])
})

it('opens a picture large with 关闭 focused, and gives the focus back to its tile on Escape', async () => {
  await open(() => answer(VIEW))
  const tile = body.querySelector('.tile[data-index="0"] .open')!
  tile.click()
  expect(dom.focused).toBe(body.querySelector('.large .close'))
  for (const key of keys) key({ key: 'Escape' })
  expect([dom.focused, body.querySelector('.large')]).toEqual([tile, null])
})

it('offers to try again when the share cannot be reached, and shows it once it can', async () => {
  let reachable = false
  await open(() => (reachable ? answer(VIEW) : unreachable()))
  expect(body.textContent).toContain('没能打开这个分享，请检查网络后重试。')
  reachable = true
  body.querySelector('.retry')!.click()
  await settle()
  expect(body.querySelectorAll('.tile')).toHaveLength(1)
})
