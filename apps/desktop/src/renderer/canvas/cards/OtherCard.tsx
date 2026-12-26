import { pluginOf } from '@picreation/kernel/shared/nodeTypes'
import { memo } from 'react'
import { AgentMark } from '../../agent/AgentMark'
import { Plugin } from '../../icons'
import { PluginMount } from '../../plugins/PluginMount'
import { useStore } from '../../store'
import { MissingWhy } from '../MissingNode'
import type { NodeTypeView } from '../nodeTypes'
import { placed, sameProps, TitleRow, type CommonCardProps } from './CardFrame'

/**
 * The card of a node that is not a picture: a plugin's, whose page module draws it in the card by its type's id, or one
 * the canvas cannot draw, which says why and offers the way out.
 */
export const OtherCard = memo(function OtherCard({
  store,
  id,
  rect,
  tier,
  titled = true,
  selected,
  view,
}: CommonCardProps & { view: NodeTypeView }) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  if (!node) return null
  const plugin = pluginOf(node.type)
  const why = (
    <div className="card2d-why">
      <MissingWhy id={id} view={view} store={store} />
    </div>
  )
  const near = tier === 'full' || tier === 'compact'
  return (
    <div
      className={`node card2d other${view.kind === 'undrawn' ? '' : ' missing'}${selected ? ' selected' : ''}`}
      data-node={id}
      data-tier={tier}
      style={placed(rect, tier)}
    >
      {near && <TitleRow icon={<Plugin />} name={view.title} titled={titled} />}
      <div className="card2d-box" style={{ height: rect.h }}>
        <AgentMark store={store} place={id} />
        {near &&
          (view.kind === 'undrawn' ? (
            <PluginMount
              store={store}
              plugin={plugin}
              component={node.type.slice(plugin.length + 1)}
              props={{ id, params: node.params }}
              fallback={why}
            />
          ) : (
            why
          ))}
      </div>
    </div>
  )
}, sameProps)
