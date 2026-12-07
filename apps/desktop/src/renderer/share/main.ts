/**
 * The share page: the pictures of one share link over the star sky, for anyone with the link. It reaches the kernel
 * only through the share's own routes with the share's key, and is its own small page rather than the app in a
 * read-only mode, so a viewer loads a few kilobytes and none of the app. A viewer can open a picture large and like
 * it; their likes go to the share, under a random id this browser keeps and an optional name.
 */
import '@picreation/starry/tokens.css'
import './share.css'
import { fx, StarField } from '@picreation/starry'
import type { ShareView } from '@picreation/kernel/shared/delivery'

const id = location.pathname.split('/')[2] ?? ''
const key = new URLSearchParams(location.search).get('k') ?? ''
const route = (path: string, query = '') => `/s/${id}${path}?k=${encodeURIComponent(key)}${query}`
const still = matchMedia('(prefers-reduced-motion: reduce)').matches

/** A value this browser keeps, or `fallback` for this visit only where it keeps nothing (a private window, blocked storage). */
function kept(name: string, fallback: string): string {
  try {
    return localStorage.getItem(name) ?? fallback
  } catch {
    return fallback
  }
}
function keep(name: string, value: string): void {
  try {
    localStorage.setItem(name, value)
  } catch {
    // Kept for this visit only; the like itself still counts.
  }
}

// Random from getRandomValues, which pages served over plain HTTP have too, unlike randomUUID.
const viewer = kept(
  'picreation-viewer',
  [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join(''),
)
keep('picreation-viewer', viewer)

const STAR =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.5C12.7 8 16 11.3 21.5 12 16 12.7 12.7 16 12 21.5 11.3 16 8 12.7 2.5 12 8 11.3 11.3 8 12 2.5Z"/></svg>'
const HEART =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5s-7-4.4-7-9.6A3.9 3.9 0 0 1 12 7.6a3.9 3.9 0 0 1 7 2.3c0 5.2-7 9.6-7 9.6z"/></svg>'
const ARROW = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`

/** An element with its properties (such as `className`, `ariaLabel`) and children. */
function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Node[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  Object.assign(el, props)
  el.append(...children)
  return el
}

const main = document.querySelector('main') as HTMLElement
const sky = document.querySelector('canvas.sky') as HTMLCanvasElement
new StarField(sky, { band: true, drift: still ? 0 : 0.9 })

let view: ShareView

/** Every like button of a picture, in the grid and in the large view, shows the same thing. */
function showLikes(index: number): void {
  const p = view.pictures[index]
  if (!p) return
  for (const button of document.querySelectorAll<HTMLButtonElement>(`[data-like="${index}"]`)) {
    button.setAttribute('aria-pressed', String(p.liked))
    button.setAttribute('aria-label', p.liked ? '取消喜欢' : '喜欢')
    const count = button.querySelector('span')
    if (count) count.textContent = p.likes ? String(p.likes) : ''
  }
}

async function like(index: number): Promise<void> {
  const p = view.pictures[index]
  if (!p) return
  const liked = !p.liked
  view.pictures[index] = { ...p, liked, likes: p.likes + (liked ? 1 : -1) }
  showLikes(index)
  const name = kept('picreation-viewer-name', '').trim()
  const res = await fetch(route('/like'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ picture: index, liked, viewer, ...(name ? { name } : {}) }),
  })
  if (res.ok) view = (await res.json()) as ShareView
  else view.pictures[index] = p
  showLikes(index)
}

function likeButton(index: number): HTMLButtonElement {
  const button = element('button', { className: 'like', innerHTML: `${HEART}<span></span>` })
  button.dataset['like'] = String(index)
  button.addEventListener('click', (e) => {
    e.stopPropagation()
    void like(index)
  })
  return button
}

/** The large view of one picture, grown out of its place in the grid and shrunk back into it. */
function openLarge(start: number): void {
  let index = start
  const image = element('img', { className: 'large-image', alt: '' })
  const name = element('span', { className: 'large-name' })
  const like = element('div', { className: 'large-like' })
  const close = element('button', { className: 'round close', innerHTML: ARROW('M6.5 6.5l11 11M17.5 6.5l-11 11'), ariaLabel: '关闭' })
  const prev = element('button', { className: 'round prev', innerHTML: ARROW('M14.5 6 8.5 12l6 6'), ariaLabel: '上一张' })
  const next = element('button', { className: 'round next', innerHTML: ARROW('M9.5 6l6 6-6 6'), ariaLabel: '下一张' })
  const stage = element('div', { className: 'large-stage' }, image)
  const box = element(
    'div',
    { className: 'large', role: 'dialog', ariaLabel: '查看图片' },
    stage,
    element('div', { className: 'large-foot' }, name, like),
    close,
    prev,
    next,
  )
  document.body.append(box)
  document.body.classList.add('viewing')

  const thumb = (i: number) => document.querySelector<HTMLImageElement>(`.tile[data-index="${i}"] img`)
  const show = (i: number) => {
    index = i
    const p = view.pictures[i]
    if (!p) return
    image.src = thumb(i)?.src ?? ''
    // The small picture holds the place until the full one has come.
    const full = new Image()
    full.onload = () => index === i && (image.src = full.src)
    full.src = route(`/p/${i}`)
    image.alt = p.name
    name.textContent = p.name
    like.replaceChildren(likeButton(i))
    showLikes(i)
    prev.hidden = i === 0
    next.hidden = i === view.pictures.length - 1
  }
  /** The transform that puts the large picture over picture `i`'s place in the grid. */
  const fromGrid = (i: number) => {
    const small = thumb(i)?.getBoundingClientRect()
    const big = image.getBoundingClientRect()
    if (!small || !big.width) return 'scale(0.9)'
    return `translate(${small.x + small.width / 2 - (big.x + big.width / 2)}px, ${small.y + small.height / 2 - (big.y + big.height / 2)}px) scale(${small.width / big.width})`
  }
  const ms = still ? 0 : 380
  const easing = 'cubic-bezier(.22,.8,.24,1)'
  show(start)
  requestAnimationFrame(() => {
    image.animate([{ transform: fromGrid(start), borderRadius: '14px' }, { transform: 'none' }], { duration: ms, easing })
    box.animate([{ backgroundColor: 'oklch(0.08 0.006 60 / 0)' }, {}], { duration: ms, easing })
  })
  const step = (by: number) => {
    const i = index + by
    if (!view.pictures[i]) return
    show(i)
    image.animate(
      [
        { opacity: 0, transform: `translateX(${by * 24}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: still ? 0 : 260, easing },
    )
  }
  const leave = () => {
    window.removeEventListener('keydown', key)
    const shrinking = image.animate([{ transform: 'none' }, { transform: fromGrid(index), borderRadius: '14px' }], {
      duration: ms,
      easing,
      fill: 'forwards',
    })
    box.animate([{}, { backgroundColor: 'oklch(0.08 0.006 60 / 0)' }], { duration: ms, easing, fill: 'forwards' })
    for (const el of [close, prev, next, name, like]) el.animate([{}, { opacity: 0 }], { duration: ms / 2, fill: 'forwards' })
    shrinking.onfinish = () => {
      box.remove()
      document.body.classList.remove('viewing')
    }
  }
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') leave()
    else if (e.key === 'ArrowLeft') step(-1)
    else if (e.key === 'ArrowRight') step(1)
  }
  window.addEventListener('keydown', key)
  close.addEventListener('click', leave)
  prev.addEventListener('click', () => step(-1))
  next.addEventListener('click', () => step(1))
  stage.addEventListener('click', (e) => e.target === stage && leave())
}

function render(): void {
  const date = new Date(view.created).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
  const name = element('input', {
    className: 'viewer-name',
    placeholder: '署名（可选）',
    maxLength: 40,
    value: kept('picreation-viewer-name', ''),
    ariaLabel: '署名，可选，随喜欢一起告诉分享者',
  })
  name.addEventListener('change', () => keep('picreation-viewer-name', name.value.trim()))
  const head = element(
    'header',
    { className: 'head' },
    element('h1', { innerHTML: STAR }, document.createTextNode(view.title)),
    element(
      'p',
      { className: 'facts' },
      element('span', { className: 'fact', textContent: `${view.pictures.length} 张` }),
      element('span', { className: 'fact', textContent: date }),
    ),
    element('label', { className: 'name-field', title: '喜欢时附上的名字，分享者可以看到' }, name),
  )
  const grid = element('section', { className: 'grid' })
  view.pictures.forEach((p, i) => {
    const img = element('img', { src: route(`/t/${i}`), alt: p.name, loading: 'lazy', decoding: 'async' })
    img.style.aspectRatio = `${p.width} / ${p.height}`
    img.addEventListener('load', () => {
      img.classList.add('in')
      if (!still) fx.condense(img, 90)
    })
    const open = element('button', { className: 'open', ariaLabel: `查看「${p.name}」` }, img)
    open.addEventListener('click', () => openLarge(i))
    const tile = element(
      'figure',
      { className: 'tile' },
      open,
      element('figcaption', {}, element('span', { textContent: p.name }), likeButton(i)),
    )
    tile.dataset['index'] = String(i)
    tile.style.setProperty('--ratio', String(p.width / p.height))
    grid.append(tile)
  })
  const foot = element('footer', { className: 'foot', innerHTML: `${STAR}<span>由 PiCreation 分享</span><span class="fact">仅查看</span>` })
  main.replaceChildren(head, grid, foot)
  main.removeAttribute('aria-busy')
  view.pictures.forEach((_, i) => showLikes(i))
}

const res = await fetch(route('/data', `&v=${viewer}`))
if (res.ok) {
  view = (await res.json()) as ShareView
  document.title = `${view.title} · PiCreation 分享`
  render()
} else {
  main.replaceChildren(element('p', { className: 'gone', textContent: '此分享链接无效或已被撤销。' }))
  main.removeAttribute('aria-busy')
}
