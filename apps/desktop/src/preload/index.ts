/** The only door between the sandboxed page and main: a fixed set of calls, never raw IPC. */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { channels, type Api } from '../shared/api'

function listen<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: Api = {
  session: () => ipcRenderer.invoke(channels.session),
  execute: (request) => ipcRenderer.invoke(channels.execute, request),
  undo: (baseRev) => ipcRenderer.invoke(channels.undo, baseRev),
  redo: (baseRev) => ipcRenderer.invoke(channels.redo, baseRev),
  onUpdate: (listener) => listen(channels.update, listener),
  run: (nodes) => ipcRenderer.invoke(channels.run, nodes),
  cancel: (node) => ipcRenderer.invoke(channels.cancel, node),
  onRuns: (listener) => listen(channels.runs, listener),
  onError: (listener) => listen(channels.error, listener),
  importImage: (bytes) => ipcRenderer.invoke(channels.importImage, bytes),
  saveSettings: (settings) => ipcRenderer.invoke(channels.saveSettings, settings),
  newProject: () => ipcRenderer.invoke(channels.newProject),
  openProject: () => ipcRenderer.invoke(channels.openProject),
  renameProject: (name) => ipcRenderer.invoke(channels.renameProject, name),
  revealProject: () => ipcRenderer.invoke(channels.revealProject),
}

contextBridge.exposeInMainWorld('picreation', api)
