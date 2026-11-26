import type { NodeRecord } from '@picreation/core'
import type { Box, FrameParams } from '@picreation/kernel/shared/frame'
import { stillOf } from '@picreation/kernel/shared/image'
import type { Rect } from '../camera'
import { FrameNode } from '../FrameNode'
import type { Pulse } from '../view'
import type { Picture } from './NodesLayer'

/** A frame on the canvas, with the box it takes. */
export interface FramePiece {
  node: NodeRecord
  f: FrameParams
  box: Box
}

export function FramesLayer({
  frames,
  rectOf,
  membersOf,
  selected,
  byId,
  pulsed,
}: {
  frames: readonly FramePiece[]
  rectOf(id: string): Rect | null
  membersOf(id: string): string[]
  selected: ReadonlySet<string>
  byId: ReadonlyMap<string, Picture>
  pulsed: Pulse | null
}) {
  return frames.map(({ node, f }) => {
    const box = rectOf(node.id)
    // A card inside is folded away with the pictures, but is not a picture to count.
    const members = f.collapsed ? membersOf(node.id).filter((m) => byId.has(m)) : []
    return box ? (
      <FrameNode
        key={node.id}
        node={node}
        f={f}
        box={box}
        selected={selected.has(node.id)}
        count={members.length}
        pulse={pulsed?.id === node.id ? pulsed : null}
        thumbs={members
          .flatMap((m) => {
            const p = byId.get(m)?.p
            const r = p?.results[p.current]
            const still = r && stillOf(r)
            return still ? [still] : []
          })
          .slice(0, 3)}
      />
    ) : null
  })
}
