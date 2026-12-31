/**
 * A frame on the canvas: an area behind the nodes it groups, edged by a line, named above its top-left corner. Folded,
 * it is a small card with its name, how many nodes it holds and the first few of them. Selected, it gets a bar with
 * what can be done to the whole group and, on a page that may edit, a handle to resize it.
 */
import type { NodeRecord } from '@picreation/core'
import { memo, type CSSProperties, type ReactNode } from 'react'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { readFrame, type Box, type FrameParams } from '@picreation/kernel/shared/frame'
import { currentResult, readImage } from '@picreation/kernel/shared/image'
import { kindOf, stillOf } from '@picreation/kernel/shared/media'
import { readNote, readText } from '@picreation/kernel/shared/text'
import * as act from '../actions'
import * as icon from '../icons'
import { isEnter } from '../keys'
import { howMany } from '../labels'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { TILES } from './AddPanel'
import { unitOf } from './CardControls'
import type { GridHeads } from './gridHeads'
import { PulseRing } from './ImageNode'
import type { Pulse } from './view'

/** How many of its nodes a folded frame shows. */
const SHOWN = 4

/** One node a folded frame shows: its current picture, or the mark of its kind where it has none. */
interface Tile {
  id: string
  still?: string
  kind: 'image' | 'video' | 'audio' | 'text' | 'note' | 'frame' | 'plugin'
}

/** What a folded frame says of `members`, every node it holds, texts as much as pictures: how many, and the first few. */
export function foldedSummary(members: readonly NodeRecord[]): { count: string; tiles: Tile[] } {
  const tiles = members.slice(0, SHOWN).map((n): Tile => {
    const p = readImage(n)
    const result = p && currentResult(p)
    const still = result && stillOf(result)
    const media = result ? kindOf(result) : p?.recipe?.output
    if (p) return { id: n.id, ...(still ? { still } : {}), kind: media ?? 'image' }
    return { id: n.id, kind: readText(n) ? 'text' : readNote(n) ? 'note' : readFrame(n) ? 'frame' : 'plugin' }
  })
  return { count: howMany(members), tiles }
}

interface Props {
  node: NodeRecord
  f: FrameParams
  box: Box
  selected: boolean
  /** Every node it holds, while it is folded; empty while it is open. */
  members: readonly NodeRecord[]
  /** The heads of the parameter grid it holds, while it is open and holds one. */
  heads: GridHeads | null
  /** The flash that says "here" (navigation.ts), while this frame has one. */
  pulse: Pulse | null
  /**
   * The page may change the project: its name is a field while the store asks to rename it (`renameNode`), which a
   * double-click on the name does (usePointerGestures), and its handle resizes it.
   */
  mayEdit: boolean
  store: Store
}

function FrameNodeView({ node, f, box, selected, members, heads, pulse, mayEdit, store }: Props) {
  const folded = f.collapsed ? foldedSummary(members) : null
  const renaming = useStore(store, (s) => s.renameNode === node.id) && mayEdit
  const stopRenaming = () => store.set({ renameNode: null })
  const style = { transform: `translate(${box.x}px, ${box.y}px)`, width: box.w, height: box.h } as CSSProperties
  return (
    <div className={`frame${selected ? ' selected' : ''}${f.collapsed ? ' collapsed' : ''}`} data-frame={node.id} style={style}>
      {renaming ? (
        <input
          className="frame-name rename"
          defaultValue={f.name}
          autoFocus
          onBlur={(e) => {
            stopRenaming()
            const name = e.currentTarget.value.trim()
            if (name && name !== f.name) act.setFrame(store, node.id, { name })
          }}
          onKeyDown={(e) => {
            if (isEnter(e)) e.currentTarget.blur()
            if (e.key === 'Escape') {
              e.stopPropagation()
              stopRenaming()
            }
          }}
        />
      ) : (
        // The tip names it whole, as far out it is cut to its frame's width (shell.css). A press on it selects the frame,
        // its handle, as in other canvas tools.
        <span className="frame-name" data-tip={mayEdit ? `${f.name}\n双击改名` : f.name}>
          {f.name}
        </span>
      )}
      {folded && (
        <div className="frame-card">
          <div className="frame-thumbs">
            {folded.tiles.map((t) => {
              const Mark = TILES[t.kind]
              return t.still ? (
                <img key={t.id} src={thumbUrl(t.still)} alt="" draggable={false} />
              ) : (
                <span key={t.id} className={`tile-${t.kind}`}>
                  <span className="add-tile">
                    <Mark />
                  </span>
                </span>
              )
            })}
          </div>
          <span>{folded.count}</span>
        </div>
      )}
      {heads?.cols.map((h) => (
        <span key={`col ${h.word}`} className="grid-head" style={{ left: h.at - box.x }}>
          {h.word}
        </span>
      ))}
      {heads?.rows.map((h) => (
        <span key={`row ${h.word}`} className="grid-head row" style={{ top: h.at - box.y }}>
          {h.word}
        </span>
      ))}
      {selected && mayEdit && !f.collapsed && <span className="frame-resize" data-frame-resize={node.id} data-tip="拖动调整大小" />}
      {pulse && <PulseRing key={pulse.n} pulse={pulse} />}
    </div>
  )
}

export const FrameNode = memo(FrameNodeView)

/**
 * The bar under a selected frame: fold or unfold it, tidy what is in it, rename it, or undo the group, as far as the page's token
 * allows. Its run button is under it (`RunAll`).
 */
export function FrameBar({
  store,
  id,
  f,
  members,
  more,
}: {
  store: Store
  id: string
  f: FrameParams
  members: string[]
  /** What ends it. */
  more: ReactNode
}) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const doc = useStore(store, (s) => s.doc)
  const key = useKeyOf(store)
  return (
    <div className="bar selection-bar">
      <span className="bar-status">
        {members.length} {unitOf(doc, members)}
      </span>
      <div className="bar-actions">
        {mayEdit && (
          <icon.IconButton label={f.collapsed ? '展开' : '折叠'} onClick={() => act.setFrame(store, id, { collapsed: !f.collapsed })}>
            <icon.Fold folded={f.collapsed} />
          </icon.IconButton>
        )}
        {mayEdit && members.length > 1 && (
          <icon.IconButton label={`整理画框 ${key('tidy')}`} onClick={() => void act.tidy(store, { frame: id })}>
            <icon.Tidy />
          </icon.IconButton>
        )}
        {mayEdit && (
          <icon.IconButton label="重命名" onClick={() => store.set({ renameNode: id })}>
            <icon.Text />
          </icon.IconButton>
        )}
        {mayEdit && (
          <icon.IconButton label={`取消编组 ${key('ungroup')}`} onClick={() => void act.remove(store, [id])}>
            <icon.Frame />
          </icon.IconButton>
        )}
        {more}
      </div>
    </div>
  )
}
