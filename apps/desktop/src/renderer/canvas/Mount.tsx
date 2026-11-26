/**
 * The named places the canvas draws its pieces into. Each place is an error boundary of its own, so a piece that throws
 * while drawing takes only its own place off screen and the rest of the canvas keeps working. A failed place shows a
 * small mark that says why and opens the log, and tries once more when the document next changes, which may have
 * changed what it draws from.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../bridge'
import { useStore, type Store } from '../store'

/** The places the app draws into. */
type BuiltInMount =
  | 'canvas.screen.bottom'
  | 'canvas.screen.corner'
  | 'canvas.screen.stage'
  | 'canvas.world.adornments'
  | 'canvas.world.bars'
  | 'canvas.world.edges'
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
    console.error(`[mount ${this.props.id}]`, error, info.componentStack)
    const message = error instanceof Error ? error.message : String(error)
    // Only the owner can read the log; for anyone else the console line above is all there is.
    void api.logPageError(`mount ${this.props.id}`, message).catch((e: unknown) => console.error('[mount] could not log:', e))
  }

  override componentDidUpdate(previous: Props & { rev: number }) {
    if (this.state.error !== null && !this.state.retried && previous.rev !== this.props.rev) this.setState({ error: null, retried: true })
  }

  override render() {
    const { error } = this.state
    if (error === null) return this.props.children
    const tip = `这部分界面出错：${error}。点按查看日志`
    const mark = (
      <button
        className="mount-failed"
        data-mount={this.props.id}
        aria-label={tip}
        data-tip={tip}
        onClick={() => this.props.store.set({ openLogs: true })}
      >
        !
      </button>
    )
    return this.props.tray ? createPortal(mark, this.props.tray) : mark
  }
}
