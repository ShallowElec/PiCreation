import { delimiter, join } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { startPluginHost } from './pluginHost'
import { discoverPlugins } from './plugins'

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
  try {
    await (devServer ? window.loadURL(devServer) : window.loadFile(join(import.meta.dirname, '../renderer/index.html')))
  } finally {
    // Shown even when the page fails, so the app is never left running with no window.
    if (!window.isDestroyed()) window.show()
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void openWindow()
})

/** Built-in plugins in the workspace's plugins/ folder, then any folders listed in PICREATION_PLUGIN_DIRS. */
function pluginDirs(): string[] {
  const extra = process.env['PICREATION_PLUGIN_DIRS']?.split(delimiter).filter(Boolean) ?? []
  return [join(app.getAppPath(), '..', '..', 'plugins'), ...extra]
}

async function loadPlugins(): Promise<void> {
  const { plugins, problems } = await discoverPlugins(pluginDirs())
  for (const { dir, reason } of problems) console.warn(`[plugins] skipped ${dir}: ${reason}`)
  startPluginHost(plugins)
}

// The window comes first; plugins activate once it has loaded, so start-up is never held up by a plugin.
void app
  .whenReady()
  .then(openWindow)
  .catch((error: unknown) => console.error('[window] the page did not load:', error))
  .then(loadPlugins)
