/**
 * The named places the canvas draws its pieces into. Each place is an error boundary of its own, so a piece that throws
 * while drawing takes only its own place off screen and the rest of the canvas keeps working. A failed place shows a
 * small mark that says why and opens the log, and tries once more when the document next changes, which may have
 * changed what it draws from.
 */
import { beginDiagnostic } from '../diagnostics'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { logPage } from '../actions/commands'
import { holds, useStore, type Store } from '../store'

/** The places the app draws into. */
type BuiltInMount =
  | 'canvas.screen.bottom'
  | 'canvas.screen.corner'
  | 'canvas.screen.stage'
  | 'canvas.world.bars'
  | 'canvas.world.frames'
  | 'canvas.world.library'
  | 'canvas.world.nodes'

/**
 * A mount id is open beyond the app's own, so a plugin can name a place that does not exist yet; nothing draws there
 * until something renders it.
 */
type MountId = BuiltInMount | (string & {})

interface Props {
  id: MountId
  store: Store
  /**
   * Where its mark goes instead of in place. A place in the world moves and scales with the camera, so a mark there
   * would leave the screen or shrink to nothing.
   */
  tray?: HTMLElement | null
  children: ReactNode
}

export function Mount({ id, store, tray, children }: Props) {
  const rev = useStore(store, (s) => s.rev)
  return (
    <Boundary id={id} store={store} tray={tray} rev={rev}>
      {children}
    </Boundary>
  )
}

interface State {
  error: string | null
  /** It has had its one more try, so a failure from now on stays until the canvas is drawn afresh. */
  retried: boolean
}

// React has error boundaries only as class components.
class Boundary extends Component<Props & { rev: number }, State> {
  override state: State = { error: null, retried: false }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    beginDiagnostic('render_failed')()
    console.error(`[mount ${this.props.id}]`, error, info.componentStack)
    const message = error instanceof Error ? error.message : String(error)
    logPage(`mount ${this.props.id}`, message)
  }

  override componentDidUpdate(previous: Props & { rev: number }) {
    if (this.state.error !== null && !this.state.retried && previous.rev !== this.props.rev) this.setState({ error: null, retried: true })
  }

  override render() {
    const { error } = this.state
    if (error === null) return this.props.children
    // The error's own words are English, for the log, where `componentDidCatch` put them. Only one who may read the log
    // is offered it, at the page's lines.
    const logged = holds(this.props.store.state, 'admin')
    const tip = logged ? '界面出错：这部分没能显示，点按查看日志' : '界面出错：这部分没能显示'
    const mark = (
      <button
        className="mount-failed"
        data-mount={this.props.id}
        aria-label={tip}
        data-tip={tip}
        aria-disabled={!logged || undefined}
        onClick={() => logged && this.props.store.set({ openLogs: 'page' })}
      >
        !
      </button>
    )
    return this.props.tray ? createPortal(mark, this.props.tray) : mark
  }
}
