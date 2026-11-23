import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'

async function openWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    // Matches Starry's --sr-void, so the window never flashes white before the page paints.
    backgroundColor: '#090705',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  window.once('ready-to-show', () => window.show())
  // The window only ever shows our own page: no pop-ups, no navigating away.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  // electron-vite's dev server, never in a packaged build, where an inherited variable must not redirect the window.
  const devServer = !app.isPackaged && process.env['ELECTRON_RENDERER_URL']
  await (devServer ? window.loadURL(devServer) : window.loadFile(join(import.meta.dirname, '../renderer/index.html')))
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void openWindow()
})

void app.whenReady().then(openWindow)
