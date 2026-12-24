/**
 * The named places the canvas draws its pieces into. Each place is an error boundary of its own, so a piece that throws
 * while drawing takes only its own place off screen and the rest of the canvas keeps working. A failed place shows a
 * small mark that says why and opens the log, and tries once more when the document next changes, which may have
 * changed what it draws from.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { messageOf } from '@picreation/kernel/shared/reason'
import { logPage } from '../actions/commands'
import { holds, useStore, type Store } from '../store'

/** The places the app draws into. */
type BuiltInMount =
  | 'canvas.screen.bottom'
  | 'canvas.screen.corner'
  | 'canvas.screen.stage'
  | 'canvas.world.bars'
  | 'canvas.world.frames'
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
  // The error's own words are English, for the log, where the boundary put them. Only one who may read the log is
  // offered it, at the page's lines.
  const logged = holds(store.state, 'admin')
  const tip = logged ? '界面出错：这部分没能显示，点按查看日志' : '界面出错：这部分没能显示'
  const mark = (
    <button
      className="mount-failed"
      data-mount={id}
      aria-label={tip}
      data-tip={tip}
      aria-disabled={!logged || undefined}
      onClick={() => logged && store.set({ openLogs: 'page' })}
    >
      !
    </button>
  )
  return (
    <Boundary id={`mount ${id}`} at={rev} once failed={() => (tray ? createPortal(mark, tray) : mark)}>
      {children}
    </Boundary>
  )
}

interface BoundaryProps {
  /** What the log calls it. */
  id: string
  /** What it draws from: as that changes, it is tried again, since it may draw now. */
  at?: unknown
  /** It is tried again so only one time, as what changes all the while would have it fail all the while. */
  once?: boolean
  /** What stands in for it, with the error's own words, and `again` to draw it anew. */
  failed(error: string, again: () => void): ReactNode
  children: ReactNode
}

interface State {
  error: string | null
  /** It was tried again since a change, so with `once` a failure from now on stays. */
  retried: boolean
}

/** Keeps an error thrown as `children` are drawn to them. React has error boundaries only as class components. */
export class Boundary extends Component<BoundaryProps, State> {
  override state: State = { error: null, retried: false }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: messageOf(error) }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`[${this.props.id}]`, error, info.componentStack)
    logPage(this.props.id, messageOf(error))
  }

  override componentDidUpdate(previous: BoundaryProps) {
    const { at, once } = this.props
    if (this.state.error !== null && previous.at !== at && !(once && this.state.retried)) this.setState({ error: null, retried: true })
  }

  override render() {
    const { error } = this.state
    return error === null ? this.props.children : this.props.failed(error, () => this.setState({ error: null }))
  }
}
