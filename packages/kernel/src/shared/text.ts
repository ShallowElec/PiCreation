/**
 * Text nodes: a description written once on the canvas and given to any number of pictures by a line into each one's
 * 文本 port, so changing it changes what all of them are drawn from. The text node itself makes nothing.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { z } from 'zod'

export const TEXT = 'text'
/** The port a text leaves by. */
export const TEXT_OUT = 'text'

export const textParamsSchema = z.object({ name: z.string(), text: z.string() })
export type TextParams = z.infer<typeof textParamsSchema>

/**
 * A text card's words in world px, as canvas2d.css draws them (`.card2d-words`): 14 px type on 20 px lines, and 12 px
 * of card padding round 6 px above and below and 8 px either side of the words, which leaves them 280 px, whether they
 * show as plain text or as the field the card is written in. The card is as wide as a new picture.
 */
export const TEXT_WORDS = { width: 320, line: 20, inset: 2 * 12 + 2 * 6 }
/** Fewest and most lines a text's card holds: an empty one still reads as a place to write, a long one scrolls. */
const LINES = { min: 2, max: 12 }
/** The ems a line of words holds: the 280 px are 20 ems of the 14 px type. */
const LINE_EMS = 20
/** Characters drawn a full em wide: CJK, kana, hangul, full-width forms and emoji. A line may break between any two. */
const WIDE_CHARS = String.raw`\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}`
const WIDE = new RegExp(`[${WIDE_CHARS}]`, 'u')
/** A line's pieces: runs of spaces, each wide character on its own, and the words between them, cut after a / or -. */
const PIECES = new RegExp(` +|[${WIDE_CHARS}]|[^ ${WIDE_CHARS}/-]*[/-]+|[^ ${WIDE_CHARS}/-]+`, 'gu')
/**
 * Other characters in ems, at the widest that the fonts #root names or falls back to draw them (Inter, Noto Sans CJK SC,
 * Segoe UI, Noto Sans and Liberation Sans, measured in Chrome). Any other, capitals and accented letters among them, 0.8.
 */
const EMS: readonly (readonly [RegExp, number])[] = [
  [/[@%mwMW]/, 1.05],
  [/[ .,:;!'()[\]ijlI]/, 0.37],
  [/["\-{}/\\frt]/, 0.5],
  [/[a-z0-9_?*|`]/, 0.65],
]
const ems = (ch: string) => (WIDE.test(ch) ? 1 : (EMS.find(([chars]) => chars.test(ch))?.[1] ?? 0.8))

/**
 * The lines `text` takes on its card, estimated: the kernel places texts too and has no page to measure them on. It
 * wraps as the card does (`pre-wrap`, `overflow-wrap: anywhere`), a piece that does not fit what is left of a line
 * starting the next, and takes each character at its widest, so it errs tall and words under the cap never scroll.
 */
function lines(text: string): number {
  let count = 0
  for (const line of text.split('\n')) {
    count += 1
    let x = 0
    for (const piece of line.match(PIECES) ?? []) {
      const w = [...piece].reduce((sum, ch) => sum + ems(ch), 0)
      // Spaces hang past the line's end rather than wrap.
      if (piece.startsWith(' ') || x + w <= LINE_EMS) {
        x += w
        continue
      }
      if (x > 0) {
        count += 1
        x = 0
      }
      // Only a word longer than a whole line breaks inside, wherever it reaches the edge.
      for (const ch of piece) {
        if (x + ems(ch) > LINE_EMS) {
          count += 1
          x = 0
        }
        x += ems(ch)
      }
    }
  }
  return Math.min(LINES.max, Math.max(LINES.min, count))
}

/**
 * A text node's box in world units, at its top-left: as wide as a new picture and as tall as its words, from 2 lines to
 * 12. It is worked out from the words wherever it is needed and never stored, so writing in a text adds no undo step.
 */
export const textBox = (text: string) => ({ w: TEXT_WORDS.width, h: TEXT_WORDS.inset + lines(text) * TEXT_WORDS.line })

/**
 * The box a text's card may grow to as it is written, its 12 lines. Growing pushes no card (the person's layout stays as
 * they left it), so new texts are placed, and tidying lays texts out, with this room kept free below their words.
 */
export const TEXT_ROOM = { w: TEXT_WORDS.width, h: TEXT_WORDS.inset + LINES.max * TEXT_WORDS.line }

export function readText(node: NodeRecord | undefined): TextParams | null {
  if (!node || node.type !== TEXT) return null
  const parsed = textParamsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

/** The name a new text gets, after how many texts there are, the same whether the person or an agent adds it. */
export const nextTextName = (doc: ProjectDocument) => `文本 ${Object.values(doc.nodes).filter((n) => n.type === TEXT).length + 1}`
