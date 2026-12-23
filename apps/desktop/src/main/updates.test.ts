import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dialog } from 'electron'
import electronUpdater from 'electron-updater'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Updates } from './updates'

const paths = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '0.2.0', getPath: () => paths.userData },
  dialog: { showMessageBox: vi.fn() },
}))
vi.mock('electron-updater', async () => {
  const { EventEmitter } = await import('node:events')
  const autoUpdater = Object.assign(new EventEmitter(), {
    autoInstallOnAppQuit: true,
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => null),
    quitAndInstall: vi.fn(),
  })
  return { default: { autoUpdater } }
})

const { autoUpdater } = electronUpdater as unknown as {
  autoUpdater: NodeJS.EventEmitter & { autoInstallOnAppQuit: boolean; quitAndInstall: () => void }
}
const pinFile = () => join(paths.userData, 'update-pin.json')

/** The updates of an app whose person lets it end while `may` says so; `did` is what was done to it, in order. */
function setup(may = () => true) {
  const did: string[] = []
  const kernel = {
    previous: vi.fn(async () => ({ version: '0.1.0', format: 3, at: 0 })),
    downgrade: vi.fn(async () => {
      did.push('take the projects down')
      return [{ name: '海边', lost: [] }]
    }),
  }
  const end = {
    ask: async () => (did.push('ask'), may()),
    stop: async () => {
      await Promise.resolve()
      did.push('stop the kernel')
    },
    makeWay: () => void did.push('make way'),
    reopen: () => void did.push('reopen'),
  }
  vi.mocked(autoUpdater.quitAndInstall).mockImplementation(() => void did.push('install'))
  return {
    did,
    kernel,
    updates: new Updates(
      () => {},
      kernel,
      () => null,
      end,
    ),
  }
}

beforeEach(async () => {
  paths.userData = await mkdtemp(join(tmpdir(), 'updates-'))
  autoUpdater.removeAllListeners()
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
})
afterEach(async () => {
  vi.clearAllMocks()
  await rm(paths.userData, { recursive: true, force: true })
})

it('does not install a downloaded rollback when the app quits', async () => {
  const { kernel, updates } = setup()
  await updates.rollback()
  autoUpdater.emit('update-downloaded', { version: '0.1.0' })
  expect(updates.state).toEqual({ state: 'ready', version: '0.1.0', rollback: true })
  expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
  expect(kernel.downgrade).not.toHaveBeenCalled()
})

it('leaves the projects and the pin as they were when the older release fails to download', async () => {
  const { kernel, updates } = setup()
  await updates.rollback()
  autoUpdater.emit('error', new Error('404'))
  expect(updates.state).toEqual({ state: 'error', message: '检查更新失败', detail: '404' })
  expect(kernel.downgrade).not.toHaveBeenCalled()
  expect(existsSync(pinFile())).toBe(false)
})

it('says that a download failed, in words, with what the system said beside them', () => {
  const { updates } = setup()
  autoUpdater.emit('update-available', { version: '0.3.0' })
  autoUpdater.emit('error', new Error('net::ERR_CONNECTION_RESET'))
  expect(updates.state).toEqual({ state: 'error', message: '下载更新失败：连接已断开', detail: 'net::ERR_CONNECTION_RESET' })
})

it('takes the projects down and pins the app before restarting into the older version', async () => {
  const { did, kernel, updates } = setup()
  await updates.rollback()
  autoUpdater.emit('update-downloaded', { version: '0.1.0' })
  await updates.install()
  expect(kernel.downgrade).toHaveBeenCalledWith(3, false)
  expect(JSON.parse(await readFile(pinFile(), 'utf8'))).toEqual({ version: '0.1.0' })
  expect(did).toEqual(['ask', 'take the projects down', 'stop the kernel', 'make way', 'install'])
})

it('starts the installer, and lets another start of the app open, only once the kernel is gone', async () => {
  const { did, updates } = setup()
  autoUpdater.emit('update-downloaded', { version: '0.3.0' })
  await updates.install()
  expect(did).toEqual(['ask', 'stop the kernel', 'make way', 'install'])
  expect(updates.installing).toBe(true)
})

it('goes on running with the update waiting when the person stays', async () => {
  const { did, kernel, updates } = setup(() => false)
  await updates.rollback()
  autoUpdater.emit('update-downloaded', { version: '0.1.0' })
  await updates.install()
  expect(did).toEqual(['ask'])
  expect(updates.installing).toBe(false)
  expect(kernel.downgrade).not.toHaveBeenCalled()
  expect(updates.state).toEqual({ state: 'ready', version: '0.1.0', rollback: true })
})

it('comes back, saying why, when the installer cannot start', async () => {
  const { did, updates } = setup()
  autoUpdater.emit('update-downloaded', { version: '0.3.0' })
  vi.mocked(autoUpdater.quitAndInstall).mockImplementation(() => void autoUpdater.emit('error', new Error('EACCES')))
  await updates.install()
  expect(did).toEqual(['ask', 'stop the kernel', 'make way', 'reopen'])
  expect(updates.installing).toBe(false)
  expect(updates.state).toEqual({ state: 'error', message: '安装更新失败：没有读写这个文件或文件夹的权限', detail: 'EACCES' })
})

it.each([
  ['0.2.0', { state: 'pinned', version: '0.2.0' }, true],
  ['0.1.0', { state: 'idle' }, false],
])('keeps a pin only when it names the running version (%s)', async (pin, state, kept) => {
  await writeFile(pinFile(), JSON.stringify({ version: pin }))
  expect(setup().updates.state).toEqual(state)
  expect(existsSync(pinFile())).toBe(kept)
})
