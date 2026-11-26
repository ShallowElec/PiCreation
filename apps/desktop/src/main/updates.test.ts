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

function setup() {
  const kernel = {
    previous: vi.fn(async () => ({ version: '0.1.0', format: 3, at: 0 })),
    downgrade: vi.fn(async () => [{ name: '海边', lost: [] }]),
  }
  return {
    kernel,
    updates: new Updates(
      () => {},
      kernel,
      () => null,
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
  expect(updates.state).toEqual({ state: 'error', message: '404' })
  expect(kernel.downgrade).not.toHaveBeenCalled()
  expect(existsSync(pinFile())).toBe(false)
})

it('takes the projects down and pins the app before restarting into the older version', async () => {
  const { kernel, updates } = setup()
  await updates.rollback()
  autoUpdater.emit('update-downloaded', { version: '0.1.0' })
  await updates.install()
  expect(kernel.downgrade).toHaveBeenCalledWith(3, false)
  expect(JSON.parse(await readFile(pinFile(), 'utf8'))).toEqual({ version: '0.1.0' })
  expect(autoUpdater.quitAndInstall).toHaveBeenCalled()
})

it.each([
  ['0.2.0', { state: 'pinned', version: '0.2.0' }, true],
  ['0.1.0', { state: 'idle' }, false],
])('keeps a pin only when it names the running version (%s)', async (pin, state, kept) => {
  await writeFile(pinFile(), JSON.stringify({ version: pin }))
  expect(setup().updates.state).toEqual(state)
  expect(existsSync(pinFile())).toBe(kept)
})
