/**
 * 粘贴 picked from a server's page's own menu. The page may not read this computer's clipboard, so it asks the shell to
 * paste, which runs the browser's paste (`WebContents.paste`): the page gets the clipboard in a paste event, as ⌘V gives
 * it. Any script on the page, its owner's plugins too, can ask, so a paste is let through only for a click or key press
 * of the person's in the window, once each and within `GESTURE_MS` of it; main sees that input before the page does,
 * and the page cannot make it. Saving a download on this computer takes one the same way (`takeGesture`, servers.ts).
 */
import type { WebContents } from 'electron'

/**
 * How long after a click or key press a paste, or a save with no dialog, may still use it: as long as a page's own user
 * activation lasts.
 */
export const GESTURE_MS = 5000

type Contents = Pick<WebContents, 'on' | 'paste'>

/** The time of each window's click or key press that no paste has used yet. */
const gestures = new WeakMap<Contents, number>()

/** Notes the clicks and key presses the person gives `contents`, which `pasteOnGesture` asks for. */
export function watchGestures(contents: Contents, now: () => number = Date.now): void {
  contents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown') gestures.set(contents, now())
  })
  contents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown') gestures.set(contents, now())
  })
}

/** How long ago, in ms, the person's click or key press in `contents` that nothing has used yet was, using it up; none, undefined. */
export function takeGesture(contents: Contents, now: () => number = Date.now): number | undefined {
  const at = gestures.get(contents)
  gestures.delete(contents)
  return at === undefined ? undefined : now() - at
}

/** Pastes into `contents` when a click or key press of the person's is fresh and unused, using it up; false when none is. */
export function pasteOnGesture(contents: Contents, now: () => number = Date.now): boolean {
  const since = takeGesture(contents, now)
  if (since === undefined || since > GESTURE_MS) return false
  contents.paste()
  return true
}
