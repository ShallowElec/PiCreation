/**
 * A frame on the canvas: a faint area behind the pictures it groups, named above its top-left corner. Folded, it is a
 * small card with its name, how many pictures it holds and a few of them. Selected, it gets a handle to resize it and
 * a bar with what can be done to the whole group.
 */
import type { NodeRecord } from '@picreation/core'
import { memo, useState, type CSSProperties, type ReactNode } from 'react'
import { thumbUrl } from '@picreation/kernel/shared/api'
import type { Box, FrameParams } from '@picreation/kernel/shared/frame'
import * as act from '../actions'
import * as icon from '../icons'
import { isEnter } from '../keys'
import { MOD } from '../labels'
import { holds, useStore, type Store } from '../store'
import { Chip } from '../ui/labels'
import { PulseRing } from './ImageNode'
import type { Pulse } from './view'

interface Props {
  node: NodeRecord
  f: FrameParams
  box: Box
  selected: boolean
  count: number
  /** A few of its pictures' current results, for the folded card. */
  thumbs: string[]
  /** The flash that says "here" (navigation.ts), while this frame has one. */
  pulse: Pulse | null
}

function FrameNodeView({ node, f, box, selected, count, thumbs, pulse }: Props) {
  const [renaming, setRenaming] = useState(false)
  const style = { transform: `translate(${box.x}px, ${box.y}px)`, width: box.w, height: box.h } as CSSProperties
  return (
    <div className={`frame${selected ? ' selected' : ''}${f.collapsed ? ' collapsed' : ''}`} data-frame={node.id} style={style}>
      {renaming ? (
        <input
          className="frame-name rename"
          defaultValue={f.name}
          autoFocus
          onBlur={(e) => {
            setRenaming(false)
            const name = e.currentTarget.value.trim()
            if (name && name !== f.name) void act.setFrame(node.id, { name })
          }}
          onKeyDown={(e) => {
            if (isEnter(e)) e.currentTarget.blur()
            if (e.key === 'Escape') {
              e.stopPropagation()
              setRenaming(false)
            }
          }}
        />
      ) : (
        <span className="frame-name" onDoubleClick={() => setRenaming(true)} data-tip="双击改名">
          {f.name}
        </span>
      )}
      {f.collapsed && (
        <div className="frame-card">
          <div className="frame-thumbs">
            {thumbs.map((asset) => (
              <img key={asset} src={thumbUrl(asset)} alt="" draggable={false} />
            ))}
          </div>
          <span>{count} 张图</span>
        </div>
      )}
      {selected && !f.collapsed && <span className="frame-resize" data-frame-resize={node.id} title="拖动调整大小" />}
      {pulse && <PulseRing key={pulse.n} pulse={pulse} />}
    </div>
  )
}

export const FrameNode = memo(FrameNodeView)

/**
 * The bar under a selected frame: fold or unfold it, tidy what is in it, undo the group, or run its pictures, as far as
 * the page's token allows.
 */
export function FrameBar({
  store,
  id,
  f,
  members,
  toolbar,
}: {
  store: Store
  id: string
  f: FrameParams
  members: string[]
  /** In the selection toolbar: `more` ends it, and the inspector holds the name, the count and the run button. */
  toolbar?: { more: ReactNode }
}) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  return (
    <div className="bar selection-bar">
      {!toolbar && (
        <span className="bar-status">
          {f.name}
          <Chip>{members.length} 张</Chip>
        </span>
      )}
      <div className="bar-actions">
        {mayEdit && (
          <icon.IconButton label={f.collapsed ? '展开' : '折叠'} onClick={() => void act.setFrame(id, { collapsed: !f.collapsed })}>
            <icon.Layers />
          </icon.IconButton>
        )}
        {mayEdit && members.length > 1 && (
          <icon.IconButton label="整理画框 ⇧T" onClick={() => act.tidy(store.state.doc, { frame: id })}>
            <icon.Tidy />
          </icon.IconButton>
        )}
        {mayEdit && (
          <icon.IconButton label={`取消编组 ${MOD}⇧G`} onClick={() => void act.remove([id])}>
            <icon.Frame />
          </icon.IconButton>
        )}
        {toolbar?.more}
        {mayRun && !toolbar && members.length > 0 && (
          <icon.IconButton label="全部生成" primary onClick={() => void act.run(store, members)}>
            <icon.Generate />
          </icon.IconButton>
        )}
      </div>
    </div>
  )
}
