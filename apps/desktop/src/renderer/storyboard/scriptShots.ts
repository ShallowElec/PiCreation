import { readShots, type Shot } from '@picreation/kernel/shared/shotTable'
import { newShot, type StoryDraft, type StoryShot } from './draft'
import { findSourceRange } from './shotPresentation'

type Range = NonNullable<StoryShot['anchor']>
type Parsed = ReturnType<typeof readShots>
interface Line extends Range {
  text: string
  /** A quote spanning several lines has one thumbnail, but covers every line it touches. */
  starts: number[]
  covers: number[]
}

function linesOf(script: string): Line[] {
  let start = 0
  return script.split('\n').map((text) => {
    const line = { text, start, end: start + text.length, starts: [], covers: [] }
    start = line.end + 1
    return line
  })
}

/** A whole paragraph takes precedence over the same words inside a different one. */
function wholeLines(lines: Line[], table?: Parsed) {
  const byText = new Map<string, Range[]>()
  const add = (text: string, range: Range) => {
    const same = byText.get(text)
    if (same) same.push(range)
    else byText.set(text, [range])
  }
  if (table?.sourceCells) {
    for (const [index, cell] of table.sourceCells.entries()) if (cell) add(table.shots[index]!.source, cell)
  } else {
    for (const line of lines) {
      const text = line.text.trim()
      if (!text) continue
      const start = line.start + line.text.indexOf(text)
      add(text, { start, end: start + text.length })
    }
  }
  return byText
}

function proposed({ shots, sourceCells }: Parsed, whole: Map<string, Range[]>) {
  if (sourceCells) return shots.map((fields, i) => ({ fields, anchor: sourceCells[i] ?? null }))
  const seen = new Map<string, number>()
  const heading = /^第[一二三四五六七八九十百零〇\d]+场(?:\s+[^。！？：:!?]+)?$/u
  const hasAction = shots.some(({ source }) => !heading.test(source))
  return shots.flatMap((fields) => {
    const { source } = fields
    if (hasAction && heading.test(source)) return []
    const at = seen.get(source) ?? 0
    seen.set(source, at + 1)
    // Auto numbers follow the shot as gaps before it are filled; keep numbers supplied in a table.
    return [{ fields: { ...fields, number: '' }, anchor: whole.get(source)?.[at] ?? null }]
  })
}

function create({ fields, anchor }: { fields: Shot; anchor: Range | null }): StoryShot {
  const shot = newShot(fields)
  return anchor ? { ...shot, anchor } : shot
}

/** Only the script path gets anchors. A separately imported table need not be part of its script at all. */
export function scriptShots(script: string, parsed: Parsed): StoryShot[] {
  return proposed(parsed, parsed.sourceCells ? new Map() : wholeLines(linesOf(script))).map(create)
}

/** A number is a fallback identity only when it names one shot on each side. Separate tables often restart at 1. */
function uniqueNumbers(shots: Shot[]) {
  const numbers = new Map<string, number>()
  for (const [index, shot] of shots.entries()) {
    const number = shot.number.trim()
    if (number) numbers.set(number, numbers.has(number) ? -1 : index)
  }
  return numbers
}

function pairedCells({ shots, sourceCells }: Parsed, existing: StoryShot[]) {
  const pairs = new Map<string, Range | null>()
  if (!sourceCells) return pairs
  const saved = uniqueNumbers(existing)
  for (const [number, index] of uniqueNumbers(shots)) {
    if (index >= 0 && (saved.get(number) ?? -1) >= 0) pairs.set(number, sourceCells[index] ?? null)
  }
  return pairs
}

/** Earlier line splits saved only the words. Where they repeat, take the next occurrence in reading order. */
function shotRanges(
  { script, shots }: Pick<StoryDraft, 'script' | 'shots'>,
  whole: Map<string, Range[]>,
  numbered: Map<string, Range | null>,
) {
  // Reserve every exact assignment before any unbound shot takes a repeated occurrence, regardless of board order.
  const reserved = new Set<number>()
  const exact = (range: Range | null | undefined, source: string) =>
    range && script.slice(range.start, range.end) === source ? range : null
  const ranges = shots.map(({ source, anchor, number }) => {
    if (!source) return null
    const match = exact(anchor, source) ?? exact(numbered.get(number.trim()), source)
    if (match) reserved.add(match.start)
    return match
  })
  const after = new Map<string, number>()
  for (const [index, shot] of shots.entries()) {
    const { source } = shot
    if (ranges[index] || !source) continue
    let from = after.get(source) ?? 0
    const lines = whole.get(source)
    if (lines) {
      while (from < lines.length && reserved.has(lines[from]!.start)) from++
      after.set(source, from + 1)
      ranges[index] = lines[from] ?? lines[0]!
    } else if (shot.anchor) ranges[index] = findSourceRange(script, shot)
    else {
      const start = script.indexOf(source, from)
      if (start < 0) ranges[index] = findSourceRange(script, shot)
      else {
        const end = start + source.length
        after.set(source, end)
        ranges[index] = { start, end }
      }
    }
  }
  return ranges
}

export interface ScriptAdditions {
  added: StoryShot[]
  /** The very same positions used to show the pictures, keyed by id so a reorder cannot swap them. */
  starts: ReadonlyMap<string, number>
}

/** Fill gaps before the next quoted shot without reordering any of the person's shots or changing their ids. */
export function addScriptShots(story: StoryDraft, { added, starts }: ScriptAdditions): StoryDraft {
  const shots: StoryShot[] = []
  let next = 0
  for (const shot of story.shots) {
    const start = starts.get(shot.id)
    if (start !== undefined) {
      while ((added[next]?.anchor?.start ?? Infinity) < start) shots.push(added[next++]!)
    }
    shots.push(shot)
  }
  while (next < added.length) shots.push(added[next++]!)

  // A position can now fall on a number deliberately kept on a different shot. Give only those collisions a free label.
  const used = new Set(shots.map((shot) => shot.number.trim()).filter(Boolean))
  const conflicts: number[] = []
  for (const [index, shot] of shots.entries()) {
    if (shot.number.trim()) continue
    const position = String(index + 1)
    if (used.has(position)) conflicts.push(index)
    else used.add(position)
  }
  let free = 1
  for (const index of conflicts) {
    while (used.has(String(free))) free++
    shots[index] = { ...shots[index]!, number: String(free++) }
  }
  return { ...story, shots }
}

function lineAt(lines: Line[], offset: number): number {
  let lo = 0
  let hi = lines.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid]!.end < offset) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** The same coverage drives the pictures, the jump through gaps and the non-destructive split. */
export function scriptLayout({ script, shots }: Pick<StoryDraft, 'script' | 'shots'>) {
  const lines = linesOf(script)
  const loose: number[] = []
  let parsed: Parsed = { shots: [], leftOut: [] }
  let invalid = false
  if (script.trim()) {
    try {
      parsed = readShots(script, 'script')
    } catch {
      // An unfinished table has no reliable gaps. The split action reports the parser's full error on request.
      invalid = true
    }
  }
  const whole = wholeLines(lines, parsed)
  const numbered = pairedCells(parsed, shots)
  const ranges = shotRanges({ script, shots }, whole, numbered)
  ranges.forEach((range, index) => {
    if (!range) {
      loose.push(index)
      return
    }
    let first = true
    for (let i = lineAt(lines, range.start); i < lines.length && lines[i]!.start < range.end; i++) {
      const line = lines[i]!
      if (line.end <= range.start) continue
      if (first) line.starts.push(index)
      first = false
      line.covers.push(index)
    }
  })
  const at = (offset: number) => lines[lineAt(lines, offset)]!
  const overlapping = (anchor: Range) =>
    at(anchor.start).covers.some((index) => {
      const range = ranges[index]!
      return range.start < anchor.end && anchor.start < range.end
    })
  const legacy = parsed.sourceCells && shots.filter((shot) => !shot.source && !numbered.has(shot.number.trim()))
  const missing = proposed(parsed, whole).filter(({ anchor, fields }) => {
    if (!legacy) return anchor && !at(anchor.start).covers.length
    // A horizontal table shares one line across many shots. Coverage is of the cell, not of the whole line.
    if ((anchor && overlapping(anchor)) || numbered.has(fields.number)) return false
    // A legacy split without a saved excerpt can account for at most one otherwise unclaimed row.
    const match = legacy.findIndex((shot) => shot.number === fields.number && shot.action === fields.action && shot.sound === fields.sound)
    if (match < 0) return true
    legacy.splice(match, 1)
    return false
  })
  const gaps = missing.flatMap(({ anchor }) => anchor ?? [])
  return {
    lines,
    at,
    ranges,
    loose,
    gaps,
    invalid,
    complete: !invalid && !missing.length,
    additions: (): ScriptAdditions => {
      const starts = new Map<string, number>()
      shots.forEach((shot, index) => {
        const range = ranges[index] ?? numbered.get(shot.number.trim())
        if (range) starts.set(shot.id, range.start)
      })
      return { added: missing.map(create), starts }
    },
  }
}
