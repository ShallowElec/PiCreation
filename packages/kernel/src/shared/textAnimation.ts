/** All times are local to the original cue, including when only a range is rendered. */
import type { PositionKey, WordTiming } from './productionFields'
import type { Caption, PlayedCaption } from './timeline'

export const HIGHLIGHT_COLOR = '#FFF0BE'

const words = new Intl.Segmenter('zh', { granularity: 'word' })
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

/** Keep offsets into the original string: punctuation, whitespace and line breaks take no speaking time. */
export function spokenWords(text: string) {
  const spans: Pick<WordTiming, 'from' | 'to'>[] = []
  const add = (from: number, length: number) => spans.push({ from, to: from + length })
  for (const { segment, index, isWordLike } of words.segment(text)) {
    if (!isWordLike) continue
    if (/\p{Script=Han}/u.test(segment)) {
      for (const part of graphemes.segment(segment)) add(index + part.index, part.segment.length)
    } else add(index, segment.length)
  }
  return spans
}

export function highlightWords({ text, frames, animation, timings }: PlayedCaption) {
  if (animation?.type !== 'highlight') return
  const color = animation.color ?? HIGHLIGHT_COLOR
  // A trimmed cue may have only a pause left. Never fill that pause with estimated words.
  if (timings) return { spans: timings, color }
  const offsets = spokenWords(text)
  if (!offsets.length) offsets.push({ from: 0, to: text.length })
  const spans = offsets.map(({ from, to }, i) => ({
    from,
    to,
    start: Math.ceil((i * frames) / offsets.length),
    end: Math.ceil(((i + 1) * frames) / offsets.length),
  }))
  return { spans, color }
}

/** Absolute normalized bottom centre. Hold the nearest sample outside a nonempty track. */
export function positionAt(keys: readonly PositionKey[], frame: number): PositionKey {
  const i = keys.findIndex((key) => key.frame >= frame)
  if (i < 0) return { ...keys.at(-1)!, frame }
  const b = keys[i]!
  if (b.frame === frame) return b
  if (!i) return { ...b, frame }
  const a = keys[i - 1]!
  const t = (frame - a.frame) / (b.frame - a.frame)
  return { frame, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

/** Limit the whole gesture in percentage points, not each key independently: the path must keep its shape. */
export function captionShift(keys: readonly PositionKey[], x: number, y: number) {
  for (const key of keys) {
    x = Math.max(-100 * key.x, Math.min(100 - 100 * key.x, x))
    y = Math.max(-100 * key.y, Math.min(100 - 100 * key.y, y))
  }
  return { x, y }
}

/** A monitor drag starts at the sampled anchor; the inspector edits the first key. */
export function placeCaption(cue: Caption, target: { x: number; y: number }, delta?: { x: number; y: number }): Caption {
  const keys = cue.positions
  const first = keys?.[0]
  if (!keys || !first) return { ...cue, style: { ...cue.style, ...target } }
  const shift = captionShift(keys, delta?.x ?? target.x - first.x * 100, delta?.y ?? target.y - first.y * 100)
  if (!shift.x && !shift.y) return cue
  const positions = keys.map(({ frame, x, y }) => ({
    frame,
    x: shift.x ? (100 * x + shift.x) / 100 : x,
    y: shift.y ? (100 * y + shift.y) / 100 : y,
  }))
  return { ...cue, positions }
}

/** Leave at least one full-strength frame even when the cue is shorter than the requested entrance and exit. */
export function animationFrames(cue: PlayedCaption, fps: number) {
  return Math.min(cue.animation?.frames ?? Math.max(1, Math.round(fps / 4)), Math.floor((cue.frames - 1) / 2))
}

interface TextKey {
  frame: number
  opacity: number
  scale: number
  /** Bottom centre in percent of the picture height, measured from the top. */
  y: number
}

/** Piecewise linear curves need only one ASS event per leg, regardless of the duration of the credits. */
export function textKeys(cue: PlayedCaption, fps: number, size: number, y: number): TextKey[] | undefined {
  const type = cue.animation?.type
  if (!type || type === 'highlight' || cue.frames < 3) return
  const last = cue.frames - 1
  const key = (frame: number, opacity = 1, scale = 1, bottom = y) => ({ frame, opacity, scale, y: bottom })
  if (type === 'credits') {
    const block = 1.2 * size * cue.text.trim().split(/\r\n?|\n/).length
    return [key(0, 1, 1, 100 + block), key(last, 1, 1, 0)]
  }
  const length = animationFrames(cue, fps)
  const rise = type === 'rise' ? size : 0
  const scale = type === 'pop' ? 0.72 : 1
  const keys = [key(0, 0, scale, y + rise)]
  if (type === 'pop' && length > 1) keys.push(key(Math.round(length * 0.65), 1, 1.08))
  keys.push(key(length))
  if (last - length > length) keys.push(key(last - length))
  keys.push(key(last, 0, scale, y - rise))
  return keys
}

export function textAt(keys: readonly TextKey[], frame: number) {
  const i = keys.findIndex((key) => key.frame >= frame)
  if (i < 0) return keys.at(-1)!
  const b = keys[i]!
  if (!i || b.frame === frame) return b
  const a = keys[i - 1]!
  const t = (frame - a.frame) / (b.frame - a.frame)
  return {
    frame,
    y: a.y + (b.y - a.y) * t,
    scale: a.scale + (b.scale - a.scale) * t,
    opacity: a.opacity + (b.opacity - a.opacity) * t,
  }
}
