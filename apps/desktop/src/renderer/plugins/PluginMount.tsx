/**
 * Draws a component of a plugin's page module in one of the app's places, with the plugin's `api`. The component runs
 * in the page with the app's rights, so all that is held to it is its own failure: one that fails to load or throws
 * while drawing takes only its own place, which says so, writes why to the plugin's log, and can load it once more.
 */
import { beginDiagnostic } from '../diagnostics'
import { Component, createElement, Suspense, use, useMemo, type ComponentType, type ErrorInfo, type ReactNode } from 'react'
import type { Json, PluginUiApi } from '@picreation/plugin-api'
import { send } from '../actions/commands'
import { api as kernel } from '../bridge'
import { onPluginEvent, useStore, type Store } from '../store'
import { loadPluginModule, reloadPluginModule } from './load'

interface Props {
  store: Store
  plugin: string
  /** The name its page module exports the component by. */
  component: string
  /** What the place passes; the component gets them with `api`. */
  props?: Record<string, unknown>
  /** Drawn instead while the plugin is off, gone, or has no page module. */
  fallback?: ReactNode
  /** Drawn instead of the notice when the component fails, for a place that has a way of its own to go on without it. */
  failed?: ReactNode
}

export function PluginMount({ store, plugin, component, props, fallback = null, failed }: Props) {
  const info = useStore(store, (s) => s.plugins.plugins.find((p) => p.id === plugin))
  const api = useMemo(() => uiApi(plugin), [plugin])
  const entry = info?.ui?.entry
  if (!info || !loadPluginModule(plugin, entry)) return fallback
  return (
    // A new version starts afresh, without the failure of the one before.
    <Boundary key={entry} plugin={plugin} name={info.name} component={component} failed={failed}>
      <Suspense fallback={null}>
        <Plugged plugin={plugin} entry={entry} component={component} props={{ ...props, api }} />
      </Suspense>
    </Boundary>
  )
}

/** The kernel as plugin `plugin`'s components reach it. */
function uiApi(plugin: string): PluginUiApi {
  return {
    call: (method, ...args) => kernel.pluginCall(plugin, method, args),
    on: (topic, listener) => onPluginEvent(plugin, topic, listener),
    execute: async (command, args?: Json) => {
      // `send` has told the person what went wrong; the plugin hears it as the call failing.
      const outcome = await send(command, args, plugin)
      if (!outcome.ok) throw new Error(outcome.message)
      return outcome.result
    },
  }
}

/** Reads the module where it draws, so a reload, which replaces the module, is what it draws next. */
function Plugged({ plugin, entry, component, props }: { plugin: string; entry: string | undefined; component: string; props: object }) {
  const module = loadPluginModule(plugin, entry)
  const exported = module && use(module)[component]
  if (typeof exported !== 'function') throw new Error(`插件界面加载失败：缺少组件 ${component}`)
  return createElement(exported as ComponentType<object>, props)
}

interface BoundaryProps {
  plugin: string
  name: string
  component: string
  failed: ReactNode | undefined
  children: ReactNode
}

// React has error boundaries only as class components.
class Boundary extends Component<BoundaryProps, { error: string | null }> {
  override state = { error: null as string | null }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    beginDiagnostic('render_failed')()
    const { plugin, component } = this.props
    console.error(`[plugin ${plugin}] ${component}:`, error, info.componentStack)
    const message = error instanceof Error ? error.message : String(error)
    // Only the owner can write the log; for anyone else the console line above is all there is.
    void kernel.pluginLog(plugin, `${component}: ${message}`).catch((e: unknown) => console.error('[plugin] could not log:', e))
  }

  override render() {
    const { error } = this.state
    if (error === null) return this.props.children
    if (this.props.failed !== undefined) return this.props.failed
    const reload = () => {
      reloadPluginModule(this.props.plugin)
      this.setState({ error: null })
    }
    return (
      <div className="plugin-failed" role="alert">
        <span>插件「{this.props.name}」的界面出错了</span>
        <small className="bad">{error}</small>
        <button className="link" onClick={reload}>
          重新加载
        </button>
      </div>
    )
  }
}
