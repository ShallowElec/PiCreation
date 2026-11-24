/**
 * What the page can do beyond the kernel, wherever it runs: in the desktop app the shell's native dialogs and file
 * manager; in a browser the file browser instead, and nothing where there is no equivalent.
 */
import type { Shell } from '../shared/shell'
import { browse } from './chrome/FileBrowser'

declare global {
  interface Window {
    /** Set by the desktop app's preload script; a browser has none. */
    picreationShell?: Shell
  }
}

export const shell: Shell | undefined = window.picreationShell

/** Asks for a file or a folder on the kernel's machine; null when the user cancels. */
export async function pickPath(kind: 'file' | 'folder', title: string, extensions?: string[]): Promise<string | null> {
  if (shell) return shell.pickPath(kind, title, extensions)
  const [path] = await browse({ kind, title, many: false, ...(extensions ? { extensions } : {}) })
  return path ?? null
}

/** Asks for any number of files, or of folders; empty when the user cancels. */
export function pickPaths(kind: 'file' | 'folder', title: string): Promise<string[]> {
  return shell ? shell.pickPaths(kind, title) : browse({ kind, title, many: true })
}
