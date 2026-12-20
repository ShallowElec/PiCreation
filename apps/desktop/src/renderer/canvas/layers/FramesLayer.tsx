import type { NodeRecord } from '@picreation/core'
import { useMemo } from 'react'
import type { Box, FrameParams } from '@picreation/kernel/shared/frame'
import { gridNames } from '../../labels'
import type { Rect } from '../camera'
import { FrameNode } from '../FrameNode'
import { gridHeads, type GridHeads } from '../gridHeads'
import { useStore, type Store } from '../../store'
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
  store,
}: {
  frames: readonly FramePiece[]
  rectOf(id: string): Rect | null
  membersOf(id: string): string[]
  selected: ReadonlySet<string>
  /** The document's nodes, among them the members a folded frame shows. */
  nodes: Readonly<Record<string, NodeRecord>>
  pulsed: Pulse | null
  mayEdit: boolean
  store: Store
}) {
  const backend = useStore(store, (s) => s.backend)
  // An open frame that holds a parameter grid heads its columns and rows; worked out again only as what they read changes.
  const heads = useMemo(() => {
    const names = gridNames(backend)
    return new Map(
      frames.flatMap(({ node, f }): [string, GridHeads][] => {
        if (f.collapsed) return []
        const grid = gridHeads(
          membersOf(node.id).flatMap((m) => nodes[m] ?? []),
          rectOf,
          backend,
          names,
        )
        return grid.cols.length || grid.rows.length ? [[node.id, grid]] : []
      }),
    )
  }, [frames, membersOf, nodes, rectOf, backend])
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
        heads={heads.get(node.id) ?? null}
        pulse={pulsed?.id === node.id ? pulsed : null}
        mayEdit={mayEdit}
        store={store}
      />
    ) : null
  })
}
