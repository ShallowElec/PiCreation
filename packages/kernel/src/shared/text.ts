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
/**
 * Width units a line of words holds before it wraps, a CJK or full-width character taking 2 and any other 1. A CJK
 * character is the type's 14 px, so 20 of them fill the 280 px; 38 leaves room for a wider Latin word wrapping early.
 */
const LINE_UNITS = 38
/** Characters drawn a full em wide: CJK, kana, hangul, full-width forms and emoji. */
const WIDE =
  /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u

/** The lines `text` takes on its card, estimated: the kernel places texts too and has no page to measure them on. */
function lines(text: string): number {
  let count = 0
  for (const line of text.split('\n')) {
    let units = 0
    for (const ch of line) units += WIDE.test(ch) ? 2 : 1
    // Rounded up, so words that fit under the cap never scroll.
    count += Math.max(1, Math.ceil(units / LINE_UNITS))
  }
  return Math.min(LINES.max, Math.max(LINES.min, count))
}

/**
 * A text node's box in world units, at its top-left: as wide as a new picture and as tall as its words, from 2 lines to
 * 12. It is worked out from the words wherever it is needed and never stored, so writing in a text adds no undo step.
 */
export const textBox = (text: string) => ({ w: TEXT_WORDS.width, h: TEXT_WORDS.inset + lines(text) * TEXT_WORDS.line })

export function readText(node: NodeRecord | undefined): TextParams | null {
  if (!node || node.type !== TEXT) return null
  const parsed = textParamsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

/** The name a new text gets, after how many texts there are, the same whether the person or an agent adds it. */
export const nextTextName = (doc: ProjectDocument) => `文本 ${Object.values(doc.nodes).filter((n) => n.type === TEXT).length + 1}`
