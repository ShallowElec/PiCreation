/**
 * The card for a node the canvas cannot draw: its type's plugin is missing or off, nothing draws the type, or drawing it
 * failed. It says which, offers the way out, and is selected, moved and deleted like a picture. Also the panel for an edit
 * step whose plugin does not provide it, which offers the same ways out.
 */
import type { NodeRecord } from '@picreation/core'
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { PLUGIN_STATE } from '../chrome/settings/Plugins'
import { Said } from '../said'
import { holds, useStore, type Store } from '../store'
import { blockedTip } from '../ui/labels'
import type { Rect } from './camera'
import type { NodeTypeView } from './nodeTypes'

const say = (view: NodeTypeView): string => {
  switch (view.kind) {
    case 'missing':
      return `插件「${view.plugin}」未安装`
    case 'off':
      return `插件「${view.name}」已停用`
    case 'undrawn':
      return `插件「${view.name}」未提供界面`
    case 'builtin':
      return '无法显示'
  }
}

export function MissingNode({
  id,
  rect,
  selected,
  view,
  store,
}: {
  id: string
  rect: Rect
  selected: boolean
  view: NodeTypeView
  store: Store
}) {
  return (
    <div
      className={`node missing-node${selected ? ' selected' : ''}`}
      data-node={id}
      style={{ transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h }}
    >
      <div className="card">
        <strong>{view.title}</strong>
        <MissingWhy id={id} view={view} store={store} />
      </div>
    </div>
  )
}

/** Why node `id` cannot be drawn, and the ways out: getting or turning on its plugin, or deleting it. */
export function MissingWhy({ id, view, store }: { id: string; view: NodeTypeView; store: Store }) {
  return (
    <>
      <span>{say(view)}</span>
      <span className="missing-actions">
        {(view.kind === 'missing' || view.kind === 'off') && <PluginOffer store={store} plugin={view.plugin} />}
        <button className="link" onClick={() => void act.removeCards(store, [id])}>
          删除
        </button>
      </span>
    </>
  )
}

/**
 * The panel for an edit step whose plugin does not provide it: says what the plugin is, as the page lists it, and offers
 * the way out, `onRemove` on a page that may change it. Its settings and results stay on the picture until then.
 */
export function MissingStep({ store, plugin, onRemove }: { store: Store; plugin: string; onRemove?: () => void }) {
  const found = useStore(store, (s) => s.plugins.plugins.find((p) => p.id === plugin))
  // On and running, but without this step: a later version may have dropped it.
  const state = found && (found.state === 'active' || found.state === 'idle' ? '没有提供这一步' : PLUGIN_STATE[found.state])
  return (
    <>
      <p className="quiet">
        {found
          ? `这一步来自插件「${found.name}」（${state}），设置和结果仍保留`
          : blockedTip('uninstalled', `插件「${plugin}」，安装后恢复`)}
      </p>
      <span className="links">
        <PluginOffer store={store} plugin={plugin} />
        {onRemove && (
          <button className="link" onClick={onRemove}>
            移除
          </button>
        )}
      </span>
    </>
  )
}

/**
 * What a card offers for plugin `plugin`, which does not run the card's part, by the plugin's state as the page lists
 * it: installing it when it is not there, turning it on when it is off.
 */
function PluginOffer({ store, plugin }: { store: Store; plugin: string }) {
  const found = useStore(store, (s) => s.plugins.plugins.find((p) => p.id === plugin))
  if (!found) return <CatalogInstall store={store} plugin={plugin} />
  if (found.enabled) return null
  return (
    <button className="link" onClick={() => void api.enablePlugin(plugin, true).catch(act.failed)}>
      启用
    </button>
  )
}

/**
 * How a card, or a recipe bar's list of what a recipe lacks, gets plugin `plugin`, which this machine does not have:
 * 安装 from the plugin catalog, what installing it has reached, or why the catalog cannot provide it. Nothing shows
 * until the catalog answers, so no button shows that would do nothing. It asks again whenever the page's plugins change,
 * as they do once the kernel reads a new catalog.
 */
export function CatalogInstall({ store, plugin }: { store: Store; plugin: string }) {
  const installing = useStore(store, (s) => s.installing.has(plugin))
  const plugins = useStore(store, (s) => s.plugins)
  const mayInstall = useStore(store, (s) => !('principal' in s) || holds(s, 'admin'))
  const needsRiskNotice = useStore(store, () => act.needsPluginRiskNotice(store))
  const [offer, setOffer] = useState<act.CatalogOffer | null>(null)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    let current = true
    void act.catalogOffer(plugin).then((found) => current && setOffer(found))
    return () => {
      current = false
    }
  }, [plugin, plugins])
  if (!mayInstall || installing) return installing ? <span className="quiet">正在安装…</span> : null
  if (!offer) return null
  if (!offer.installable)
    return (
      <>
        <span className="quiet">{offer.why}</span>
        <Said text={offer.detail} />
      </>
    )
  if (confirming)
    return (
      <span className="missing-plugin-risk">
        第三方插件拥有和应用相同的权限，只安装信任的插件。
        <button
          className="link"
          onClick={() => {
            act.savePreferences(store, { pluginsNoticed: true })
            void act.installFromCatalog(store, plugin)
          }}
        >
          知道了并安装
        </button>
      </span>
    )
  return (
    <button className="link" onClick={() => (needsRiskNotice ? setConfirming(true) : void act.installFromCatalog(store, plugin))}>
      安装
    </button>
  )
}

interface BoundaryProps {
  node: NodeRecord
  /** What shows instead when drawing the node throws. */
  fallback(): ReactNode
  children: ReactNode
}

/** Keeps one node that throws while drawing from taking the others off screen. React has error boundaries only as classes. */
export class NodeBoundary extends Component<BoundaryProps, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`[node ${this.props.node.id}]`, error, info.componentStack)
  }

  // A changed node, after an undo for instance, may draw again.
  override componentDidUpdate(previous: BoundaryProps) {
    if (this.state.failed && previous.node !== this.props.node) this.setState({ failed: false })
  }

  override render() {
    return this.state.failed ? this.props.fallback() : this.props.children
  }
}
