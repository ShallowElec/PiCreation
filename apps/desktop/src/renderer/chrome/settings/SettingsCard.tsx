/**
 * Settings: one large card that unfolds out of the star in the corner and folds back into it. The canvas stays behind
 * it, darkened, and takes no input while it is open. Sections on the left in a few titled groups, the chosen one on the
 * right; on a phone the card fills the screen and the sections are a row across its top. Every change is saved as it is
 * made. Changing section never cuts: the pages crossfade and the highlight in the
 * navigation glides to the chosen item.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CancelButton } from '../../icons'
import { holdModal, ownsKeys } from '../../modal'
import { duration } from '../../motion'
import { useNarrow } from '../../narrow'
import { sparkle, sparkleOutline } from '../../sparkle'
import type { Store } from '../../store'
import { groupsOf, sectionOf, useSections, type SectionDef } from './sections'

const UNFOLD = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }
/** How long, in ms, one page takes to give way to the next, and the highlight to glide to it. */
const TURN_MS = 240

type Box = { x: number; y: number; w: number; h: number }
const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, w: r.width, h: r.height }
}

export function SettingsCard({
  store,
  section,
  onSection,
  onClose,
}: {
  store: Store
  /** A section's id; an unknown one opens the first section. */
  section: string
  onSection(id: string): void
  onClose(): void
}) {
  const sections = useSections(store)
  const current = sectionOf(sections, section).id
  const card = useRef<HTMLDivElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  const [closing, setClosing] = useState(false)
  /** The unfolding, card and scrim; folding plays these same animations backwards, from wherever they are. */
  const motion = useRef<Animation[]>([])
  const shedding = useRef(0)

  // While the card unfolds or folds, its outline sheds a faint trace of starlight, a speck or two a frame.
  const shed = (animation: Animation) => {
    cancelAnimationFrame(shedding.current)
    const frame = () => {
      const el = card.current
      if (!el || animation.playState !== 'running') return
      sparkleOutline(boxOf(el), Math.random() < 0.3 ? 2 : 1)
      shedding.current = requestAnimationFrame(frame)
    }
    shedding.current = requestAnimationFrame(frame)
  }
  useEffect(() => () => cancelAnimationFrame(shedding.current), [])

  // It unfolds once, when it opens: from the star (nearly no size, at the corner) to its place.
  useLayoutEffect(() => {
    const el = card.current
    if (!el) return
    const box = el.getBoundingClientRect()
    const star = { x: 46, y: innerHeight - 42 }
    const folded = {
      transform: `translate(${star.x - box.x - box.width / 2}px, ${star.y - box.y - box.height / 2}px) scale(0.05)`,
      opacity: 0,
    }
    const options = { ...UNFOLD, duration: duration('unfold', UNFOLD.duration), fill: 'both' as const }
    const unfolding = el.animate([folded, { transform: 'none', opacity: 1 }], options)
    motion.current = [unfolding, ...(scrim.current ? [scrim.current.animate([{ opacity: 0 }, { opacity: 1 }], options)] : [])]
    shed(unfolding)
  }, [])

  const close = () => {
    if (closing) return
    setClosing(true)
    const [folding] = motion.current
    if (!folding) return onClose()
    for (const a of motion.current) a.reverse()
    folding.onfinish = onClose
    shed(folding)
  }

  // While open, the card owns the keyboard: Escape folds it, and nothing reaches the canvas.
  useEffect(() => holdModal('settings'), [])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // The file browser opened from here, or a question over the card, takes Escape for itself.
      if (e.key === 'Escape' && ownsKeys('settings')) {
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })

  // The page being left stays a moment while it fades; its scroll position stays with it.
  const [pages, setPages] = useState<{ current: string; leaving: string | null }>({ current, leaving: null })
  if (pages.current !== current) setPages({ current, leaving: duration('unfold', TURN_MS) ? pages.current : null })
  const pageEls = useRef(new Map<string, HTMLDivElement>())
  const turned = useRef(false)
  useLayoutEffect(() => {
    if (!turned.current) {
      turned.current = true
      return
    }
    const ms = duration('unfold', TURN_MS)
    const entering = pageEls.current.get(pages.current)
    const leaving = pages.leaving && pageEls.current.get(pages.leaving)
    if (!entering || !ms) return
    for (const a of entering.getAnimations()) a.cancel()
    // Fade through rather than across: two pages of text on top of each other read as a jumble, so the old one is
    // nearly gone before the new one rises in.
    entering.animate(
      [
        { opacity: 0, transform: 'translateY(14px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: ms, delay: leaving ? ms * 0.3 : 0, easing: UNFOLD.easing, fill: 'backwards' },
    )
    const title = entering.querySelector('h2')
    if (title) {
      const t = boxOf(title)
      for (let i = 0; i < 2; i++) sparkle(t.x + Math.random() * t.w, t.y + t.h * 0.55, { spread: 5, vy: -10 })
    }
    if (leaving) {
      const gone = pages.leaving
      const fading = leaving.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(-6px)' }], {
        duration: ms * 0.4,
        easing: 'cubic-bezier(.4,0,1,1)',
        fill: 'forwards',
      })
      fading.onfinish = () => setPages((p) => (p.leaving === gone ? { ...p, leaving: null } : p))
    }
  }, [pages])

  // The highlight behind the chosen item glides to it rather than jumping. On a phone the items are a row across the
  // top that scrolls sideways, and the chosen one comes to its middle.
  const nav = useRef<HTMLElement>(null)
  const mark = useRef<HTMLSpanElement>(null)
  const marked = useRef<Box | null>(null)
  const narrow = useNarrow()
  useLayoutEffect(() => {
    const n = nav.current
    const button = n?.querySelector<HTMLElement>('button[aria-current="true"]')
    const m = mark.current
    if (!n || !button || !m) return
    const to = { x: button.offsetLeft, y: button.offsetTop, w: button.offsetWidth, h: button.offsetHeight }
    const place = (b: Box) => ({ transform: `translate(${b.x}px, ${b.y}px)`, width: `${b.w}px`, height: `${b.h}px` })
    Object.assign(m.style, place(to))
    const from = marked.current
    marked.current = to
    const ms = duration('unfold', TURN_MS + 40)
    if (from && (from.x !== to.x || from.y !== to.y)) m.animate([place(from), place(to)], { duration: ms, easing: UNFOLD.easing })
    if (n.scrollWidth > n.clientWidth) {
      const left = to.x - (n.clientWidth - to.w) / 2
      n.scrollTo({ left, behavior: from && ms ? 'smooth' : 'instant' })
    }
  }, [current, narrow])

  return (
    <div className="settings">
      <div ref={scrim} className="settings-scrim" onPointerDown={close} />
      <div ref={card} className="settings-card" role="dialog" aria-label="设置">
        <nav ref={nav} className="settings-nav">
          <h2>设置</h2>
          <span ref={mark} className="settings-nav-mark" aria-hidden="true" />
          {groupsOf(sections).map((g) => (
            <div key={g} className="settings-nav-group" role="group" aria-label={g}>
              <h3>{g}</h3>
              {sections
                .filter((s) => s.group === g)
                .map((s) => (
                  <button key={s.id} aria-current={s.id === current} onClick={() => onSection(s.id)}>
                    {s.name}
                  </button>
                ))}
            </div>
          ))}
        </nav>
        <div className="settings-body">
          {[pages.current, pages.leaving].map(
            (id) =>
              id && (
                <div
                  key={id}
                  ref={(el) => {
                    if (el) pageEls.current.set(id, el)
                    else pageEls.current.delete(id)
                  }}
                  className={`settings-page${id === pages.current ? '' : ' leaving'}`}
                  inert={id !== pages.current}
                >
                  <Page store={store} section={sectionOf(sections, id)} />
                </div>
              ),
          )}
        </div>
        <span className="settings-close">
          <CancelButton label="关闭 Esc" onClick={close} />
        </span>
      </div>
    </div>
  )
}

function Page({ store, section }: { store: Store; section: SectionDef }) {
  const { name, intro, Component } = section
  return (
    <>
      <header className="settings-head">
        <h2>{name}</h2>
        <p>{intro}</p>
      </header>
      <Component store={store} />
    </>
  )
}
