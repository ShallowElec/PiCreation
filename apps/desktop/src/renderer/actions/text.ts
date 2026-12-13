/** Texts on the canvas: descriptions written once, which pictures take at their 文本 port. */
import { cardRects, nodeRect, PROMPT, readImage } from '@picreation/kernel/shared/image'
import { nextTextName, readText, TEXT, TEXT_ROOM, textBox, TEXT_OUT, type TextParams } from '@picreation/kernel/shared/text'
import type { Rect } from '../canvas/camera'
import { clearSpot, seenIn } from '../canvas/geometry'
import type { Store } from '../store'
import { bringIntoSight, createdId, latestPrompt, send } from './commands'

/**
 * Adds an empty text with its middle at `at`, or the nearest place there where the room its words may grow into
 * (`TEXT_ROOM`) is clear of the cards on the canvas, inside world box `view` when there is room there. One that has to
 * go where `view` does not reach is brought into sight before this returns, so its field takes the keys in view. Its
 * id, or null when it was refused.
 */
export async function createText(store: Store, at: { x: number; y: number }, view?: Rect): Promise<string | null> {
  const params: TextParams = { name: nextTextName(store.state.doc), text: '' }
  const box = textBox(params.text)
  // The room hangs below the card, so its middle is that far below the card's for the card to be centred on `at`.
  const middle = clearSpot({ x: at.x, y: at.y + (TEXT_ROOM.h - box.h) / 2 }, TEXT_ROOM, cardRects(store.state.doc), view)
  const position = { x: middle.x - box.w / 2, y: middle.y - TEXT_ROOM.h / 2 }
  const id = createdId(await send('node.create', { type: TEXT, position, params }))
  if (id && view && !seenIn({ ...position, ...TEXT_ROOM }, view)) await bringIntoSight(store, [id])
  return id
}

/**
 * Puts picture `id`'s description in a new text left of it, which then gives the picture its description, as one undo
 * step: the way to share a description written on a picture with others. The new text's id, or null.
 */
export async function textFor(store: Store, id: string): Promise<string | null> {
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return null
  const r = nodeRect(node, p)
  const params: TextParams = { name: nextTextName(store.state.doc), text: latestPrompt(store, id) }
  const box = textBox(params.text)
  const position = { x: r.x - box.w - 120, y: r.y + r.h / 2 - box.h / 2 }
  const outcome = await send('canvas.paste', {
    nodes: [{ key: 'text', type: TEXT, position, params }],
    edges: [{ from: 'text', to: id, port: PROMPT, fromPort: TEXT_OUT }],
  })
  return outcome.ok ? ((outcome.result as { ids: string[] }).ids[0] ?? null) : null
}

/** The words each text was last sent with, until the page's copy of the document shows them, as `sentPrompts` keeps. */
const sentTexts = new Map<string, string>()

/** Text `id`'s words as last written: a run that takes them, asked for as its field is left, reads them from here. */
export const latestText = (store: Store, id: string): string => sentTexts.get(id) ?? readText(store.state.doc.nodes[id])?.text ?? ''

export async function setText(store: Store, id: string, text: string): Promise<void> {
  sentTexts.set(id, text)
  await send('node.setParams', { id, params: { text } })
  void store.caughtUp().then(() => {
    if (sentTexts.get(id) === text) sentTexts.delete(id)
  })
}
