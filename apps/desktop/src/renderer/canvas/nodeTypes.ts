/**
 * What the canvas can show for a node's type. It draws pictures and frames itself and shows nothing for saved views,
 * which are about the canvas rather than on it; a node of any other type shows as a card that says what is missing to
 * draw it, so it is never lost from view and can still be selected, moved and deleted.
 */
import type { Contribution, PluginInfo } from '@picreation/kernel/shared/api'
import { FRAME } from '@picreation/kernel/shared/frame'
import { IMAGE } from '@picreation/kernel/shared/image'
import { pluginOf, typeOf } from '@picreation/kernel/shared/nodeTypes'
import { VIEW } from '@picreation/kernel/shared/savedView'

const DRAWN: ReadonlySet<string> = new Set([IMAGE, FRAME])

/** Whether a node of `type` is on the canvas at all: drawn, or shown as a card. */
export const onCanvas = (type: string): boolean => type !== VIEW

/** `title` is the type's name where a plugin declares it, else the type itself. */
export type NodeTypeView =
  | { kind: 'builtin'; title: string }
  /** No plugin found has the type's plugin id. */
  | { kind: 'missing'; title: string; plugin: string }
  | { kind: 'off'; title: string; plugin: string; name: string }
  /** The plugin was installed, or updated to ask for more, and runs only once the user allows it. */
  | { kind: 'consent'; title: string; plugin: string; name: string }
  /** The plugin is on, but nothing on the page draws its type. */
  | { kind: 'undrawn'; title: string; name: string }

export function resolveNodeType(
  type: string,
  declared: readonly Contribution<'nodeTypes'>[],
  plugins: readonly PluginInfo[],
): NodeTypeView {
  const title = declared.find((d) => typeOf(d) === type)?.data.name ?? type
  if (DRAWN.has(type)) return { kind: 'builtin', title }
  const plugin = pluginOf(type)
  const found = plugins.find((p) => p.id === plugin)
  if (!found) return { kind: 'missing', title, plugin }
  if (found.state === 'needs-consent') return { kind: 'consent', title, plugin, name: found.name }
  return found.enabled ? { kind: 'undrawn', title, name: found.name } : { kind: 'off', title, plugin, name: found.name }
}
