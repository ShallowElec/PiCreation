/**
 * The shell for a window on a server: the clipboard, uploads and drags of the server's own pictures, saving its
 * downloads on this computer, the user's browser for an https address, making an agent token there, and the way back
 * to 本机, signing out of the server or not, as fixed calls. A server's page is not the user's own code, so it gets
 * nothing else of the desktop (`main/senders.ts` refuses the rest to its origin as well).
 */
import { contextBridge, ipcRenderer } from 'electron'
import type { SHELL_VERSION, ServerShell, shellChannels } from '../shared/shell'

// Written out, and checked against the shell's, rather than imported: a sandboxed preload cannot load another file,
// and a module shared with the app window's preload would be split into one.
const channels = {
  copyImage: 'shell:copy-image',
  openExternal: 'server:open-external',
  pickAndUpload: 'server:pick-upload',
  paste: 'server:paste',
  prefetch: 'server:prefetch',
  dragOutFetched: 'server:drag-out',
  saveDownload: 'server:save-download',
  hasSaveFolder: 'server:has-save-folder',
  backToLocal: 'server:back-to-local',
  signOut: 'server:sign-out',
  createServerToken: 'server:create-token',
  raiseServerToken: 'server:raise-token',
  letLooseOnServer: 'server:let-loose',
  approveJoin: 'server:approve-join',
  invite: 'server:invite',
  reinvite: 'server:reinvite',
  save: 'page:save',
} as const satisfies Partial<typeof shellChannels>
const version = 6 satisfies typeof SHELL_VERSION

/** Saves what the page holds, once the page said how. */
let save = (): Promise<string[]> => Promise.resolve([])
ipcRenderer.on(
  channels.save,
  ({ ports: [answer] }) =>
    void save().then(
      (left) => answer?.postMessage(left),
      (error: unknown) => {
        console.error('[leave] could not save:', error)
        answer?.postMessage({ failed: String(error) })
      },
    ),
)

const shell: ServerShell = {
  version,
  kernel: 'server',
  versions: { electron: process.versions.electron ?? '', chromium: process.versions.chrome ?? '' },
  copyImage: (png, text, html) => ipcRenderer.invoke(channels.copyImage, png, text, html),
  openExternal: (url) => ipcRenderer.invoke(channels.openExternal, url),
  pickAndUpload: (target, title, extensions) => ipcRenderer.invoke(channels.pickAndUpload, target, title, extensions),
  paste: () => ipcRenderer.invoke(channels.paste),
  prefetch: (path, name) => ipcRenderer.invoke(channels.prefetch, path, name),
  dragOut: (path) => ipcRenderer.invoke(channels.dragOutFetched, path),
  saveDownload: (path, again) => ipcRenderer.invoke(channels.saveDownload, path, again),
  hasSaveFolder: () => ipcRenderer.invoke(channels.hasSaveFolder),
  backToLocal: () => ipcRenderer.invoke(channels.backToLocal),
  signOut: () => ipcRenderer.invoke(channels.signOut),
  createToken: (request) => ipcRenderer.invoke(channels.createServerToken, request),
  raiseToken: (id) => ipcRenderer.invoke(channels.raiseServerToken, id),
  letLoose: (request) => ipcRenderer.invoke(channels.letLooseOnServer, request),
  approveJoin: (id) => ipcRenderer.invoke(channels.approveJoin, id),
  invite: (name) => ipcRenderer.invoke(channels.invite, name),
  reinvite: (id) => ipcRenderer.invoke(channels.reinvite, id),
  onLeave: (given) => {
    save = given
  },
}

contextBridge.exposeInMainWorld('picreationShell', shell)
