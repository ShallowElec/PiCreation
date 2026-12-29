import { styleCut } from '../shared/editEffects'
import type { Mask } from '../shared/effects'
import type { Box } from '../shared/finish'
import type { FollowMotionOp } from '../shared/followMotion'
import { mergeKey, motionAt, sliceKeys, textStyle, withoutChannels, type Keyframe } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import type { FilmRange, PositionKey } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { positionAt } from '../shared/textAnimation'
import { endOf, laidOut, type Caption, type Cut, type Overlay, type PlayedClip } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import { fittedView, trackingClip, trackSubject } from './trackMask'
import { inSource, view } from './visualAnalysis'

// Push and zoom enter after the clip's own motion, and only overlays enter at the very start of the cut.
function poseAt(clip: PlayedClip, local: number) {
  const pose = motionAt(clip, local)
  const duration = Math.min(clip.frames, clip.transitionFrames)
  if (local < duration && (clip.start || 'lane' in clip)) {
    const remaining = 1 - local / duration
    if (clip.transition === 'push') pose.x += remaining
    if (clip.transition === 'pull') pose.x -= remaining
    if (clip.transition === 'zoom') {
      const zoom = 1 + 0.3 * remaining
      pose.scale *= zoom
      pose.x *= zoom
      pose.y *= zoom
    }
  }
  return pose
}

// An effect mask lives at its own point in the stack. A later full-frame flip moves the mask with the picture.
function flips(clip: PlayedClip, end = clip.effects?.length ?? 0) {
  let horizontal = false,
    vertical = false
  for (let i = 0; i < end; i++) {
    const effect = clip.effects![i]!
    if (effect.disabled || (effect.type !== 'flipX' && effect.type !== 'flipY')) continue
    if (effect.mask) throw new KernelError('invalid', '局部翻转的画面无法确定唯一跟踪位置，请先停用该效果')
    if (effect.type === 'flipX') horizontal = !horizontal
    else vertical = !vertical
  }
  return { horizontal, vertical }
}

/** A zero-area point is a matte seed, not a region to pad out or pull in from a letterbox bar. */
function mapped(box: Box, image: ReturnType<typeof view>): Box {
  const [l, t, r, b] = box
  if (l === r && t === b) {
    const x = image.u(l, t),
      y = image.v(l, t)
    if (image.opacity && x >= image.x0 && x <= image.x1 && y >= image.y0 && y <= image.y1) return [x, y, x, y]
  } else {
    const result = inSource(box, image)
    if (result) return result
  }
  throw new KernelError('invalid', '请在所选片段的可见画面内框选主体')
}

/** Monitor → fitted, untransformed picture. The frame is absolute, even for overlays. */
export function fittedBox(cut: Cut, clip: PlayedClip, box: Box, frame: number): Box {
  if (frame < clip.start || frame >= endOf(clip)) throw new KernelError('invalid', '请在所选视频片段内框选主体')
  const transform = poseAt(clip, frame - clip.start)
  const image = view(cut, { ...clip, fit: 'contain', transform, keyframes: undefined }, cut.width / cut.height, 0)
  const [l, t, r, b] = mapped(box, image)
  const { horizontal, vertical } = flips(clip)
  return [horizontal ? 1 - r : l, vertical ? 1 - b : t, horizontal ? 1 - l : r, vertical ? 1 - t : b]
}

/** Fitted picture → normalized coordinates of the upright, uncropped file. */
export function sourceBox(cut: Cut, clip: PlayedClip, box: Box, aspect: number): Box {
  return mapped(box, fittedView(cut, clip, aspect))
}

function rectangle([left, top, right, bottom]: Box): Mask {
  return { shape: 'rectangle', x: (left + right) / 2, y: (top + bottom) / 2, width: right - left, height: bottom - top }
}

/** The fitted coordinate space and local key times are shared by matte, lip sync and effect masks. */
export async function followBox(input: ProductionInput, id: string, box: Box, frame?: number): Promise<PositionKey[]> {
  input.signal.throwIfAborted()
  const clip = trackingClip(input.cut, id)
  const result = await trackSubject(input, clip, rectangle(box), frame)
  if (!('keys' in result)) throw new KernelError('invalid', result.notices.join('；'))
  return result.keys
}

/** Fitted point → monitor, keeping the clip-local clock and any off-screen displacement. */
export function monitorPoint(cut: Cut, clip: PlayedClip, point: PositionKey): PositionKey {
  const { horizontal, vertical } = flips(clip)
  const pose = poseAt(clip, point.frame)
  const aspect = cut.width / cut.height
  const angle = (pose.rotation * Math.PI) / 180
  const cos = Math.cos(angle),
    sin = Math.sin(angle)
  const dx = (point.x - 0.5) * (horizontal ? -1 : 1) * pose.scale
  const dy = (point.y - 0.5) * (vertical ? -1 : 1) * pose.scale
  return {
    frame: point.frame,
    x: 0.5 + pose.x + dx * cos - (dy * sin) / aspect,
    y: 0.5 + pose.y + dy * cos + dx * sin * aspect,
  }
}

function project(
  cut: Cut,
  clip: PlayedClip,
  keys: PositionKey[],
  range: FilmRange,
  origin: number,
  op: Exclude<FollowMotionOp, { action: 'effect' }>,
  notices: string[],
) {
  const first = range.start - clip.start,
    last = range.end - 1 - clip.start
  const at = new Set([first, last])
  const add = (frame: number) => {
    if (frame > first && frame < last) at.add(frame)
  }
  for (const { frame } of keys) add(frame)
  if (['zoom', 'push', 'pull'].includes(clip.transition)) add(clip.transitionFrames)
  // A quick camera move can fall between two media samples, even when the tracked subject is still.
  for (const key of clip.keyframes ?? []) {
    if (key.x !== undefined || key.y !== undefined || key.rotation !== undefined || key.scale !== undefined) add(key.frame)
    if (at.size > 128) throw new KernelError('invalid', '重叠区的运动关键帧过密，请先缩短跟随范围')
  }
  // Text anchors stay on the canvas; sticker centres can travel up to two canvas widths from its centre.
  const margin = op.action === 'caption' ? 0 : 1.5
  const limit = (v: number) => Math.min(1 + margin, Math.max(-margin, v))
  let clipped = false
  const path = [...at]
    .sort((a, b) => a - b)
    .map((frame) => {
      const point = monitorPoint(cut, clip, positionAt(keys, frame))
      const x = point.x + (op.offsetX ?? 0)
      const y = point.y + (op.offsetY ?? 0)
      clipped ||= x !== limit(x) || y !== limit(y)
      return { frame: clip.start + frame - origin, x: limit(x), y: limit(y) }
    })
  if (clipped) notices.push('部分跟随位置超出可用范围，已限制在边界内，请复核偏移。')
  return path
}

function attachText(cut: Cut, caption: Caption, path: PositionKey[]): Cut {
  const from = path[0]!.frame,
    end = path.at(-1)!.frame + 1
  const previous = caption.positions ?? []
  const at = (frame: number) => {
    if (previous.length) return positionAt(previous, frame)
    const { x, y } = textStyle(cut, caption)
    return { frame, x: x / 100, y: y / 100 }
  }
  const positions = previous.filter((key) => key.frame < from - 1)
  if (from > 0) positions.push(at(from - 1))
  positions.push(...path)
  if (end < caption.frames + (caption.lead ?? 0) + (caption.trail ?? 0) || (previous.at(-1)?.frame ?? -1) >= end) positions.push(at(end))
  positions.push(...previous.filter((key) => key.frame > end))
  if (positions.length > 128) throw new KernelError('invalid', '原有位置与跟随位置合计超过 128 个关键帧，请先拆分文字片段')
  return { ...cut, captions: cut.captions.map((item) => (item === caption ? { ...item, positions } : item)) }
}

/** Slice only X/Y on either side so a cut through an eased move cannot change voice, opacity, scale or rotation. */
function attachSticker(cut: Cut, sticker: Overlay, path: PositionKey[]): Cut {
  const from = path[0]!.frame,
    end = path.at(-1)!.frame + 1
  const previous = sticker.keyframes ?? []
  const merged = new Map<number, Keyframe>()
  const insert = (key: Keyframe) => {
    const old = merged.get(key.frame)
    merged.set(key.frame, old ? mergeKey(old, key) : key)
  }
  for (const key of previous) {
    const kept = withoutChannels(key, ['x', 'y'])
    if (kept) insert(kept)
  }
  const length = Math.max(sticker.frames, (previous.at(-1)?.frame ?? -1) + 1)
  if (from || end < length) {
    const xy = previous.flatMap((key) => withoutChannels(key, ['opacity', 'volume', 'rotation', 'scale']) ?? [])
    const keep = (start: number, frames: number, frame: number) => {
      const { x, y } = motionAt(sticker, frame)
      insert({ frame, x, y })
      for (const key of sliceKeys(xy, start, frames)) insert({ ...key, frame: start + key.frame })
    }
    if (from) keep(0, from, from - 1)
    if (end < length) keep(end, length - end, end)
  }
  for (const { frame, x, y } of path) insert({ frame, x: x - 0.5, y: y - 0.5 })
  const keyframes = [...merged.values()].sort((a, b) => a.frame - b.frame)
  return { ...cut, overlays: cut.overlays!.map((item) => (item === sticker ? { ...item, keyframes } : item)) }
}

export async function followMotion(input: ProductionInput, op: FollowMotionOp): Promise<ProductionResult> {
  const { cut, signal } = input
  signal.throwIfAborted()
  const layout = laidOut(cut)
  const clip = trackingClip(cut, op.id, layout)
  const caption = op.action === 'caption' ? layout.captions.get(op.target) : undefined
  const sticker = op.action === 'sticker' ? cut.overlays?.find((item) => item.id === op.target && !item.excluded) : undefined
  const target = op.action === 'effect' ? clip : (caption?.played ?? sticker)
  if (!target || sticker?.id === clip.id) throw new KernelError('invalid', '请另选正在播放的文字或贴纸叠加片段')
  if (
    cut.locked.includes(op.action === 'caption' ? 'captions' : 'picture') ||
    sticker?.protected ||
    (op.action === 'effect' && clip.protected)
  )
    throw new KernelError('refused', '请先解锁要修改的轨道或解除镜头保护')
  const range = { start: Math.max(clip.start, target.start), end: Math.min(endOf(clip), endOf(target)) }
  if (range.start >= range.end) throw new KernelError('invalid', '跟随对象和视频没有重叠时间')
  const effect = op.action === 'effect' ? clip.effects?.[op.index] : undefined
  if (op.action === 'effect' && (!effect || effect.disabled || effect.type === 'flipX' || effect.type === 'flipY'))
    throw new KernelError('invalid', '请选择片段上已启用的非翻转效果')
  const seed = rectangle(fittedBox(cut, clip, op.box, op.frame))
  const result = await trackSubject(input, clip, seed, op.frame, range, (fraction) => input.progress(fraction * 0.95))
  if (!('keys' in result)) return result
  const { keys } = result
  const notices = [`已在本机跟踪 ${keys.length} 个取样位置，请复核遮挡和快速运动处。`]
  let next: Cut
  if (op.action === 'effect') {
    const { horizontal, vertical } = flips(clip, op.index)
    for (const key of keys) {
      if (horizontal) key.x = 1 - key.x
      if (vertical) key.y = 1 - key.y
    }
    const mask = { ...(effect!.mask ?? seed), x: keys[0]!.x, y: keys[0]!.y, keys }
    const effects = clip.effects!.with(op.index, { ...effect!, mask })
    next = styleCut(cut, { action: 'set', ids: [clip.id], effects })
  } else {
    const path = project(cut, clip, keys, range, target.start - (caption?.offset ?? 0), op, notices)
    next = caption ? attachText(cut, caption.item, path) : attachSticker(cut, sticker!, path)
  }
  const label = op.action === 'effect' ? '效果遮罩' : caption ? '文字' : '贴纸'
  return { cut: next, notices, points: [{ frame: range.start, end: range.end, item: target.id, label: `${label}跟随 · ${clip.name}` }] }
}
