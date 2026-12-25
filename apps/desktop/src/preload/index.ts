/** The shell's capabilities for the page: a fixed set of calls, never raw IPC. Everything else the page asks the kernel. */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { SHELL_VERSION, shellChannels, type Shell, type UpdateState } from '../shared/shell'

/** Saves what the page holds, once the page said how. */
let save = (): Promise<string[]> => Promise.resolve([])
ipcRenderer.on(
  shellChannels.save,
  ({ ports: [answer] }) =>
    void save().then(
      (left) => answer?.postMessage(left),
      (error: unknown) => {
        console.error('[leave] could not save:', error)
        answer?.postMessage({ failed: String(error) })
      },
    ),
)

const shell: Shell = {
  version: SHELL_VERSION,
  kernel: 'local',
  versions: { electron: process.versions.electron ?? '', chromium: process.versions.chrome ?? '' },
  pickPath: (kind, title, extensions) => ipcRenderer.invoke(shellChannels.pickPath, kind, title, extensions),
  pickPaths: (kind, title) => ipcRenderer.invoke(shellChannels.pickPaths, kind, title),
  reveal: (path) => ipcRenderer.invoke(shellChannels.reveal, path),
  saveSkill: (skill) => ipcRenderer.invoke(shellChannels.saveSkill, skill),
  copyImage: (png, text, html) => ipcRenderer.invoke(shellChannels.copyImage, png, text, html),
  dragOut: (project, asset, name) => ipcRenderer.invoke(shellChannels.dragOut, project, asset, name),
  updates: () => ipcRenderer.invoke(shellChannels.updates),
  configureUpdates: (preferences) => ipcRenderer.invoke(shellChannels.configureUpdates, preferences),
  checkUpdates: () => ipcRenderer.invoke(shellChannels.checkUpdates),
  installUpdate: () => ipcRenderer.invoke(shellChannels.installUpdate),
  previous: () => ipcRenderer.invoke(shellChannels.previous),
  rollback: () => ipcRenderer.invoke(shellChannels.rollback),
  resumeUpdates: () => ipcRenderer.invoke(shellChannels.resumeUpdates),
  onUpdates: (listener) => {
    const handler = (_event: IpcRendererEvent, state: UpdateState) => listener(state)
    ipcRenderer.on(shellChannels.updateState, handler)
    return () => ipcRenderer.removeListener(shellChannels.updateState, handler)
  },
  openSite: (site) => ipcRenderer.invoke(shellChannels.openSite, site),
  clearSiteSession: (site) => ipcRenderer.invoke(shellChannels.clearSiteSession, site),
  localPort: () => ipcRenderer.invoke(shellChannels.localPort),
  setLocalPort: (port) => ipcRenderer.invoke(shellChannels.setLocalPort, port),
  deviceBackground: (account) => ipcRenderer.invoke(shellChannels.deviceBackground, account),
  saveDeviceBackground: (account, background) => ipcRenderer.invoke(shellChannels.saveDeviceBackground, account, background),
  onLeave: (given) => {
    save = given
  },
  security: {
    remote: () => ipcRenderer.invoke(shellChannels.remote),
    setRemote: (change) => ipcRenderer.invoke(shellChannels.setRemote, change),
    lanShare: () => ipcRenderer.invoke(shellChannels.lanShare),
    setLanShare: (enabled) => ipcRenderer.invoke(shellChannels.setLanShare, enabled),
    pair: (request) => ipcRenderer.invoke(shellChannels.pair, request),
    createToken: (request) => ipcRenderer.invoke(shellChannels.createToken, request),
    raiseToken: (id) => ipcRenderer.invoke(shellChannels.raiseToken, id),
    letLoose: (request) => ipcRenderer.invoke(shellChannels.letLoose, request),
    installAgent: (request) => ipcRenderer.invoke(shellChannels.installAgent, request),
    agentConnections: () => ipcRenderer.invoke(shellChannels.agentConnections),
    disconnectAgent: (client) => ipcRenderer.invoke(shellChannels.disconnectAgent, client),
    removeAgent: (request) => ipcRenderer.invoke(shellChannels.removeAgent, request),
  },
  servers: {
    list: () => ipcRenderer.invoke(shellChannels.servers),
    status: (id) => ipcRenderer.invoke(shellChannels.serverStatus, id),
    choose: (id) => ipcRenderer.invoke(shellChannels.chooseServer, id),
    add: (invite, trust) => ipcRenderer.invoke(shellChannels.addServer, invite, trust),
    addSsh: (invite, login) => ipcRenderer.invoke(shellChannels.addSshServer, invite, login),
    onMachine: (machine, address) => ipcRenderer.invoke(shellChannels.serverOnMachine, machine, address),
    remove: (id) => ipcRenderer.invoke(shellChannels.removeServer, id),
    trust: (id, typed) => ipcRenderer.invoke(shellChannels.trustServer, id, typed),
  },
}

contextBridge.exposeInMainWorld('picreationShell', shell)
