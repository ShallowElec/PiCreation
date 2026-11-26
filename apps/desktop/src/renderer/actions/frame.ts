/** Frames that group pictures on the canvas. */
import { FRAME, frameAround, type FrameParams } from '@picreation/kernel/shared/frame'
import type { Store } from '../store'
import { createdId, send } from './commands'

/** Puts the given pictures in a new frame around them, named after how many frames there are. */
export async function group(store: Store, rects: { x: number; y: number; w: number; h: number }[]): Promise<string | null> {
  const count = Object.values(store.state.doc.nodes).filter((n) => n.type === FRAME).length
  const frame = frameAround(rects, `分组 ${count + 1}`)
  return frame && createdId(await send('node.create', { type: FRAME, ...frame }))
}

export const setFrame = (id: string, params: Partial<FrameParams>) => send('node.setParams', { id, params })
