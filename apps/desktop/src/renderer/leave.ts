import { isReloading } from './reload'
import { onLeave, serverShell, shell } from './shell'
import type { Store } from './store'
import { inTime, leaveField, leaving, saveAll } from './unsaved'

/** Saves everything as the window is about to go; resolves with what could not be, each with why. */
export async function saveToLeave(store: Store): Promise<string[]> {
  leaveField()
  await Promise.all([inTime(store.settled()), saveAll(true)])
  // The field can still be edited while saving. A command can also outlive the wait without a draft of its own.
  leaveField()
  const left = leaving(true)
  if (store.hasPendingCommands) left.push('项目：还有改动未收到保存确认')
  return left
}

/**
 * Has everything saved before the page goes: the desktop app asks for it, and a browser, which waits for nothing, has the
 * person asked while something is left. A page that loads itself anew asks nothing.
 */
export function saveBeforeLeaving(store: Store): void {
  onLeave(() => saveToLeave(store))
  window.addEventListener('beforeunload', (event) => {
    if (isReloading()) return
    leaveField()
    // A browser does not tell whether its window goes too. The app's asks before it does (`onLeave`).
    if (!leaving(!shell && !serverShell).length && !store.hasPendingCommands) return
    void saveAll()
    event.preventDefault()
  })
}
