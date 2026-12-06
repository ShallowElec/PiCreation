/**
 * What the page can do beyond the kernel, wherever it runs: in the desktop app the shell's native dialogs and file
 * manager; in a browser the file browser instead, and nothing where there is no equivalent. A desktop window on a
 * server has the narrower shell of a server's page (`ServerShell`), and there the page does as in a browser, but that
 * the files the person picks are on this computer, so they are uploaded, pictures still drag out to other apps, and 粘贴
 * reads this computer's clipboard.
 */
import { assetUrl } from '@picreation/kernel/shared/api'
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

/** The shell of a desktop window on a server, whose files are on the server and not on this computer. */
export const serverShell: ServerShell | undefined = given?.kernel === 'server' ? given : undefined

/** The servers the window can move to, which the desktop app's window on its own kernel manages. */
export const servers: Servers | undefined = shell?.servers

/** In a desktop window on a server, the way back to 本机: all of the servers that window reaches. */
export const backToLocal = serverShell?.backToLocal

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

/**
 * The path on the server of the page's relative address `address` (`assets`, `projects/import`, a picture's), as a
 * server window's shell takes it: under the project's base, `/p/<project>/`.
 */
export const serverPath = (address: string): string => new URL(address, document.baseURI).pathname

/**
 * What the clipboard holds, read for a paste picked from a menu as ⌘V would read it: its pictures as files, and its
 * texts by type. A desktop window on a server may not read the clipboard itself, so its shell reads it.
 */
export async function readClipboard(): Promise<{ files: File[]; texts: Map<string, string> }> {
  const files: File[] = []
  const texts = new Map<string, string>()
  const take = async (type: string, blob: Blob) => {
    if (type.startsWith('image/')) files.push(new File([blob], 'pasted', { type }))
    else texts.set(type, await blob.text())
  }
  if (serverShell) {
    for (const { type, data } of await serverShell.readClipboard()) await take(type, new Blob([data], { type }))
    return { files, texts }
  }
  for (const item of await navigator.clipboard.read()) for (const type of item.types) await take(type, await item.getType(type))
  return { files, texts }
}

/** The pictures of a server fetched to this computer for dragging out, by path and name: true once there. */
const fetched = new Map<string, boolean>()
const fetchedKey = (asset: string, name: string) => `${serverPath(assetUrl(asset))}\n${name}`

/**
 * Gets picture `asset`, named `name`, ready to drag out. Only a window on a server has anything to do: the system's
 * drag must start while the pointer is still down, too soon to fetch the picture from the server, so it is fetched
 * before, once.
 */
export async function prepareDragOut(asset: string, name: string): Promise<void> {
  const key = fetchedKey(asset, name)
  if (!serverShell || fetched.has(key)) return
  fetched.set(key, false)
  try {
    await serverShell.prefetch(serverPath(assetUrl(asset)), name)
    fetched.set(key, true)
  } catch (error) {
    fetched.delete(key)
    throw error
  }
}

/** Whether picture `asset`, named `name`, can be dragged out of the window now (`prepareDragOut`). */
export const canDragOut = (asset: string, name: string): boolean => !!shell || fetched.get(fetchedKey(asset, name)) === true

/**
 * Drags picture `asset` of the project in folder `project` out of the window as a file named `name`. Called from a
 * `dragstart` the page has cancelled; the system's drag takes over from there.
 */
export async function dragOut(project: string, asset: string, name: string): Promise<void> {
  if (shell) return shell.dragOut(project, asset, name)
  if (!serverShell) throw new Error('only the desktop app can drag a file out')
  return serverShell.dragOut(serverPath(assetUrl(asset)))
}
