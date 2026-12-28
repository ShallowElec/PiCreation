import type { IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { shellChannels } from '../shared/shell'
import { pageAt, serve, type Shown } from './senders'

const LOCAL: Shown = { page: 'local', origin: 'http://127.0.0.1:47620' }
const SERVER: Shown = { page: 'server', serverId: 'gpu', origin: 'https://gpu.example.com:47610' }

/** The shell's handlers registered for a window showing `shown`, each answering `done`, and a call to one from `origin`. */
function shellFor(shown: Shown) {
  const registered = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  const channels = Object.keys(shellChannels).filter((c) => c !== 'updateState' && c !== 'save')
  const handlers = Object.fromEntries(channels.map((c) => [c, vi.fn(() => 'done')]))
  serve(
    { handle: (channel, handler) => void registered.set(channel, handler) },
    (event) => pageAt(event.senderFrame?.origin, shown),
    handlers as unknown as Parameters<typeof serve>[2],
  )
  const call = (channel: keyof typeof shellChannels, origin: string) =>
    registered.get(shellChannels[channel])!({ senderFrame: { origin } } as unknown as IpcMainInvokeEvent)
  return { call, handlers }
}

const DESKTOP_ONLY = [
  'setRemote',
  'setLanShare',
  'pair',
  'createToken',
  'raiseToken',
  'letLoose',
  'installAgent',
  'agentConnections',
  'disconnectAgent',
  'removeAgent',
  'saveSkill',
  'updates',
  'installUpdate',
  'rollback',
  'openSite',
  'setLocalPort',
  'deviceBackground',
  'saveDeviceBackground',
  'reveal',
  'servers',
  'serverStatus',
  'chooseServer',
] as const

it.each(DESKTOP_ONLY)('refuses %s to a server’s page', (channel) => {
  const { call, handlers } = shellFor(SERVER)
  expect(() => call(channel, SERVER.origin)).toThrow('is not open to this page')
  expect(handlers[channel]).not.toHaveBeenCalled()
})

it.each(DESKTOP_ONLY)('answers %s to this machine’s page', async (channel) => {
  expect(await shellFor(LOCAL).call(channel, LOCAL.origin)).toBe('done')
})

it('tells a page why a call failed, with what the system said below it, as Electron hands on the message alone', async () => {
  const { call, handlers } = shellFor(LOCAL)
  handlers.reveal!.mockImplementation(() => {
    throw new Error('无法打开文件夹', { cause: new Error("EACCES: permission denied, open '/a'") })
  })
  await expect(call('reveal', LOCAL.origin)).rejects.toThrow(/^无法打开文件夹\n\nEACCES: permission denied, open '\/a'$/)
})

/** What the window showing `shown` answers a call to `channel` from `origin`: the handler's answer, or `refused`. */
async function answer(shown: Shown, channel: keyof typeof shellChannels, origin: string): Promise<unknown> {
  try {
    return await shellFor(shown).call(channel, origin)
  } catch (error) {
    if (!String(error).includes('is not open to this page')) throw error
    return 'refused'
  }
}

it.each([
  ['a server’s page, what is open to every page', SERVER, 'copyImage', SERVER.origin, 'done'],
  ['a server’s page, its own uploads', SERVER, 'pickAndUpload', SERVER.origin, 'done'],
  ['this machine’s page, a server’s uploads', LOCAL, 'pickAndUpload', LOCAL.origin, 'refused'],
  ['a server’s page, saving its downloads on this computer', SERVER, 'saveDownload', SERVER.origin, 'done'],
  ['this machine’s page, saving a server’s downloads', LOCAL, 'saveDownload', LOCAL.origin, 'refused'],
  ['a server’s page, a paste of this computer’s clipboard', SERVER, 'paste', SERVER.origin, 'done'],
  ['a frame of another origin, a paste of the clipboard', SERVER, 'paste', 'https://ads.example.net', 'refused'],
  ['this machine’s page, adding a server', LOCAL, 'addServer', LOCAL.origin, 'done'],
  ['a server’s page, adding a server', SERVER, 'addServer', SERVER.origin, 'refused'],
  ['a server’s page, the way back to 本机', SERVER, 'backToLocal', SERVER.origin, 'done'],
  ['this machine’s page, the way back to 本机', LOCAL, 'backToLocal', LOCAL.origin, 'refused'],
  ['a frame of another origin in the window, even what is open to every page', SERVER, 'copyImage', 'https://ads.example.net', 'refused'],
  ['the local origin while the window shows a server', SERVER, 'setRemote', LOCAL.origin, 'refused'],
] as const)('answers %s only where it may', async (_, shown, channel, origin, answered) => {
  expect(await answer(shown, channel, origin)).toBe(answered)
})
