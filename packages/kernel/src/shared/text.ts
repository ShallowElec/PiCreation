/**
 * Text nodes, which people know as 提示词片段 (prompt snippets): words written once on the canvas and given to any number
 * of pictures by a line into each one's 文本 port, where they join the picture's own prompt, so changing them changes
 * what all of those pictures are drawn from. The text node itself makes nothing. A note (便签) holds words the same way
 * for the people on the canvas, and feeds nothing.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { z } from 'zod'

export const TEXT = 'text'
/** The port a text leaves by. */
export const TEXT_OUT = 'text'
/** A note: words for the people working on the canvas, with no port, so never part of what a picture is made from. */
export const NOTE = 'note'

export const textParamsSchema = z.object({ name: z.string(), text: z.string() })
export type TextParams = z.infer<typeof textParamsSchema>

/**
 * How a text joins the prompt of a picture it feeds: its words before the picture's own, after them, or in their place.
 * Each line chooses, so one text can feed several pictures in different ways.
 */
export const TEXT_MODES = ['before', 'after', 'replace'] as const
export type TextMode = (typeof TEXT_MODES)[number]
/** The way a line drawn now joins: the text adds to the picture's subject rather than taking its place. */
export const NEW_TEXT_MODE: TextMode = 'after'
/** Where a text's words name it, the picture's own prompt goes, and neither comes before or after the other. */
export const OWN_PROMPT = '{prompt}'

/** Separators a part may end or start with, which a join puts its own in place of. */
const EDGE_SEPARATORS = { end: /[\s,，、;；]+$/u, start: /^[\s,，、;；]+/u }
/** The end of a clause or a sentence, after which a join needs no comma. */
const CLAUSE_END = /[。．.!！?？]$/u
const HAN = /\p{Script=Han}/u

/**
 * `first` and then `second`, as one prompt: separated by 「，」 when both are Chinese and by `, ` otherwise, the commas
 * and spaces either brought to the join dropped, so the join never doubles one. After a full stop it adds only what
 * the language puts between sentences. A part with no words leaves the other as it is.
 */
function joinPrompts(first: string, second: string): string {
  const a = first.replace(EDGE_SEPARATORS.end, '').trim()
  const b = second.replace(EDGE_SEPARATORS.start, '').trim()
  if (!a || !b) return a || b
  const chinese = HAN.test(a) && HAN.test(b)
  if (CLAUSE_END.test(a)) return chinese ? a + b : `${a} ${b}`
  return a + (chinese ? '，' : ', ') + b
}

/**
 * The prompt of a picture whose own prompt is `own` and that text words `text` feed by `mode`, as the picture stores it.
 * Where the text names `OWN_PROMPT`, the picture's own prompt goes there instead of before, after or out of it. With no
 * mode, a line drawn before lines chose, the text's words stand as they are, `OWN_PROMPT` too, as every line took them
 * then: a picture made from them stays as it was.
 */
export function composePrompt(own: string, text: string, mode: TextMode | undefined): string {
  if (mode === undefined) return text
  // Put in by a function, which reads `$&` or `$$` in the picture's own prompt as written, not as a replacement pattern.
  if (text.includes(OWN_PROMPT)) return text.replaceAll(OWN_PROMPT, () => own.trim()).trim()
  if (mode === 'replace') return text
  return mode === 'before' ? joinPrompts(text, own) : joinPrompts(own, text)
}

/** Whether text words `text` that feed a picture by `mode` (`composePrompt`) leave out its own prompt, so it is not written there. */
export const replacesOwn = (text: string, mode: TextMode | undefined): boolean =>
  mode === undefined || (mode === 'replace' && !text.includes(OWN_PROMPT))

let segmenter: Intl.Segmenter | undefined

/** A variant keeps the snippet unless its prompt already contains all the snippet's words, not just substrings like ink in pink. */
export function repeats(prompt: string, text: string): boolean {
  const words = (s: string) => s.replace(/[\s,，、;；]+/gu, ' ').trim()
  const parts = words(text).split(OWN_PROMPT)
  const value = words(prompt)
  let segments: Intl.Segments | undefined
  // joinPrompts can join clauses without a space. Treat dots as stops, not decimal points, for segmentation
  // only: keep the same offsets and still compare the literal punctuation in the original words.
  const skip = (at: number) => {
    if (at === 0 || at === value.length) return 0
    segments ??= (segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })).segment(value.replace(/[.．]/gu, '。'))
    const { index, segment } = segments.containing(at)!
    return index === at ? 0 : index + segment.length - at
  }
  let hasWords = false
  for (const [i, raw] of parts.entries()) {
    const part = raw.trim()
    if (!part) continue
    hasWords = true
    // A template can put the subject directly against its words, as in 一幅{prompt}的水彩画.
    const left = i === 0 || raw.startsWith(' ')
    const right = i === parts.length - 1 || raw.endsWith(' ')
    let at = value.indexOf(part)
    while (at !== -1) {
      const advance = (left && skip(at)) || (right && skip(at + part.length))
      if (!advance) break
      at = value.indexOf(part, at + advance)
    }
    if (at === -1) return false
  }
  return hasWords
}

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

/** Whether `node` is a text or a note: words drawn as a card, which grows with them. */
export const holdsWords = (node: NodeRecord): boolean => node.type === TEXT || node.type === NOTE

/** The name and words of a text or a note, which hold the same; null for any other node, or one whose params are damaged. */
export function readWords(node: NodeRecord | undefined): TextParams | null {
  if (!node || !holdsWords(node)) return null
  const parsed = textParamsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

export const readText = (node: NodeRecord | undefined): TextParams | null => (node?.type === TEXT ? readWords(node) : null)

export const readNote = (node: NodeRecord | undefined): TextParams | null => (node?.type === NOTE ? readWords(node) : null)

/** The name a new node of `type` gets: `word` and how many there are with it, the same whether the person or an agent adds it. */
const nextName = (doc: ProjectDocument, type: string, word: string) =>
  `${word} ${Object.values(doc.nodes).filter((n) => n.type === type).length + 1}`

export const nextTextName = (doc: ProjectDocument) => nextName(doc, TEXT, '提示词片段')

export const nextNoteName = (doc: ProjectDocument) => nextName(doc, NOTE, '便签')
