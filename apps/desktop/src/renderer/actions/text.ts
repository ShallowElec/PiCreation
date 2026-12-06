/** Texts on the canvas: descriptions written once, which pictures take at their 文本 port. */
import { nodeRect, PROMPT, readImage } from '@picreation/kernel/shared/image'
import { TEXT, TEXT_BOX, TEXT_OUT, type TextParams } from '@picreation/kernel/shared/text'
import type { Store } from '../store'
import { createdId, latestPrompt, send } from './commands'

/** The name a new text gets, after how many texts there are. */
const nextName = (store: Store) => `文本 ${Object.values(store.state.doc.nodes).filter((n) => n.type === TEXT).length + 1}`

/** Adds an empty text with its middle at `at`; its id, or null when it was refused. */
export async function createText(store: Store, at: { x: number; y: number }): Promise<string | null> {
  const params: TextParams = { name: nextName(store), text: '' }
  const position = { x: at.x - TEXT_BOX.w / 2, y: at.y - TEXT_BOX.h / 2 }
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
  const params: TextParams = { name: nextName(store), text: latestPrompt(store, id) }
  const position = { x: r.x - TEXT_BOX.w - 120, y: r.y + r.h / 2 - TEXT_BOX.h / 2 }
  const outcome = await send('canvas.paste', {
    nodes: [{ key: 'text', type: TEXT, position, params }],
    edges: [{ from: 'text', to: id, port: PROMPT, fromPort: TEXT_OUT }],
  })
  return outcome.ok ? ((outcome.result as { ids: string[] }).ids[0] ?? null) : null
}

export const setText = (id: string, text: string) => send('node.setParams', { id, params: { text } })
