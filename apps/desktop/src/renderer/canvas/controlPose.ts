import type { Point } from './camera'

// COCO-18, frontal view. The model reads limb colours by connection order, not by either endpoint.
const joints: [string, number, number][] = [
  ['鼻尖', 0, -38],
  ['颈部', 0, -28],
  ['右肩', -10, -27],
  ['右肘', -16, -12],
  ['右手腕', -20, 1],
  ['左肩', 10, -27],
  ['左肘', 16, -12],
  ['左手腕', 20, 1],
  ['右髋', -7, 2],
  ['右膝', -9, 22],
  ['右脚踝', -11, 43],
  ['左髋', 7, 2],
  ['左膝', 9, 22],
  ['左脚踝', 11, 43],
  ['右眼', -2, -40],
  ['左眼', 2, -40],
  ['右耳', -5, -38],
  ['左耳', 5, -38],
]
const limbs: [number, number][] = [
  [1, 2],
  [1, 5],
  [2, 3],
  [3, 4],
  [5, 6],
  [6, 7],
  [1, 8],
  [8, 9],
  [9, 10],
  [1, 11],
  [11, 12],
  [12, 13],
  [1, 0],
  [0, 14],
  [14, 16],
  [0, 15],
  [15, 17],
]
export const jointNames = joints.map(([name]) => name)
const colors = joints.map((_, i) => `hsl(${i * 20} 100% 50%)`)
const radius = (width: number, height: number) => Math.max(1, Math.min(width, height) / 128)
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

/** Use one scale for both axes, even on a very wide or tall shot. */
export function standing(width: number, height: number, center = 0.5): Point[] {
  const unit = Math.min(height, width * (center === 0.5 ? 2 : 1)) / 100
  return joints.map(([, x, y]) => ({ x: width * center + x * unit, y: height / 2 + y * unit }))
}

/** A joint moves alone. At the frame boundary a whole person stops or changes scale as one, without bending. */
export function adjustPose(points: Point[], width: number, height: number, joint: number, dx: number, dy: number, scale = 1): Point[] {
  const r = radius(width, height)
  const at = points[joint]
  if (at) return points.with(joint, { x: clamp(at.x + dx, r, width - r), y: clamp(at.y + dy, r, height - r) })
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  const left = Math.min(...xs),
    right = Math.max(...xs),
    top = Math.min(...ys),
    bottom = Math.max(...ys)
  const factor = Math.min(scale, (width - 2 * r) / (right - left), (height - 2 * r) / (bottom - top))
  const halfW = ((right - left) * factor) / 2,
    halfH = ((bottom - top) * factor) / 2
  const x = (left + right) / 2,
    y = (top + bottom) / 2
  const cx = clamp(x + dx, r + halfW, width - r - halfW),
    cy = clamp(y + dy, r + halfH, height - r - halfH)
  return points.map((p) => ({ x: cx + (p.x - x) * factor, y: cy + (p.y - y) * factor }))
}

export function drawPose(ctx: CanvasRenderingContext2D, points: Point[]) {
  const r = radius(ctx.canvas.width, ctx.canvas.height)
  ctx.globalAlpha = 0.6
  limbs.forEach(([from, to], i) => {
    const a = points[from]!,
      b = points[to]!
    const dx = b.x - a.x,
      dy = b.y - a.y
    ctx.fillStyle = colors[i]!
    ctx.beginPath()
    ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.hypot(dx, dy) / 2, r, Math.atan2(dy, dx), 0, 2 * Math.PI)
    ctx.fill()
  })
  ctx.globalAlpha = 1
  points.forEach(({ x, y }, i) => {
    ctx.fillStyle = colors[i]!
    ctx.beginPath()
    ctx.arc(x, y, r, 0, 2 * Math.PI)
    ctx.fill()
  })
}
