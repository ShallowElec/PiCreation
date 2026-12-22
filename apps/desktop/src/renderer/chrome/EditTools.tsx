import type { CSSProperties, ReactNode } from 'react'
import { stepKind } from '@picreation/plugin-api'
import type { KeyCommand } from '@picreation/kernel/shared/appContributions'
import { readImage } from '@picreation/kernel/shared/image'
import { availability, kindsFor, mediaOf, railBlocker, railTool, stepTool } from '../canvas/EditLayer'
import { useMaskTool } from '../canvas/MaskTool'
import * as icon from '../icons'
import { useEditSteps, useKeyOf } from '../registry'
import { holds, useStore, type RailTool, type Store } from '../store'
import { Flyout } from './Flyout'
import { Item } from './ViewMenu'

/** The rail's edit tools, in order, each with its key where it has one. */
const TOOLS: { tool: RailTool; label: string; command?: KeyCommand; Icon: () => ReactNode }[] = [
  { tool: 'brush', label: '画笔', command: 'maskBrush', Icon: icon.Pencil },
  { tool: 'lasso', label: '套索', command: 'maskLasso', Icon: icon.Lasso },
  { tool: 'object', label: '选择对象', command: 'maskObject', Icon: icon.ObjectSelect },
  { tool: 'crop', label: '裁剪', Icon: icon.Crop },
  { tool: 'pad', label: '扩图', Icon: icon.Expand },
  { tool: 'trim', label: '修剪', Icon: icon.Scissors },
]

/**
 * The tool rail's middle while a picture is edited, as an image editor's tool bar: the ways to draw a
 * mask, the crop and the extended edges for a picture, the trim for a video. Each works on the step whose tool it is,
 * which it chooses and takes up; where the picture has none it adds one, or, when several kinds of step could be added,
 * lists them beside the rail to choose from. One that cannot be used shows why, in its place. The tool in hand is lit,
 * and only it: 选择 or 平移 put it down.
 */
export function EditTools({ store, edited }: { store: Store; edited: { node: string; step: string | null } }) {
  const node = useStore(store, (s) => s.doc.nodes[edited.node])
  const backend = useStore(store, (s) => s.backend)
  const mayInstall = useStore(store, (s) => holds(s, 'admin'))
  const kinds = useEditSteps(store)
  const keyOf = useKeyOf(store)
  const inHand = useStore(store, (s) => s.tool === 'edit')
  const offer = useStore(store, (s) => s.offerTool)
  const { mode } = useMaskTool()
  const p = readImage(node)
  if (!p) return null
  const current = stepTool(p, edited.step, kinds)
  const video = mediaOf(p) === 'video'
  const offered = offer ? kindsFor(p, offer, kinds) : []
  const unable = availability(offered, backend, mayInstall)
  const close = () => store.set({ offerTool: null })
  return [
    ...TOOLS.filter((t) => (t.tool === 'trim') === video).map(({ tool, label, command, Icon }) => {
      const off = railBlocker(p, tool, kinds, backend, mayInstall)
      const on = !off && inHand && current === railTool[tool] && (current !== 'mask' || mode === tool)
      const name = command ? `${label} ${keyOf(command)}` : label
      return (
        <button
          key={tool}
          className={`icon-button${on ? ' on' : ''}`}
          aria-label={name}
          aria-pressed={on}
          aria-expanded={offer === tool}
          data-tip={off ? `${name}：${off}` : name}
          disabled={!!off}
          onClick={() => store.set(offer === tool ? { offerTool: null } : { pickTool: { tool } })}
        >
          <Icon />
        </button>
      )
    }),
    offer && offered.length > 0 && (
      <Flyout key="offer" close={close}>
        {offered.map((c) => {
          const kind = stepKind(c.plugin, c.id)
          return (
            <Item key={kind} tip={unable.get(kind)} onClick={() => store.set({ pickTool: { tool: offer, kind } })}>
              <span className="role-dot" style={{ '--hue': c.data.hue } as CSSProperties} />
              {c.data.name}
            </Item>
          )
        })}
      </Flyout>
    ),
  ]
}
