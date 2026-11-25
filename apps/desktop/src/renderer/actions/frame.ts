/** Frames that group pictures on the canvas. */
import { FRAME, type FrameParams } from '@picreation/kernel/shared/frame'
import { bounds } from '../canvas/geometry'
import type { Store } from '../store'
import { createdId, send } from './commands'

/** Puts the given pictures in a new frame around them, named after how many frames there are. */
export async function group(store: Store, rects: { x: number; y: number; w: number; h: number }[]): Promise<string | null> {
  const box = bounds(rects)
  if (!box) return null
  const pad = 40
  const count = Object.values(store.state.doc.nodes).filter((n) => n.type === FRAME).length
  const params: FrameParams = { name: `分组 ${count + 1}`, w: box.w + pad * 2, h: box.h + pad * 2, collapsed: false }
  return createdId(await send('node.create', { type: FRAME, position: { x: box.x - pad, y: box.y - pad }, params }))
}

export const setFrame = (id: string, params: Partial<FrameParams>) => send('node.setParams', { id, params })
