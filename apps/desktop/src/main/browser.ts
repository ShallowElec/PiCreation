/**
 * The model sites, each in a window of its own on a persistent session of its own (`persist:site-<id>`), so a login
 * stays with its site and survives a restart. The window goes only where the site's hosts are; any other address opens
 * in the system browser. On a model's page the shell asks the site's API what the model is and shows the button the
 * site preload draws; pressing it lists the model files, and the one picked goes to the kernel's download queue with
 * the site's cookies for it. A model file the site itself starts downloading goes there the same way.
 */
import { join } from 'node:path'
import { BrowserWindow, dialog, ipcMain, Menu, session, shell, type Session, type WebContents } from 'electron'
import type { ModelDownload } from '@picreation/kernel/shared/models'
import { MODEL_SITES, type SiteId } from '../shared/shell'
import { siteChannels } from '../shared/site'
import { isModelFile, onSite, SITES, type Site, type SiteFile, type SiteModel } from './sites'

type Download = (request: ModelDownload) => Promise<void>

const windows = new Map<SiteId, BrowserWindow>()
/** Sites whose session is set up; a session outlives its window. */
const prepared = new Set<SiteId>()
/** The model on each site window's page, by its web contents. */
const shown = new Map<number, SiteModel>()

const siteName = (site: Site) => MODEL_SITES.find((s) => s.id === site.id)?.name ?? site.id
const bytes = (n: number) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`)

/** Hands `file` to the kernel's queue, with the site's cookies for its address so a download behind a login works. */
async function hand(site: Site, ses: Session, file: SiteFile, model: SiteModel | undefined, download: Download): Promise<void> {
  const cookies = await ses.cookies.get({ url: file.url })
  await download({
    urls: [file.url],
    file: file.file,
    name: model?.card.name ?? file.name,
    ...(file.size !== undefined ? { size: file.size } : {}),
    ...(file.sha256 ? { sha256: file.sha256 } : {}),
    ...(cookies.length ? { headers: { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') } } : {}),
    model: {
      ...(model?.kind ? { kind: model.kind } : {}),
      card: model?.card ?? { name: file.name },
      site: siteName(site),
      ...(model ? { page: model.page } : {}),
    },
  })
}

/** Says how handing a file over went, on the button, or in a dialog when it failed. */
function report(contents: WebContents, work: Promise<void>): void {
  work.then(
    () => {
      if (!contents.isDestroyed()) contents.send(siteChannels.note, '已加入下载队列')
    },
    (error: unknown) => {
      const window = BrowserWindow.fromWebContents(contents)
      const options = {
        type: 'error' as const,
        message: '没能加入下载队列',
        detail: error instanceof Error ? error.message : String(error),
      }
      void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
    },
  )
}

/** Asks the site's API about the page now shown and shows the button when it is a model's with files to install. */
async function look(site: Site, ses: Session, contents: WebContents): Promise<void> {
  const page = contents.getURL()
  shown.delete(contents.id)
  const api = site.api(new URL(page))
  if (!api) return contents.send(siteChannels.model, false)
  const answer = await ses.fetch(api, { headers: { accept: 'application/json' } })
  // Asked again for a page the user has left: that answer no longer matters.
  if (contents.isDestroyed() || contents.getURL() !== page) return
  // A path that looks like a model's but is not one, such as a user's page.
  if (answer.status === 404) return contents.send(siteChannels.model, false)
  if (!answer.ok) throw new Error(`${api}: HTTP ${answer.status}`)
  const model = site.model(await answer.json(), new URL(page))
  if (model.files.length) shown.set(contents.id, model)
  contents.send(siteChannels.model, model.files.length > 0)
}

/** Prepares a site's session once: nothing it asks for is allowed, and the model files it downloads go to the queue. */
function prepare(site: Site, ses: Session, download: Download): void {
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.on('will-download', (event, item, contents) => {
    const name = item.getFilename()
    // Anything else, such as a picture, is saved where the user says, as in any browser.
    if (!isModelFile(name)) return
    event.preventDefault()
    // The address the site linked, not the CDN's it redirected to: that one is signed for a while only, and the queue
    // must be able to ask again after a restart.
    const url = item.getURLChain()[0] ?? item.getURL()
    const model = shown.get(contents.id)
    const listed = model?.files.find((f) => f.name === name)
    const total = item.getTotalBytes()
    const file = { ...listed, name, url, file: listed?.file ?? `${site.id}/${name}`, ...(total > 0 ? { size: total } : {}) }
    report(contents, hand(site, ses, file, model, download))
  })
}

/** Opens a site's window, or brings it to the front. */
export function openSite(id: SiteId, download: Download): void {
  const open = windows.get(id)
  if (open && !open.isDestroyed()) return open.focus()
  const site = SITES[id]
  const partition = `persist:site-${id}`
  const ses = session.fromPartition(partition)
  if (!prepared.has(id)) prepare(site, ses, download)
  prepared.add(id)
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    title: siteName(site),
    autoHideMenuBar: true,
    webPreferences: {
      partition,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(import.meta.dirname, '../preload/site.cjs'),
    },
  })
  windows.set(id, window)
  const contents = window.webContents
  const contentsId = contents.id
  window.on('closed', () => shown.delete(contentsId))
  // A page that does not load, such as when offline, leaves the window empty; the log says why.
  const show = (url: string) => void contents.loadURL(url).catch((error: unknown) => console.error(`[sites] could not open ${url}:`, error))
  const leave = (url: string) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
  }
  // A link to a new window stays in this one when it is on the site, else it goes to the system browser.
  contents.setWindowOpenHandler(({ url }) => {
    if (onSite(site, url)) show(url)
    else leave(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event) => {
    if (onSite(site, event.url)) return
    event.preventDefault()
    leave(event.url)
  })
  const check = () =>
    void look(site, ses, contents).catch((error: unknown) => console.error(`[sites] could not look up ${contents.getURL()}:`, error))
  contents.on('did-navigate', check)
  // Both sites change pages by script, without loading a new document.
  contents.on('did-navigate-in-page', (_event, _url, mainFrame) => {
    if (mainFrame) check()
  })
  show(site.home)
}

/** Answers the button on a site's page: lists the model's files in a menu, and hands the one picked to the queue. */
export function handleSites(download: Download): void {
  ipcMain.on(siteChannels.install, (event) => {
    const entry = [...windows.entries()].find(([, w]) => !w.isDestroyed() && w.webContents === event.sender)
    const model = shown.get(event.sender.id)
    if (!entry || !model) return
    const [id, window] = entry
    const site = SITES[id]
    const ses = session.fromPartition(`persist:site-${id}`)
    Menu.buildFromTemplate([
      { label: model.card.name, enabled: false },
      { type: 'separator' },
      ...model.files.map((file) => ({
        label: file.size !== undefined ? `${file.name}（${bytes(file.size)}）` : file.name,
        click: () => report(event.sender, hand(site, ses, file, model, download)),
      })),
    ]).popup({ window })
  })
}
