/** Frames that group pictures on the canvas. */
import { FRAME, frameAround, readFrame, type Box, type FrameParams } from '@picreation/kernel/shared/frame'
import { frameAroundCards } from '@picreation/kernel/shared/tidy'
import { changeCards } from '../film/project'
import type { Store } from '../store'
import { createdId, send } from './commands'

/**
 * A new frame's name: 「画框 N」 with the lowest N no frame uses. Counting every frame would name the first one a person
 * makes 「画框 2」 on a board whose only frame is a parameter grid, which they never saw as 画框 1.
 */
function nextName(store: Store): string {
  const taken = new Set(Object.values(store.state.doc.nodes).flatMap((n) => readFrame(n)?.name ?? []))
  let n = 1
  while (taken.has(`画框 ${n}`)) n += 1
  return `画框 ${n}`
}

const create = async (store: Store, frame: ReturnType<typeof frameAround>) =>
  frame && createdId(await send('node.create', { type: FRAME, ...frame }, { store }))

/** Puts the cards of nodes `ids` in a new frame around them. */
export const group = (store: Store, ids: Iterable<string>): Promise<string | null> =>
  create(
    store,
    frameAroundCards(
      [...ids].flatMap((id) => store.state.doc.nodes[id] ?? []),
      nextName(store),
    ),
  )

/** Puts a new frame, with nothing in it, around world box `box`. */
export const frameOver = (store: Store, box: Box): Promise<string | null> => create(store, frameAround([box], nextName(store)))

export const setFrame = (store: Store, id: string, params: Partial<FrameParams>) => changeCards(store, [{ id, params }])
