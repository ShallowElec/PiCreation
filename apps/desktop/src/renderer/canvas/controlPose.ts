import { colors, joints, limbs, poseRadius, type Drawing } from '@picreation/kernel/shared/drawing'
import type { Point } from './camera'

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

/** Use one scale for both axes, even on a very wide or tall shot. */
export function standing(width: number, height: number, center = 0.5): Point[] {
  const unit = Math.min(height, width * (center === 0.5 ? 2 : 1)) / 100
  return joints.map(([, x, y]) => ({ x: width * center + x * unit, y: height / 2 + y * unit }))
}

/** Dragging, keyboard nudges and rigid scaling work in output pixels; only the saved positions are relative. */
export function poseInFrame(drawing: Drawing | undefined, width: number, height: number): Point[][] {
  return drawing?.kind === 'pose'
    ? drawing.people.map((pose) => pose.map(({ x, y }) => ({ x: x * width, y: y * height })))
    : [standing(width, height)]
}

export function poseDrawing(people: Point[][], width: number, height: number): Drawing {
  return { kind: 'pose', people: people.map((pose) => pose.map(({ x, y }) => ({ x: x / width, y: y / height }))) }
}

/** A joint moves alone. At the frame boundary a whole person stops or changes scale as one, without bending. */
export function adjustPose(points: Point[], width: number, height: number, joint: number, dx: number, dy: number, scale = 1): Point[] {
  const r = poseRadius(width, height)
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
  const r = poseRadius(ctx.canvas.width, ctx.canvas.height)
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
