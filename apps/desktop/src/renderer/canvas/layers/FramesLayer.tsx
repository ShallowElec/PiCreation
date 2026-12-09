import type { NodeRecord } from '@picreation/core'
import type { Box, FrameParams } from '@picreation/kernel/shared/frame'
import type { Rect } from '../camera'
import { FrameNode } from '../FrameNode'
import type { Pulse } from '../view'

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
  nodes,
  pulsed,
  mayEdit,
}: {
  frames: readonly FramePiece[]
  rectOf(id: string): Rect | null
  membersOf(id: string): string[]
  selected: ReadonlySet<string>
  /** The document's nodes, among them the members a folded frame shows. */
  nodes: Readonly<Record<string, NodeRecord>>
  pulsed: Pulse | null
  mayEdit: boolean
}) {
  return frames.map(({ node, f }) => {
    const box = rectOf(node.id)
    const members = f.collapsed ? membersOf(node.id).flatMap((m) => nodes[m] ?? []) : []
    return box ? (
      <FrameNode
        key={node.id}
        node={node}
        f={f}
        box={box}
        selected={selected.has(node.id)}
        members={members}
        pulse={pulsed?.id === node.id ? pulsed : null}
        mayEdit={mayEdit}
      />
    ) : null
  })
}
