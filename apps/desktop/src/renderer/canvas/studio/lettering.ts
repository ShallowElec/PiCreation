import type { Result } from '@picreation/kernel/shared/image'
import { letteringOf } from '@picreation/kernel/shared/regions'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioData } from '@picreation/plugin-api'
import type { EditorProps } from './fields'

export type Edit = EditorProps<'retype'>['spec']['edits'][number]
export type Box = Edit['box']
type Line = NonNullable<StudioData['lines']>[number]
export const editLimit = 12
export const textLimit = 120
export const expectedLimit = 4096

/** A visible design is a possible reference, never a detection. Don't borrow a different card's current prompt. */
export function lettering(result: Result | undefined, source: StudioMedia) {
  const recipe = result?.made?.recipe
  const same = result?.asset === source.asset
  const operation = recipe?.creation?.studio
  const prior = operation?.spec
  const proof = prior?.kind === 'ocr' && (same || operation?.media[0]?.asset === source.asset)
  const lines = same || proof ? result?.studioData?.lines : undefined
  const layout = same && recipe && !operation ? letteringOf(recipe) : []
  const prompt = same && !operation ? (recipe?.prompt.trim() ?? '') : ''
  const quotes: string[] = []
  for (const [quote] of prompt.matchAll(/“[^”]+”|「[^」]+」|『[^』]+』|"[^"]+"/gu)) {
    const text = quote.slice(1, -1).trim()
    if (text) quotes.push(text)
  }
  const quoted = quotes.join('\n')
  const designed = layout.map((item) => item.text).join('\n')
  const expected = proof ? prior.expected : designed || quoted
  return { lines, layout, prompt, quoted, designed, expected }
}

export function sourceExpected(result: Result | undefined, source: StudioMedia): string | undefined {
  const { expected } = lettering(result, source)
  return expected && expected.length <= expectedLimit && !expected.includes('\0') ? expected : undefined
}

export function replacement({ box, text }: Edit): Edit {
  const clean = text.trim()
  return { box, text: clean.length <= textLimit && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(clean) ? clean : '' }
}

const normalized = (s: string) => s.trim().normalize('NFC')
const compare = (line: Line | undefined, wanted: string | undefined) => {
  if (!line) return '未识别'
  if (wanted && normalized(line.text) !== normalized(wanted)) return '文字不符'
  if (line.score < 0.6) return '置信度低'
}

/** Same ordering and comparison as the local OCR. Never collapse internal spaces, case or punctuation. */
export function compareLines(lines: Line[], expected?: string) {
  const wants =
    expected
      ?.split('\n')
      .map((s) => s.trim())
      .filter(Boolean) ?? []
  return Array.from({ length: Math.max(lines.length, wants.length) }, (_, i) => {
    const wanted = wants[i]
    const line = lines[i]
    const issue = wants.length && !wanted ? '多识别' : compare(line, wanted)
    return { wanted, line, issue }
  })
}

/** A detection can verify at most one edit: highest intersection over union, ties in edit order. */
export function checkEdits(edits: Edit[], lines: Line[]) {
  const groups = edits.map((): Line[] => [])
  for (const line of lines) {
    const [l, t, r, b] = line.box
    let best = -1
    let score = 0
    edits.forEach(({ box: [x, y, right, bottom] }, i) => {
      const area = Math.max(0, Math.min(r, right) - Math.max(l, x)) * Math.max(0, Math.min(b, bottom) - Math.max(t, y))
      const iou = area / ((r - l) * (b - t) + (right - x) * (bottom - y) - area)
      if (iou >= 0.3 && iou > score) {
        score = iou
        best = i
      }
    })
    if (best !== -1) groups[best]!.push(line)
  }
  return edits.map(({ text }, i) => {
    const found = groups[i]!
    return { text, found, issue: found.length > 1 ? '识别到多行' : compare(found[0], text) }
  })
}
