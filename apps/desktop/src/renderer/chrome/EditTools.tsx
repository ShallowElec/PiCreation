import type { ReactNode } from 'react'
import type { KeyCommand } from '@picreation/kernel/shared/appContributions'
import { readImage } from '@picreation/kernel/shared/image'
import { mediaOf, railBlocker, railTool, stepTool } from '../canvas/EditLayer'
import { useMaskTool } from '../canvas/MaskTool'
import * as icon from '../icons'
import { useEditSteps, useKeyOf } from '../registry'
import { useStore, type RailTool, type Store } from '../store'

/** The rail's edit tools, in order, each with its key where it has one. */
const TOOLS: { tool: RailTool; label: string; command?: KeyCommand; Icon: () => ReactNode }[] = [
  { tool: 'brush', label: '蒙版画笔', command: 'maskBrush', Icon: icon.Pencil },
  { tool: 'lasso', label: '套索', command: 'maskLasso', Icon: icon.Lasso },
  { tool: 'object', label: '选对象', command: 'maskObject', Icon: icon.ObjectSelect },
  { tool: 'crop', label: '裁剪', Icon: icon.Crop },
  { tool: 'pad', label: '扩展', Icon: icon.Expand },
  { tool: 'trim', label: '修剪', Icon: icon.Scissors },
]

/**
 * The tool rail's middle while a picture is edited on the 2D canvas, as an image editor's tool bar: the ways to draw a
 * mask, the crop and the extended edges for a picture, the trim for a video. Each works on the step whose tool it is,
 * which it chooses, or adds where the picture has none; one that cannot be used shows why, in its place.
 */
export function EditTools({ store, edited }: { store: Store; edited: { node: string; step: string | null } }) {
  const node = useStore(store, (s) => s.doc.nodes[edited.node])
  const backend = useStore(store, (s) => s.backend)
  const kinds = useEditSteps(store)
  const keyOf = useKeyOf(store)
  const { mode } = useMaskTool()
  const p = readImage(node)
  if (!p) return null
  const current = stepTool(p, edited.step, kinds)
  const video = mediaOf(p) === 'video'
  return TOOLS.filter((t) => (t.tool === 'trim') === video).map(({ tool, label, command, Icon }) => {
    const off = railBlocker(p, tool, kinds, backend)
    const on = !off && current === railTool[tool] && (current !== 'mask' || mode === tool)
    const name = command ? `${label} ${keyOf(command)}` : label
    return (
      <button
        key={tool}
        className={`icon-button${on ? ' on' : ''}`}
        aria-label={name}
        aria-pressed={on}
        data-tip={off ? `${name}：${off}` : name}
        disabled={!!off}
        onClick={() => store.set({ pickTool: tool })}
      >
        <Icon />
      </button>
    )
  })
}
