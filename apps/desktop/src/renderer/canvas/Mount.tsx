/**
 * The named places the canvas draws its pieces into. Each place is an error boundary of its own, so a piece that throws
 * while drawing takes only its own place off screen and the rest of the canvas keeps working.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react'

type MountId =
  | 'canvas.world.frames'
  | 'canvas.world.edges'
  | 'canvas.world.nodes'
  | 'canvas.world.adornments'
  | 'canvas.world.bars'
  | 'canvas.world.library'
  | 'canvas.screen.corner'
  | 'canvas.screen.bottom'
  | 'canvas.screen.stage'

interface Props {
  id: MountId
  children: ReactNode
}

// React has error boundaries only as class components.
export class Mount extends Component<Props, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`[mount ${this.props.id}]`, error, info.componentStack)
  }

  override render() {
    return this.state.failed ? null : this.props.children
  }
}
