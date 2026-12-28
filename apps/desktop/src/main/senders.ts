/**
 * Which page may call each of the shell's channels. The window shows either this machine's kernel or a server, and a
 * server's page, with the plugins its owner installed, is not the user's own code: it reaches the clipboard, its own
 * uploads, drags and downloads, saved where the user says or into the folder saved into last without learning which,
 * the user's browser for an https address, the way back to 本机 and signing out of that server, and
 * asking for an agent token of the user's there, for one to reach more or for an agent to go by 全部放行, which main
 * confirms natively and does itself (`servers.ts`), never
 * remote access, share links on the network, updates, the model sites, the file manager, the kernel's port, or the
 * other servers and the accounts there. A call is told apart by the origin of the frame that sent it, which a page cannot choose.
 */
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { inFull } from '../shared/failure'
import { shellChannels } from '../shared/shell'

export type Page = 'local' | 'server'

/** Without those the app calls the page on. */
type Channel = Exclude<keyof typeof shellChannels, 'updateState' | 'save'>

const AUDIENCE: Record<Channel, Page | 'both'> = {
  pickPath: 'local',
  pickPaths: 'local',
  reveal: 'local',
  saveSkill: 'local',
  copyImage: 'both',
  dragOut: 'local',
  updates: 'local',
  configureUpdates: 'local',
  checkUpdates: 'local',
  installUpdate: 'local',
  previous: 'local',
  rollback: 'local',
  resumeUpdates: 'local',
  openSite: 'local',
  clearSiteSession: 'local',
  localPort: 'local',
  setLocalPort: 'local',
  deviceBackground: 'local',
  saveDeviceBackground: 'local',
  remote: 'local',
  setRemote: 'local',
  lanShare: 'local',
  setLanShare: 'local',
  pair: 'local',
  createToken: 'local',
  raiseToken: 'local',
  letLoose: 'local',
  installAgent: 'local',
  agentConnections: 'local',
  disconnectAgent: 'local',
  removeAgent: 'local',
  servers: 'local',
  serverStatus: 'local',
  chooseServer: 'local',
  addServer: 'local',
  addSshServer: 'local',
  serverOnMachine: 'local',
  removeServer: 'local',
  trustServer: 'local',
  openExternal: 'server',
  pickAndUpload: 'server',
  paste: 'server',
  prefetch: 'server',
  dragOutFetched: 'server',
  saveDownload: 'server',
  hasSaveFolder: 'server',
  backToLocal: 'server',
  signOut: 'server',
  createServerToken: 'server',
  raiseServerToken: 'server',
  letLooseOnServer: 'server',
  approveJoin: 'server',
  invite: 'server',
  reinvite: 'server',
}

/** A server's identity survives a tunnel port change; calls still have to come from the origin the window loaded. */
export type Shown = { page: 'local'; origin: string } | { page: 'server'; serverId: string; origin: string }

/** Which page sent a call from a frame at `origin`, of a window showing `shown`; null for any other. */
export const pageAt = (origin: string | undefined, shown: Shown): Page | null => (origin === shown.origin ? shown.page : null)

type Handler = (event: IpcMainInvokeEvent, ...args: never[]) => unknown

/** What `handler` answers, or its failure as a page is told it (`inFull`), with all of it behind that for Electron's line in the log. */
async function answer(handler: () => unknown): Promise<unknown> {
  try {
    return await handler()
  } catch (error) {
    throw new Error(inFull(error), { cause: error })
  }
}

/**
 * Registers a handler for each channel, answering only the pages its audience names; `pageOf` says which page sent a
 * call, null for none of the window's.
 */
export function serve(
  ipc: Pick<IpcMain, 'handle'>,
  pageOf: (event: IpcMainInvokeEvent) => Page | null,
  handlers: Record<Channel, Handler>,
) {
  for (const channel of Object.keys(handlers) as Channel[]) {
    const audience = AUDIENCE[channel]
    const handler = handlers[channel] as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    ipc.handle(shellChannels[channel], (event, ...args: unknown[]) => {
      const page = pageOf(event)
      if (!page || (audience !== 'both' && audience !== page)) throw new Error(`${shellChannels[channel]} is not open to this page`)
      return answer(() => handler(event, ...args))
    })
  }
}
