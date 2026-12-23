import type { FeedbackCommand } from '@picreation/kernel/shared/calls/feedback'

type Observe = (command: Extract<FeedbackCommand, { action: 'failure' }>) => void
let grant: { lease: string; report: Observe } | undefined

export function watchFailures(lease: string | undefined, report: Observe) {
  if (lease === grant?.lease) return
  grant = lease ? { lease, report } : undefined
}

/** Keep concurrent operations independent, including one that completes after a withdrawal and a new grant. */
export function beginDiagnostic(kind: 'upload_failed' | 'upload_terminal' | 'render_failed') {
  const active = grant
  if (!active) return () => undefined
  const start = kind === 'upload_failed' ? performance.now() : undefined
  return () => {
    if (active !== grant) return
    const duration = start === undefined ? undefined : Math.min(600000, Math.max(0, Math.round(performance.now() - start)))
    active.report({ action: 'failure', kind, lease: active.lease, duration })
  }
}
