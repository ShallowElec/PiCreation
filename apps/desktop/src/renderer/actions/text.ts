/**
 * Texts on the canvas, which people know as 提示词片段: words written once, which pictures add to their prompt at their
 * 文本 port. And notes, words people leave for each other, which feed nothing.
 */
import { cardRects, nodeRect, PROMPT, readImage, replacedLine } from '@picreation/kernel/shared/image'
import {
  NEW_TEXT_MODE,
  nextNoteName,
  nextTextName,
  NOTE,
  readWords,
  TEXT,
  TEXT_ROOM,
  textBox,
  TEXT_OUT,
  type TextParams,
} from '@picreation/kernel/shared/text'
import type { Rect } from '../canvas/camera'
import { clearSpot, seenIn } from '../canvas/geometry'
import type { Store } from '../store'
import { bringIntoSight, createdId, send } from './commands'

/**
 * Adds an empty text with its middle at `at`, or the nearest place there where the room its words may grow into
 * (`TEXT_ROOM`) is clear of the cards on the canvas, inside world box `view` when there is room there. One that has to
 * go where `view` does not reach is brought into sight before this returns, so its field takes the keys in view. Its
 * id, or null when it was refused.
 */
export const createText = (store: Store, at: { x: number; y: number }, view?: Rect) =>
  createWords(store, TEXT, nextTextName(store.state.doc), at, view)

/** Adds an empty note where `createText` would add a text. */
export const createNote = (store: Store, at: { x: number; y: number }, view?: Rect) =>
  createWords(store, NOTE, nextNoteName(store.state.doc), at, view)

async function createWords(store: Store, type: string, name: string, at: { x: number; y: number }, view?: Rect): Promise<string | null> {
  const params: TextParams = { name, text: '' }
  const box = textBox(params.text)
  // The room hangs below the card, so its middle is that far below the card's for the card to be centred on `at`.
  const middle = clearSpot({ x: at.x, y: at.y + (TEXT_ROOM.h - box.h) / 2 }, TEXT_ROOM, cardRects(store.state.doc), view)
  const position = { x: middle.x - box.w / 2, y: middle.y - TEXT_ROOM.h / 2 }
  const id = createdId(await send('node.create', { type, position, params }))
  if (id && view && !seenIn({ ...position, ...TEXT_ROOM }, view)) await bringIntoSight(store, [id])
  return id
}

/**
 * Adds an empty text left of picture `id` whose words go after the picture's own prompt, in place of the text there if
 * there is one, as one undo step: the words to write once and add to other pictures too. The new text's id, or null.
 */
export async function textFor(store: Store, id: string): Promise<string | null> {
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return null
  const r = nodeRect(node, p)
  const params: TextParams = { name: nextTextName(store.state.doc), text: '' }
  const box = textBox(params.text)
  const position = { x: r.x - box.w - 120, y: r.y + r.h / 2 - box.h / 2 }
  const replace = replacedLine(store.state.doc, id, PROMPT)?.id
  const outcome = await send('canvas.paste', {
    nodes: [{ key: 'text', type: TEXT, position, params }],
    edges: [{ from: 'text', to: id, port: PROMPT, fromPort: TEXT_OUT, mode: NEW_TEXT_MODE, ...(replace && { replace }) }],
  })
  return outcome.ok ? ((outcome.result as { ids: string[] }).ids[0] ?? null) : null
}

/** The words each text was last sent with, until the page's copy of the document shows them, as `sentPrompts` keeps. */
const sentTexts = new Map<string, string>()

/** Text `id`'s words as last written: a run that takes them, asked for as its field is left, reads them from here. */
export const latestText = (store: Store, id: string): string => sentTexts.get(id) ?? readWords(store.state.doc.nodes[id])?.text ?? ''

export async function setText(store: Store, id: string, text: string): Promise<void> {
  sentTexts.set(id, text)
  await send('node.setParams', { id, params: { text } })
  void store.caughtUp().then(() => {
    if (sentTexts.get(id) === text) sentTexts.delete(id)
  })
}
