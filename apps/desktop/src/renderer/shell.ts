/**
 * What the page can do beyond the kernel, wherever it runs: in the desktop app the shell's native dialogs and file
 * manager; in a browser the file browser instead, and nothing where there is no equivalent. A desktop window on a
 * server has the narrower shell of a server's page (`ServerShell`), and there the page does as in a browser.
 */
import type { Servers, ServerShell, Shell } from '../shared/shell'
import { browse } from './chrome/FileBrowser'

declare global {
  interface Window {
    /** Set by the desktop app's preload script; a browser has none. */
    picreationShell?: Shell | ServerShell
  }
}

const given = window.picreationShell

/** The shell of the desktop app's window on its own kernel. */
export const shell: Shell | undefined = given?.kernel === 'server' ? undefined : given

/** The servers the window can move to, which the desktop app's window on its own kernel manages. */
export const servers: Servers | undefined = shell?.servers

/** In a desktop window on a server, the way back to 本机: all of the servers that window reaches. */
export const backToLocal = given?.kernel === 'server' ? given.backToLocal : undefined

/**
 * Asks for a file or a folder on the kernel's machine; null when the user cancels. `machine` is for a field of the
 * machine's, not the person's own, which on a server is on the machine its worker runs on (`FileBrowser`).
 */
export async function pickPath(kind: 'file' | 'folder', title: string, extensions?: string[], machine = false): Promise<string | null> {
  if (shell) return shell.pickPath(kind, title, extensions)
  const [path] = await browse({ kind, title, many: false, machine, ...(extensions ? { extensions } : {}) })
  return path ?? null
}

/** Asks for any number of files, or of folders; empty when the user cancels. `machine` as for `pickPath`. */
export function pickPaths(kind: 'file' | 'folder', title: string, machine = false): Promise<string[]> {
  return shell ? shell.pickPaths(kind, title) : browse({ kind, title, many: true, machine })
}
