import type { FeedbackCommand, FeedbackView } from '@picreation/kernel/shared/calls/feedback'
import { api } from './bridge'
import { shell } from './shell'
import { watchFailures } from './diagnostics'

const send = (command: FeedbackCommand): Promise<FeedbackView> => (shell ? shell.feedback(command) : api.feedback(command))
let revision = 0
export async function feedback(command: FeedbackCommand): Promise<FeedbackView> {
  const stateChange = command.action === 'consent' || command.action === 'info'
  const current = stateChange ? ++revision : revision
  if (command.action === 'consent' && !command.enabled) watchFailures(undefined, () => undefined)
  const view = await send(command)
  if (stateChange && current === revision)
    watchFailures(view.lease, (event) => {
      // The feedback service cannot report its own failures.
      void send(event).catch(() => undefined)
    })
  return view
}
