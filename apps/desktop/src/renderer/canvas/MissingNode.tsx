/**
 * The card for a node the canvas cannot draw: its type's plugin is missing or off, nothing draws the type, or drawing it
 * failed. It says which, offers the way out, and is selected, moved and deleted like a picture.
 */
import type { NodeRecord } from '@picreation/core'
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { Consent } from '../chrome/settings/Plugins'
import { useStore, type Store } from '../store'
import type { Rect } from './camera'
import type { NodeTypeView } from './nodeTypes'

const say = (view: NodeTypeView): string => {
  switch (view.kind) {
    case 'missing':
      return `缺少插件「${view.plugin}」`
    case 'off':
      return `插件「${view.name}」已停用`
    case 'consent':
      return `插件「${view.name}」需要确认后才能运行`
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
        <span>{say(view)}</span>
        <span className="missing-actions">
          {view.kind === 'missing' && <CatalogInstall store={store} plugin={view.plugin} />}
          {view.kind === 'consent' && <Consent plugin={{ id: view.plugin, name: view.name }} />}
          {view.kind === 'off' && (
            <button className="link" onClick={() => void api.enablePlugin(view.plugin, true).catch(act.failed)}>
              启用
            </button>
          )}
          <button className="link" onClick={() => void act.remove([id])}>
            删除
          </button>
        </span>
      </div>
    </div>
  )
}

/**
 * How a card for missing plugin `plugin` gets it: 去安装 from the plugin catalog, what installing it has reached, or why
 * the catalog cannot provide it. Nothing shows until the catalog answers, so no button shows that would do nothing.
 */
export function CatalogInstall({ store, plugin }: { store: Store; plugin: string }) {
  const installing = useStore(store, (s) => s.installing.has(plugin))
  const [offer, setOffer] = useState<act.CatalogOffer | null>(null)
  useEffect(() => {
    let current = true
    void act.catalogOffer(plugin).then((found) => current && setOffer(found))
    return () => {
      current = false
    }
  }, [plugin])
  if (installing) return <span className="quiet">正在安装…</span>
  if (!offer) return null
  if (!offer.installable) return <span className="quiet">{offer.why}</span>
  return (
    <button className="link" onClick={() => void act.installFromCatalog(store, plugin)}>
      去安装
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
