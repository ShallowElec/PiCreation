/**
 * The shell for a window on a server: the clipboard, uploads and drags of the server's own pictures, the user's browser
 * for an https address, and the way back to 本机, as fixed calls. A server's page is not the user's own code, so it
 * gets nothing else of the desktop (`main/senders.ts` refuses the rest to its origin as well).
 */
import { contextBridge, ipcRenderer } from 'electron'
import type { SHELL_VERSION, ServerShell, shellChannels } from '../shared/shell'

// Written out, and checked against the shell's, rather than imported: a sandboxed preload cannot load another file,
// and a module shared with the app window's preload would be split into one.
const channels = {
  copyImage: 'shell:copy-image',
  openExternal: 'server:open-external',
  pickAndUpload: 'server:pick-upload',
  readClipboard: 'server:read-clipboard',
  prefetch: 'server:prefetch',
  dragOutFetched: 'server:drag-out',
  backToLocal: 'server:back-to-local',
} as const satisfies Partial<typeof shellChannels>
const version = 1 satisfies typeof SHELL_VERSION

const shell: ServerShell = {
  version,
  kernel: 'server',
  versions: { electron: process.versions.electron ?? '', chromium: process.versions.chrome ?? '' },
  copyImage: (png, text) => ipcRenderer.invoke(channels.copyImage, png, text),
  openExternal: (url) => ipcRenderer.invoke(channels.openExternal, url),
  pickAndUpload: (target, title, extensions) => ipcRenderer.invoke(channels.pickAndUpload, target, title, extensions),
  // The frame's activation is the page's: a call from a plugin while the person does nothing finds none.
  readClipboard: () =>
    navigator.userActivation.isActive
      ? ipcRenderer.invoke(channels.readClipboard)
      : Promise.reject(new Error('只在点按或按键之后读取剪贴板')),
  prefetch: (path, name) => ipcRenderer.invoke(channels.prefetch, path, name),
  dragOut: (path) => ipcRenderer.invoke(channels.dragOutFetched, path),
  backToLocal: () => ipcRenderer.invoke(channels.backToLocal),
}

contextBridge.exposeInMainWorld('picreationShell', shell)
