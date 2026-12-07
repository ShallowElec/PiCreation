/** Texts on the canvas: descriptions written once, which pictures take at their 文本 port. */
import { cardRects, nodeRect, PROMPT, readImage } from '@picreation/kernel/shared/image'
import { nextTextName, TEXT, TEXT_BOX, TEXT_OUT, type TextParams } from '@picreation/kernel/shared/text'
import { clearSpot } from '../canvas/geometry'
import type { Store } from '../store'
import { createdId, latestPrompt, send } from './commands'

/** Adds an empty text with its middle at `at`, or the nearest place there clear of the cards on the canvas; its id, or null when it was refused. */
export async function createText(store: Store, at: { x: number; y: number }): Promise<string | null> {
  const params: TextParams = { name: nextTextName(store.state.doc), text: '' }
  const middle = clearSpot(at, TEXT_BOX, cardRects(store.state.doc))
  const position = { x: middle.x - TEXT_BOX.w / 2, y: middle.y - TEXT_BOX.h / 2 }
  return createdId(await send('node.create', { type: TEXT, position, params }))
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
  const position = { x: r.x - TEXT_BOX.w - 120, y: r.y + r.h / 2 - TEXT_BOX.h / 2 }
  const outcome = await send('canvas.paste', {
    nodes: [{ key: 'text', type: TEXT, position, params }],
    edges: [{ from: 'text', to: id, port: PROMPT, fromPort: TEXT_OUT }],
  })
  return outcome.ok ? ((outcome.result as { ids: string[] }).ids[0] ?? null) : null
}

export const setText = (id: string, text: string) => send('node.setParams', { id, params: { text } })
