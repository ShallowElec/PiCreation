/**
 * Starlight: a few faint specks of light that come off things as they move (a dragged picture, a picture gliding into
 * line, a card unfolding) and drift and fade within a second. One canvas over the whole window draws them, above
 * everything and never in the way of the pointer, and only while some are alive. They are a trace of the motion, not
 * a decoration: few, small and dim.
 */
import { duration } from './motion'

interface Speck {
  x: number
  y: number
  vx: number
  vy: number
  /** Seconds lived and to live. */
  age: number
  life: number
  size: number
  /** Where in its twinkle it starts. */
  phase: number
}

/** More than this alive at once and new ones are dropped: a fast drag must not turn into a cloud. */
const MOST = 140
const specks: Speck[] = []
let canvas: HTMLCanvasElement | null = null
let frame = 0
let last = 0
/** While a picture is made on this machine's GPU: specks keep a window-sized canvas redrawing every frame they live. */
let quiet = false

export function quietSparkles(on: boolean): void {
  quiet = on
}

function surface(): CanvasRenderingContext2D | null {
  if (!canvas) {
    canvas = document.createElement('canvas')
    canvas.className = 'sparkles'
    canvas.setAttribute('aria-hidden', 'true')
    document.body.append(canvas)
  }
  const ratio = devicePixelRatio
  if (canvas.width !== innerWidth * ratio || canvas.height !== innerHeight * ratio) {
    canvas.width = innerWidth * ratio
    canvas.height = innerHeight * ratio
  }
  const context = canvas.getContext('2d')
  context?.setTransform(ratio, 0, 0, ratio, 0, 0)
  return context
}

function draw(now: number): void {
  const context = surface()
  const dt = Math.min(0.05, (now - last) / 1000)
  last = now
  if (!context) return
  context.clearRect(0, 0, innerWidth, innerHeight)
  context.globalCompositeOperation = 'lighter'
  for (let i = specks.length - 1; i >= 0; i--) {
    const s = specks[i]!
    s.age += dt
    if (s.age >= s.life) {
      specks.splice(i, 1)
      continue
    }
    // Drifts on, slowing, and rises a little, as warm light does.
    s.vx *= 1 - 1.8 * dt
    s.vy = s.vy * (1 - 1.8 * dt) - 6 * dt
    s.x += s.vx * dt
    s.y += s.vy * dt
    const t = s.age / s.life
    const fade = t < 0.15 ? t / 0.15 : (1 - t) / 0.85
    const twinkle = 0.65 + 0.35 * Math.sin(s.phase + s.age * 14)
    const alpha = 0.75 * fade * twinkle
    const glow = context.createRadialGradient(s.x, s.y, 0, s.x, s.y, s.size * 3)
    glow.addColorStop(0, `rgba(255, 248, 232, ${alpha})`)
    glow.addColorStop(0.35, `rgba(250, 236, 205, ${alpha * 0.35})`)
    glow.addColorStop(1, 'rgba(250, 236, 205, 0)')
    context.fillStyle = glow
    context.fillRect(s.x - s.size * 3, s.y - s.size * 3, s.size * 6, s.size * 6)
  }
  frame = specks.length ? requestAnimationFrame(draw) : 0
  if (!frame) context.clearRect(0, 0, innerWidth, innerHeight)
}

/**
 * Lets `count` specks go from around the screen point (x, y), within `spread` px, drifting at about (vx, vy) px/s
 * with some scatter. Nothing happens when motion is off, the user turned starlight off, or the sparkles are quiet.
 */
export function sparkle(x: number, y: number, o: { count?: number; spread?: number; vx?: number; vy?: number } = {}): void {
  if (quiet || duration('sparkle', 1) === 0) return
  const { count = 1, spread = 6, vx = 0, vy = 0 } = o
  for (let i = 0; i < count && specks.length < MOST; i++) {
    const angle = Math.random() * Math.PI * 2
    specks.push({
      x: x + Math.cos(angle) * spread * Math.random(),
      y: y + Math.sin(angle) * spread * Math.random(),
      vx: vx * (0.3 + Math.random() * 0.5) + (Math.random() - 0.5) * 24,
      vy: vy * (0.3 + Math.random() * 0.5) + (Math.random() - 0.5) * 24,
      age: 0,
      life: 0.6 + Math.random() * 0.6,
      size: 0.8 + Math.random() * 1.1,
      phase: Math.random() * Math.PI * 2,
    })
  }
  if (!frame) {
    last = performance.now()
    frame = requestAnimationFrame(draw)
  }
}

/**
 * Specks from the edges of a box moving at (vx, vy) px/s on screen, from the edges it moves away from, as many as its
 * speed earns over `dt` seconds: a still box sheds none, a fast one a few.
 */
export function sparkleTrail(box: { x: number; y: number; w: number; h: number }, vx: number, vy: number, dt: number): void {
  const speed = Math.hypot(vx, vy)
  // About one speck per 40 px travelled, never more than three a frame.
  const count = Math.min(3, Math.floor((speed * dt) / 40 + Math.random()))
  for (let i = 0; i < count; i++) {
    // A point on the trailing edges: the side facing away from the motion is the likelier.
    const horizontal = Math.random() < Math.abs(vx) / (Math.abs(vx) + Math.abs(vy) + 1e-6)
    const x = horizontal ? (vx > 0 ? box.x : box.x + box.w) : box.x + Math.random() * box.w
    const y = horizontal ? box.y + Math.random() * box.h : vy > 0 ? box.y : box.y + box.h
    sparkle(x, y, { vx: -vx * 0.15, vy: -vy * 0.15, spread: 4 })
  }
}

/** Specks along the edges of a box, e.g. a card as it unfolds: `count` of them, spread round its outline. */
export function sparkleOutline(box: { x: number; y: number; w: number; h: number }, count: number): void {
  for (let i = 0; i < count; i++) {
    const along = Math.random() * 2 * (box.w + box.h)
    const [x, y] =
      along < box.w
        ? [box.x + along, box.y]
        : along < box.w + box.h
          ? [box.x + box.w, box.y + along - box.w]
          : along < 2 * box.w + box.h
            ? [box.x + along - box.w - box.h, box.y + box.h]
            : [box.x, box.y + along - 2 * box.w - box.h]
    sparkle(x, y, { spread: 3 })
  }
}
