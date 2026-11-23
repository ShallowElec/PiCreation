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
  const devServer = process.env['ELECTRON_RENDERER_URL']
  await (devServer ? window.loadURL(devServer) : window.loadFile(join(import.meta.dirname, '../renderer/index.html')))
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void openWindow()
})

void app.whenReady().then(openWindow)
