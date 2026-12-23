import { dialog, shell, type BaseWindow } from 'electron'
import { expect, it, vi } from 'vitest'
import { openOutside } from './outside'

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() }, shell: { openExternal: vi.fn() } }))

it('says the address of a page the browser could not be opened on', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.mocked(shell.openExternal).mockRejectedValue(new Error('no application is registered'))
  openOutside('https://www.nvidia.com/drivers', { isDestroyed: () => false } as BaseWindow)
  await vi.waitFor(() => expect(dialog.showMessageBox).toHaveBeenCalled())
  expect(vi.mocked(dialog.showMessageBox).mock.calls[0]?.at(-1)).toMatchObject({
    detail: expect.stringContaining('https://www.nvidia.com/drivers'),
  })
})
