/** Frames that group pictures on the canvas. */
import { FRAME, frameAround, type Box, type FrameParams } from '@picreation/kernel/shared/frame'
import { frameAroundCards } from '@picreation/kernel/shared/tidy'
import type { Store } from '../store'
import { createdId, send } from './commands'

/** A new frame's name, after how many frames there are. */
const nextName = (store: Store) => `画框 ${Object.values(store.state.doc.nodes).filter((n) => n.type === FRAME).length + 1}`

const create = async (frame: ReturnType<typeof frameAround>) => frame && createdId(await send('node.create', { type: FRAME, ...frame }))

/** Puts the cards of nodes `ids` in a new frame around them. */
export const group = (store: Store, ids: Iterable<string>): Promise<string | null> =>
  create(
    frameAroundCards(
      [...ids].flatMap((id) => store.state.doc.nodes[id] ?? []),
      nextName(store),
    ),
  )

/** Puts a new frame, with nothing in it, around world box `box`. */
export const frameOver = (store: Store, box: Box): Promise<string | null> => create(frameAround([box], nextName(store)))

export const setFrame = (id: string, params: Partial<FrameParams>) => send('node.setParams', { id, params })
