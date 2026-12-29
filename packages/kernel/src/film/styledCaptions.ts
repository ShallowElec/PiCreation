/** One libass script for all styled subtitles and titles. No user text is ever part of the FFmpeg graph. */
import { textStyle } from '../shared/motion'
import { highlightWords, positionAt, textAt, textKeys } from '../shared/textAnimation'
import type { PlayedCaption, PlayedCut } from '../shared/timeline'
import type { CaptionFont } from './captionFont'
import { decimal, type Interval } from './composite'

const bgr = (rgb: string) => `${rgb.slice(5)}${rgb.slice(3, 5)}${rgb.slice(1, 3)}`
const colour = (rgb: string): string => `&H00${bgr(rgb)}`

/** The graph gives the subtitle filter one centisecond per frame. */
function time(frame: number): string {
  const pair = (n: number) => String(Math.floor(n) % 60).padStart(2, '0')
  return `${Math.floor(frame / 360_000)}:${pair(frame / 6_000)}:${pair(frame / 100)}.${String(frame % 100).padStart(2, '0')}`
}

function literal(text: string): string {
  return text
    .replaceAll('\0', '\uFFFD')
    .replace(/[\\{}]/g, (ch) => (ch === '\\' ? '\\\u2060' : `\\${ch}\u2060`))
    .replace(/\r\n?|\n/g, '\\N')
}

/** ASS switches are relative to this motion leg. Never trim fragments or parse the user's words as tags. */
function lettering(text: string, highlight: NonNullable<ReturnType<typeof highlightWords>>, from: number, to: number, color: string) {
  const accent = `\\1c&H${bgr(highlight.color)}&`
  const normal = `\\1c&H${bgr(color)}&`
  const change = (frame: number, tag: string) => {
    const ms = (frame - from) * 10
    return `\\t(${ms - 1},${ms},${tag})`
  }
  let result = ''
  let index = 0
  for (const word of highlight.spans) {
    if (word.start >= to) break
    if (word.start === word.end || word.end <= from) continue
    const enter = word.start <= from ? accent : change(word.start, accent)
    const exit = word.end < to ? change(word.end, normal) : ''
    result += literal(text.slice(index, word.from)) + `{${enter}${exit}}${literal(text.slice(word.from, word.to))}{${normal}}`
    index = word.to
  }
  return result + literal(text.slice(index))
}

type Pose = ReturnType<typeof textAt>
function motion(a: Pose, b: Pose) {
  const alpha = (opacity: number) =>
    `\\alpha&H${Math.round(255 * (1 - opacity))
      .toString(16)
      .padStart(2, '0')}&`
  const scale = (n: number) => `\\fscx${decimal(n * 100)}\\fscy${decimal(n * 100)}`
  const initial = (a.opacity === 1 ? '' : alpha(a.opacity)) + (a.scale === 1 ? '' : scale(a.scale))
  const target = (a.opacity === b.opacity ? '' : alpha(b.opacity)) + (a.scale === b.scale ? '' : scale(b.scale))
  return target ? `${initial}\\t(0,${(b.frame - a.frame) * 10},${target})` : initial
}

export function styledCaptions(cut: PlayedCut, lines: PlayedCaption[], font?: CaptionFont, range?: Interval): string {
  const { width, height } = cut
  const faces = { sans: font?.name ?? 'Arial', serif: 'Times New Roman', mono: 'Courier New' }
  const styles = new Map<string, number>()
  const events: string[] = []
  for (const caption of lines) {
    const base = caption.start - (range?.start ?? 0)
    const from = Math.max(0, -base)
    const to = Math.min(caption.frames, (range?.end ?? Infinity) - caption.start)
    if (from >= to) continue
    const style = textStyle(cut, caption)
    const size = (style.size * height * (font?.line ?? 1)) / 100
    const box = style.background !== 'none'
    const fields = [
      faces[style.font],
      decimal(size),
      colour(style.color),
      colour(style.color),
      colour(style.outline),
      box ? colour(style.background) : '&HFF000000',
      -1,
      0,
      0,
      0,
      100,
      100,
      0,
      0,
      box ? 4 : 1,
      decimal((style.stroke * height) / 1080),
      box ? decimal(size / 6) : 0,
      2,
      0,
      0,
      0,
      1,
    ].join(',')
    const id = styles.get(fields) ?? styles.size
    styles.set(fields, id)
    const bottom = Math.round((style.y * height) / 100)
    // libass stacks unpositioned simultaneous subtitles. A title or a moving line owns its exact anchor.
    const path = caption.positions?.length ? caption.positions : undefined
    const rolling = caption.animation?.type === 'credits' && caption.frames >= 3
    const moving = path || caption.animation?.type === 'rise' || caption.animation?.type === 'credits'
    const free =
      moving ||
      caption.lane ||
      caption.style?.x !== undefined ||
      caption.style?.y !== undefined ||
      style.x !== 50 ||
      cut.captionStyle?.y !== undefined
    const margin = free ? 0 : height - bottom
    const anchor = free && !path ? Math.max(bottom, size * caption.text.split(/\r\n?|\n/).length) : bottom
    const origin = (100 * anchor) / height
    const keys = textKeys(caption, cut.fps, style.size, origin)
    const highlight = highlightWords(caption)
    const plain = highlight ? '' : literal(caption.text.trim())
    const point = (frame: number, pose?: Pose) => {
      const tracked = path && positionAt(path, frame)
      const x = tracked ? tracked.x * width : (style.x * width) / 100
      // A rise adds to the tracked height; rolling credits own the entire vertical journey.
      const y = tracked && !rolling ? tracked.y * height : anchor
      return `${decimal(x)},${decimal(y + (((pose?.y ?? origin) - origin) * height) / 100)}`
    }
    const event = (start: number, end: number) => {
      const a = keys && textAt(keys, start)
      const b = keys && textAt(keys, end - 1)
      let tags = ''
      if (free) {
        const first = point(start, a)
        const last = point(end - 1, b)
        tags = first === last ? `\\pos(${first})` : `\\move(${first},${last},0,${(end - 1 - start) * 10})`
      }
      if (a && b) tags += motion(a, b)
      const prefix = `Dialogue: ${caption.lane ?? 0},${time(base + start)},${time(base + end)},s${id},,0,0,${margin},,`
      const text = highlight ? lettering(caption.text, highlight, start, end, style.color) : plain
      events.push(prefix + (tags ? `{${tags}}` : '') + text)
    }
    let start = from
    const breaks = keys && path ? [...keys, ...path].sort((a, b) => a.frame - b.frame) : (keys ?? path)
    if (breaks) {
      for (const key of breaks) {
        if (key.frame <= start || key.frame >= to - 1) continue
        event(start, key.frame)
        start = key.frame
      }
    }
    event(start, to)
  }
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    ...Array.from(styles, ([fields, id]) => `Style: s${id},${fields}`),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n')
}
